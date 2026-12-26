import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { loadConfig } from "../config.js";
import { composeVoice, formForWords, type Pov, type Tense } from "../voice/compose.js";
import {
  loadAuthors,
  loadEnsembles,
  loadForms,
  loadHouse,
  loadPairings,
  loadTranslators,
} from "../voice/load.js";
import { structureFor } from "../pipeline/budget.js";
import {
  estimateRun,
  executeRun,
  slugFromPremise,
  titleFromPremise,
  type RunEvent,
  type RunHooks,
  type RunOptions,
  type RunSummary,
  type SpendInfo,
} from "../pipeline/run.js";
import { auditProject } from "../audit/audit.js";
import { loadProject, orderedScenes } from "../store/project.js";
import type { Project } from "../store/project.js";
import { countWords } from "../util/text.js";

const here = fileURLToPath(new URL(".", import.meta.url));

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type WebEvent =
  | { type: "started"; title: string; slug: string; path: string; words: number; voiceLabel: string; voiceStatus: string; formLabel: string; scenes: number; estimate: number }
  | ({ type: "ask" } & SpendInfo & { prompt: "spend" })
  | { type: "ask"; prompt: "anchors" }
  | RunEvent
  | { type: "stopped" }
  | { type: "cancelled" }
  | { type: "error"; message: string }
  | { type: "end" };

type RunRecord = {
  id: string;
  events: WebEvent[];
  clients: Set<ServerResponse>;
  pending: { spend?: (v: boolean) => void; anchors?: (v: boolean) => void };
  finished: boolean;
  createdAt: number;
};

export type WebServerOptions = {
  root: string;
  webDir?: string;
};

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 1_000_000) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function projectVoice(project: Project) {
  return composeVoice({
    key: project.meta.voiceKey || "house",
    form: project.meta.form,
    pov: project.meta.pov as Pov | undefined,
    tense: project.meta.tense as Tense | undefined,
  });
}

function isSafeSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(slug) && !slug.includes("..");
}

/* ------------------------------------------------------------------ */
/* options + estimate                                                  */
/* ------------------------------------------------------------------ */

export function optionsPayload(root: string) {
  const cfg = loadConfig();
  const house = loadHouse();
  const authors = loadAuthors();
  const translators = loadTranslators();
  return {
    house: { display: house.display, summary: house.summary },
    authors: authors.map((a) => ({
      id: a.id,
      display: a.display,
      life: a.life ?? "",
      tradition: a.tradition ?? "",
      summary: a.summary,
      pov: a.poetics.pov_default,
      tense: a.poetics.tense_default,
      imageField: a.poetics.image_field,
    })),
    translators: translators.map((t) => ({
      id: t.id,
      display: t.display,
      archetype: t.archetype,
      register: t.register,
    })),
    pairings: Object.fromEntries(loadPairings()),
    ensembles: loadEnsembles().map((e) => ({
      id: e.id,
      label: e.label ?? e.id,
      notes: e.notes ?? "",
      members: e.members,
    })),
    forms: loadForms().map((f) => ({
      id: f.id,
      label: f.label,
      words: f.words,
      sceneCap: f.sceneCap,
    })),
    provider: cfg.provider,
    models: cfg.models,
    hasKey: Boolean(cfg.apiKey) || cfg.mock,
    mock: cfg.mock,
    rootLabel: basename(root),
  };
}

export type EstimateBody = {
  premise?: string;
  words?: number | string;
  voice?: string;
  form?: string;
  pov?: string;
  tense?: string;
  title?: string;
};

