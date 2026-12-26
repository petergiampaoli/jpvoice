import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createWebServer } from "../src/web/server.js";
import { initProject } from "../src/store/project.js";

async function withServer(fn: (base: string, root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "jpvoice-web-"));
  const server = createWebServer({ root });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, root);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

test("serves the app shell and assets", async () => {
  await withServer(async (base) => {
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    const body = await html.text();
    assert.ok(body.includes("jpvoice"));
    assert.ok(body.includes("voice-modes"));

    for (const asset of ["/app.js", "/styles.css"]) {
      const res = await fetch(`${base}${asset}`);
      assert.equal(res.status, 200, asset);
      assert.ok((await res.text()).length > 500);
    }
  });
});

test("/api/options exposes the selectors", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/options`);
    assert.equal(res.status, 200);
    const o = await res.json();
    assert.equal(o.authors.length, 9);
    assert.equal(o.translators.length, 13);
    assert.equal(o.pairings["kawabata/seidensticker"], "canonical");
    assert.ok(o.ensembles.length >= 1);
    assert.ok(o.forms.some((f: { id: string }) => f.id === "short"));
    assert.ok(o.house.summary.length > 20);
  });
});

test("estimate composes the house voice", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/estimate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ premise: "A man witnesses his pet dog jump off the roof.", words: 2000, voice: "house" }),
    });
    const e = await res.json();
    assert.equal(e.valid, true);
    assert.equal(e.formId, "short");
    assert.equal(e.scenes, 2);
    assert.equal(e.voiceStatus, "constructed");
    assert.ok(e.costUsd > 0.01);
    assert.match(e.slug, /^[a-z0-9-]+$/);
    assert.ok(e.path.endsWith(`/${e.slug}`), e.path);
  });
});

test("estimate composes a chorus from the inline spec", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/estimate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        premise: "A woman inherits her sister's apartment.",
        words: 3000,
        voice: "kawabata/seidensticker:60, abe/saunders:30, dazai/keene:10",
      }),
    });
    const e = await res.json();
    assert.equal(e.valid, true);
    assert.equal(e.voiceStatus, "constructed");
    assert.equal(e.chorus.members.length, 3);
    assert.equal(e.pov, "third-limited");
  });
});

test("estimate rejects a missing premise or bad voice", async () => {
  await withServer(async (base) => {
    const missing = await fetch(`${base}/api/estimate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ premise: "", words: 2000 }),
    }).then((r) => r.json());
    assert.equal(missing.valid, false);

    const badVoice = await fetch(`${base}/api/estimate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ premise: "x", words: 2000, voice: "nobody/none" }),
    }).then((r) => r.json());
    assert.equal(badVoice.valid, false);
    assert.match(badVoice.error, /Unknown author/);
  });
});

test("projects list and detail include the audit", async () => {
  await withServer(async (base, root) => {
    const empty = await fetch(`${base}/api/projects`).then((r) => r.json());
    assert.deepEqual(empty.projects, []);

    initProject(join(root, "inherited-room"), {
      slug: "inherited-room",
      title: "The Inherited Room",
      premise: "A woman returns to her dead sister's apartment.",
      voiceKey: "kawabata/seidensticker",
      form: "short",
      words: 2000,
      pov: "third-limited",
      tense: "past",
    });

    const list = await fetch(`${base}/api/projects`).then((r) => r.json());
    assert.equal(list.projects.length, 1);
    assert.equal(list.projects[0].slug, "inherited-room");
    assert.ok(typeof list.rootLabel === "string" && list.rootLabel.length > 0);

    const detail = await fetch(`${base}/api/projects/inherited-room`).then((r) => r.json());
    assert.equal(detail.meta.title, "The Inherited Room");
    assert.ok(detail.voiceLabel.includes("Kawabata"));
    assert.ok(detail.audit);
    assert.equal(detail.audit.pass, true);
  });
});

test("project slugs cannot escape the root", async () => {
  await withServer(async (base) => {
    for (const slug of ["..%2F..%2Fetc", "..", "a..b", "%2e%2e"]) {
      const res = await fetch(`${base}/api/projects/${slug}`);
      assert.equal(res.status, 404, slug);
    }
  });
});

test("run creation validates input", async () => {
  await withServer(async (base) => {
    const res = await fetch(`${base}/api/runs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ premise: "", words: 0 }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /premise/i);
  });
});