export function estimatePayload(body: EstimateBody, root: string) {
  const premise = String(body.premise ?? "").trim();
  const words = Number(body.words);
  if (!premise) return { valid: false as const, error: "Add a premise to begin." };
  if (!Number.isFinite(words) || words <= 0) {
    return { valid: false as const, error: "Word count must be a positive number." };
  }
  try {
    const formId = body.form && body.form !== "auto" ? body.form : formForWords(words);
    const voice = composeVoice({
      key: body.voice && body.voice.trim() ? body.voice.trim() : "house",
      form: formId,
      pov: body.pov && body.pov !== "auto" ? (body.pov as Pov) : undefined,
      tense: body.tense && body.tense !== "auto" ? (body.tense as Tense) : undefined,
    });
    const est = estimateRun(words, voice.form);
    const structure = structureFor(words, voice.form);
    const title = body.title?.trim() || titleFromPremise(premise);
    const folder = slugFromPremise(title || premise);
    return {
      valid: true as const,
      title,
      voiceLabel: voice.label,
      voiceStatus: voice.status,
      voiceKey: voice.key,
      chorus: voice.chorus ?? null,
      pov: voice.pov,
      tense: voice.tense,
      formId: voice.form.id,
      formLabel: voice.form.label,
      scenes: est.scenes,
      sceneBudgets: structure.sceneBudgets,
      costUsd: est.costUsd,
      slug: folder,
      path: join(basename(root), folder),
      words,
    };
  } catch (err) {
    return { valid: false as const, error: message(err) };
  }
}

/* ------------------------------------------------------------------ */
/* projects                                                            */
/* ------------------------------------------------------------------ */

export function listProjects(root: string) {
  if (!existsSync(root)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if (!existsSync(join(dir, ".jpvoice", "project.json"))) continue;
    try {
      const project = loadProject(dir);
      const scenes = Object.values(project.scenes);
      out.push({
        slug: entry.name,
        title: project.meta.title,
        premise: project.meta.premise,
        words: project.meta.words,
        voiceKey: project.meta.voiceKey,
        form: project.meta.form,
        scenes: scenes.length,
        drafted: scenes.filter((s) => s.words > 0).length,
        draftedWords: scenes.reduce((sum, s) => sum + s.words, 0),
        updatedAt: project.meta.updatedAt,
        hasManuscript: existsSync(join(dir, "manuscript.md")),
      });
    } catch {
      /* skip unreadable project */
    }
  }
  out.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  return out;
}

export function projectDetail(root: string, slug: string) {
  if (!isSafeSlug(slug)) return null;
  const dir = join(root, slug);
  if (!existsSync(join(dir, ".jpvoice", "project.json"))) return null;

  try {
    const project = loadProject(dir);
    const manuscript = existsSync(join(dir, "manuscript.md"))
      ? readFileSync(join(dir, "manuscript.md"), "utf8")
      : "";

    let voiceLabel = project.meta.voiceKey;
    let audit = null;
    try {
      const voice = projectVoice(project);
      voiceLabel = voice.label;
      audit = auditProject({ workDir: dir, project, voice });
    } catch {
      /* keep raw metadata if the stored voice no longer composes */
    }

    const scenes = orderedScenes(project).map((s) => {
      const auditScene = audit?.scenes.find((a) => a.id === s.id);
      return {
        id: s.id,
        chapter: s.chapter,
        beat: s.beat,
        targetWords: s.targetWords,
        words: auditScene?.words ?? s.words,
        score: auditScene?.score ?? null,
        pass: auditScene?.pass ?? null,
      };
    });

    return {
      slug,
      meta: project.meta,
      voiceLabel,
      scenes,
      manuscript,
      words: manuscript ? countWords(manuscript) : scenes.reduce((sum, s) => sum + s.words, 0),
      audit: audit
        ? {
            pass: audit.pass,
            totals: audit.totals,
            curve: audit.curve,
            drift: audit.drift,
            breakers: audit.breakers,
            ticOverruns: audit.ticOverruns,
            continuity: audit.continuity,
            weakest: [...audit.scenes].filter((s) => s.words > 0).sort((a, b) => a.score - b.score)[0] ?? null,
          }
        : null,
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* runs                                                                */
/* ------------------------------------------------------------------ */

const runs = new Map<string, RunRecord>();

function push(run: RunRecord, event: WebEvent): void {
  run.events.push(event);
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const client of [...run.clients]) {
    try {
      client.write(payload);
    } catch {
      run.clients.delete(client);
    }
  }
  if (event.type === "end") {
    for (const client of [...run.clients]) {
      try {
        client.end();
      } catch {
        /* already closed */
      }
    }
    run.clients.clear();
  }
}

function waitAnswer(run: RunRecord, kind: "spend" | "anchors"): Promise<boolean> {
  return new Promise<boolean>((resolveAnswer) => {
    run.pending[kind] = (value: boolean) => {
      run.pending[kind] = undefined;
      resolveAnswer(value);
    };
  });
}

function hooksFor(run: RunRecord): RunHooks {
  return {
    confirmSpend: (info: SpendInfo) => {
      push(run, { type: "ask", prompt: "spend", ...info, slug: basename(info.slug) });
      return waitAnswer(run, "spend");
    },
    confirmAnchors: () => {
      push(run, { type: "ask", prompt: "anchors" });
      return waitAnswer(run, "anchors");
    },
    emit: (event: RunEvent) => push(run, event),
  };
}

function buildRunOptions(
  body: Record<string, unknown>,
  root: string,
): { ok: true; opts: RunOptions; slug: string } | { ok: false; error: string } {
  const premise = String(body.premise ?? "").trim();
  const words = Number(body.words);
  if (!premise) return { ok: false, error: "A premise is required." };
  if (!Number.isFinite(words) || words <= 0) {
    return { ok: false, error: "A positive word count is required." };
  }

  const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
  const voice = typeof body.voice === "string" && body.voice.trim() ? body.voice.trim() : "house";
  const form = typeof body.form === "string" && body.form && body.form !== "auto" ? body.form : undefined;
  const pov = typeof body.pov === "string" && body.pov && body.pov !== "auto" ? (body.pov as Pov) : undefined;
  const tense = typeof body.tense === "string" && body.tense && body.tense !== "auto" ? (body.tense as Tense) : undefined;
  const slug = slugFromPremise(title ?? premise);

  return {
    ok: true,
    slug,
    opts: {
      premise,
      words,
      voice,
      form,
      pov,
      tense,
      title,
      path: join(root, slug),
      force: Boolean(body.force),
    },
  };
}

/* ------------------------------------------------------------------ */
/* static files                                                        */
/* ------------------------------------------------------------------ */

function serveStatic(res: ServerResponse, path: string): void {
  if (!existsSync(path)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const ext = path.slice(path.lastIndexOf("."));
  const type =
    ext === ".html"
      ? "text/html; charset=utf-8"
      : ext === ".js"
        ? "text/javascript; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(readFileSync(path));
}

/* ------------------------------------------------------------------ */
/* server                                                              */
/* ------------------------------------------------------------------ */

export function createWebServer(opts: WebServerOptions): Server {
  const root = resolve(opts.root);
  const webDir = opts.webDir ?? resolve(here, "..", "..", "web");

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    try {
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        return serveStatic(res, join(webDir, "index.html"));
      }
      if (method === "GET" && path === "/app.js") return serveStatic(res, join(webDir, "app.js"));
      if (method === "GET" && path === "/styles.css") return serveStatic(res, join(webDir, "styles.css"));
      if (method === "GET" && path === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "GET" && path === "/api/options") {
        return json(res, 200, optionsPayload(root));
      }

      if (method === "POST" && path === "/api/estimate") {
        const body = await readJson(req);
        return json(res, 200, estimatePayload(body as EstimateBody, root));
      }

      if (method === "GET" && path === "/api/projects") {
        return json(res, 200, { projects: listProjects(root), rootLabel: basename(root) });
      }

      if (method === "GET" && path.startsWith("/api/projects/")) {
        const slug = decodeURIComponent(path.slice("/api/projects/".length));
        const detail = projectDetail(root, slug);
        if (!detail) return json(res, 404, { error: "Project not found." });
        return json(res, 200, detail);
      }

      if (method === "POST" && path === "/api/runs") {
        const body = await readJson(req);
        const built = buildRunOptions(body, root);
        if (!built.ok) return json(res, 400, { error: built.error });

        const run: RunRecord = {
          id: randomUUID(),
          events: [],
          clients: new Set(),
          pending: {},
          finished: false,
          createdAt: Date.now(),
        };
        runs.set(run.id, run);

        try {
          const formId = built.opts.form ?? formForWords(built.opts.words);
          const voice = composeVoice({
            key: built.opts.voice ?? "house",
            form: formId,
            pov: built.opts.pov,
            tense: built.opts.tense,
          });
          const est = estimateRun(built.opts.words, voice.form);
          push(run, {
            type: "started",
            title: built.opts.title ?? titleFromPremise(built.opts.premise),
            slug: built.slug,
            path: join(basename(root), built.slug),
            words: built.opts.words,
            voiceLabel: voice.label,
            voiceStatus: voice.status,
            formLabel: voice.form.label,
            scenes: est.scenes,
            estimate: est.costUsd,
          });
        } catch (err) {
          push(run, { type: "error", message: message(err) });
          push(run, { type: "end" });
          run.finished = true;
          return json(res, 200, { id: run.id });
        }

        void executeRun(built.opts, hooksFor(run))
          .then((summary: RunSummary) => {
            if (summary.stoppedAtAnchors) push(run, { type: "stopped" });
            else if (!summary.audit) push(run, { type: "cancelled" });
            push(run, { type: "end" });
          })
          .catch((err: unknown) => {
            push(run, { type: "error", message: message(err) });
            push(run, { type: "end" });
          })
          .finally(() => {
            run.finished = true;
            // Keep only the last 20 runs in memory.
            if (runs.size > 20) {
              const oldest = [...runs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
              if (oldest) runs.delete(oldest.id);
            }
          });

        return json(res, 200, { id: run.id });
      }

      const eventsMatch = path.match(/^\/api\/runs\/([^/]+)\/events$/);
      if (method === "GET" && eventsMatch) {
        const run = runs.get(eventsMatch[1]!);
        if (!run) return json(res, 404, { error: "Run not found." });

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        for (const event of run.events) res.write(`data: ${JSON.stringify(event)}\n\n`);

        if (run.finished) {
          res.end();
          return;
        }

        run.clients.add(res);
        const ping = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(ping);
          }
        }, 15_000);
        req.on("close", () => {
          clearInterval(ping);
          run.clients.delete(res);
        });
        return;
      }

      const answerMatch = path.match(/^\/api\/runs\/([^/]+)\/answer$/);
      if (method === "POST" && answerMatch) {
        const run = runs.get(answerMatch[1]!);
        if (!run) return json(res, 404, { error: "Run not found." });
        const body = await readJson(req);
        const prompt = String(body.prompt ?? "");
        if (prompt !== "spend" && prompt !== "anchors") {
          return json(res, 400, { error: "Unknown prompt." });
        }
        const resolver = run.pending[prompt];
        if (!resolver) return json(res, 409, { error: "No pending question for that prompt." });
        resolver(Boolean(body.value));
        return json(res, 200, { ok: true });
      }

      const runMatch = path.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && runMatch) {
        const run = runs.get(runMatch[1]!);
        if (!run) return json(res, 404, { error: "Run not found." });
        return json(res, 200, { id: run.id, events: run.events, finished: run.finished });
      }

      return json(res, 404, { error: "Not found." });
    } catch (err) {
      if (!res.headersSent) return json(res, 400, { error: message(err) });
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  });
}

/* ------------------------------------------------------------------ */
/* starter                                                             */
/* ------------------------------------------------------------------ */

function openBrowser(url: string): void {
  const platform = process.platform;
  const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the URL is printed anyway */
  }
}

export async function startWebServer(opts: {
  root?: string;
  port?: number;
  open?: boolean;
  host?: string;
}): Promise<{ server: Server; port: number; url: string; root: string }> {
  const root = resolve(opts.root ?? "work");
  mkdirSync(root, { recursive: true });
  const host = opts.host ?? "127.0.0.1";
  const preferred = opts.port ?? 4317;
  const server = createWebServer({ root });

  let port = preferred;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off("listening", onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolveListen();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" && attempt < 19) {
        port++;
        continue;
      }
      throw err;
    }
  }

  const url = `http://${host === "0.0.0.0" ? "localhost" : host}:${port}`;
  if (opts.open !== false) openBrowser(url);
  return { server, port, url, root };
}
