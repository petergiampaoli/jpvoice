"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmt = new Intl.NumberFormat("en-US");

const state = {
  options: null,
  view: "new",
  voiceMode: "house",
  pair: { author: "kawabata", translator: "seidensticker" },
  chorus: [
    { voice: "kawabata/seidensticker", weight: 70 },
    { voice: "abe/saunders", weight: 30 },
  ],
  ensemble: "",
  estimate: null,
  run: null,
  projects: [],
  readingSlug: null,
};

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

document.addEventListener("DOMContentLoaded", init);

async function init() {
  bindStatic();
  try {
    const res = await fetch("/api/options");
    state.options = await res.json();
  } catch (err) {
    $("#estimate").innerHTML = '<div class="est-error">Could not reach the jpvoice server.</div>';
    return;
  }
  populateOptions();
  renderProvider();
  applyVoiceMode();
  switchView("new");
  refreshEstimate();
}

function populateOptions() {
  const o = state.options;
  $("#house-summary").textContent = o.house.summary;

  $("#pair-author").innerHTML = o.authors
    .map((a) => `<option value="${esc(a.id)}">${esc(a.display)}${a.life ? " · " + esc(a.life) : ""}</option>`)
    .join("");
  $("#pair-translator").innerHTML = o.translators
    .map((t) => `<option value="${esc(t.id)}">${esc(t.display)} — ${esc(t.archetype)}</option>`)
    .join("");

  const pairings = Object.entries(o.pairings || {});
  if (o.pairings && o.pairings["kawabata/seidensticker"] === "canonical") {
    state.pair = { author: "kawabata", translator: "seidensticker" };
  } else {
    const canonical = pairings.find(([, v]) => v === "canonical");
    if (canonical) {
      const [a, t] = canonical[0].split("/");
      state.pair = { author: a, translator: t };
    } else if (o.authors[0] && o.translators[0]) {
      state.pair = { author: o.authors[0].id, translator: o.translators[0].id };
    }
  }
  $("#pair-author").value = state.pair.author;
  $("#pair-translator").value = state.pair.translator;
  updatePairStatus();

  const ensembles = o.ensembles || [];
  $("#chorus-preset").innerHTML =
    '<option value="">— build your own —</option>' +
    ensembles.map((e) => `<option value="${esc(e.id)}">${esc(e.label)}</option>`).join("");
  $("#ensemble-select").innerHTML = ensembles
    .map((e) => `<option value="${esc(e.id)}">${esc(e.label)}</option>`)
    .join("");
  state.ensemble = ensembles[0]?.id ?? "";
  $("#ensemble-select").value = state.ensemble;
  renderEnsembleDetails();
  renderChorus();
}

function renderProvider() {
  const o = state.options;
  const el = $("#provider");
  if (!o.hasKey && !o.mock) {
    el.innerHTML = '<span style="color:var(--red)">no API key</span><br>set DEEPSEEK_API_KEY';
    return;
  }
  el.innerHTML = `${esc(o.provider)}${o.mock ? " · mock" : ""}<br>${esc(o.models.flash)}<br>${esc(o.models.pro)}`;
}

/* ------------------------------------------------------------------ */
/* static bindings                                                     */
/* ------------------------------------------------------------------ */

function bindStatic() {
  $$(".tab").forEach((tab) => tab.addEventListener("click", () => switchView(tab.dataset.view)));

  $$("#voice-modes .seg").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.voiceMode = btn.dataset.voiceMode;
      applyVoiceMode();
      onInput();
    }),
  );

  $$("#word-chips .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      $("#words").value = chip.dataset.words;
      syncChips();
      onInput();
    }),
  );

  $("#premise").addEventListener("input", onInput);
  $("#title").addEventListener("input", onInput);
  $("#words").addEventListener("input", () => {
    syncChips();
    onInput();
  });
  ["#form", "#pov", "#tense"].forEach((sel) => $(sel).addEventListener("change", onInput));

  $("#run-btn").addEventListener("click", startRun);
  $("#library-refresh").addEventListener("click", loadProjects);

  $("#pair-author").addEventListener("change", () => {
    state.pair.author = $("#pair-author").value;
    const canonical = canonicalTranslatorFor(state.pair.author);
    if (canonical) {
      state.pair.translator = canonical;
      $("#pair-translator").value = canonical;
    }
    updatePairStatus();
    onInput();
  });
  $("#pair-translator").addEventListener("change", () => {
    state.pair.translator = $("#pair-translator").value;
    updatePairStatus();
    onInput();
  });

  $("#chorus-add").addEventListener("click", addChorusMember);
  $("#chorus-preset").addEventListener("change", () => {
    const ens = (state.options.ensembles || []).find((e) => e.id === $("#chorus-preset").value);
    if (ens) {
      state.chorus = ens.members.map((m) => ({ voice: m.voice, weight: m.weight }));
      renderChorus();
      onInput();
    }
  });

  $("#ensemble-select").addEventListener("change", () => {
    state.ensemble = $("#ensemble-select").value;
    renderEnsembleDetails();
    onInput();
  });
}

/* ------------------------------------------------------------------ */
/* voice controls                                                      */
/* ------------------------------------------------------------------ */

function applyVoiceMode() {
  $$("#voice-modes .seg").forEach((b) => b.classList.toggle("active", b.dataset.voiceMode === state.voiceMode));
  $$(".voice-pane").forEach((p) => {
    p.hidden = p.dataset.pane !== state.voiceMode;
  });
}

function canonicalTranslatorFor(authorId) {
  const pairings = state.options?.pairings || {};
  const prefix = authorId + "/";
  const found = Object.entries(pairings).find(([key, status]) => status === "canonical" && key.startsWith(prefix));
  return found ? found[0].slice(prefix.length) : null;
}

function updatePairStatus() {
  const key = `${state.pair.author}/${state.pair.translator}`;
  const status = (state.options?.pairings || {})[key] ?? "synthetic";
  const el = $("#pair-status");
  el.className = "pairing-note " + status;
  el.textContent =
    status === "canonical"
      ? "Canonical pairing — a translation that actually existed."
      : "Synthetic pairing — extrapolated, and flagged as such in every prompt and report.";
}

function shortName(name) {
  if (name.includes("&")) return name;
  const parts = name.trim().split(/\s+/);
  return parts[parts.length - 1];
}

function voiceOptions(selected) {
  const { authors, translators, pairings } = state.options;
  return authors
    .map((a) => {
      const opts = translators
        .map((t) => {
          const key = `${a.id}/${t.id}`;
          const canonical = pairings[key] === "canonical";
          return `<option value="${esc(key)}"${key === selected ? " selected" : ""}>${esc(shortName(t.display))}${canonical ? " · canonical" : ""}</option>`;
        })
        .join("");
      return `<optgroup label="${esc(a.display)}">${opts}</optgroup>`;
    })
    .join("");
}

function renderChorus() {
  const box = $("#chorus-members");
  const total = state.chorus.reduce((s, m) => s + (Number(m.weight) || 0), 0) || 1;
  box.innerHTML = state.chorus
    .map((m, i) => {
      const pct = Math.round(((Number(m.weight) || 0) / total) * 100);
      return `<div class="chorus-row">
        <select class="chorus-voice" data-index="${i}" aria-label="Voice ${i + 1}">${voiceOptions(m.voice)}</select>
        <input class="chorus-weight" data-index="${i}" type="number" min="1" max="99" step="1" value="${Number(m.weight) || 0}" aria-label="Weight ${i + 1}">
        <span class="pct">${pct}%</span>
        <button type="button" class="remove" data-index="${i}" title="Remove" ${state.chorus.length <= 2 ? "disabled" : ""}>×</button>
      </div>`;
    })
    .join("");
  $("#chorus-add").disabled = state.chorus.length >= 4;

  const recalc = () => {
    const t = state.chorus.reduce((s, m) => s + (Number(m.weight) || 0), 0) || 1;
    $$(".chorus-row", box).forEach((row, i) => {
      const pctEl = row.querySelector(".pct");
      if (pctEl) pctEl.textContent = Math.round(((Number(state.chorus[i].weight) || 0) / t) * 100) + "%";
    });
  };

  $$(".chorus-voice", box).forEach((sel) =>
    sel.addEventListener("change", () => {
      state.chorus[Number(sel.dataset.index)].voice = sel.value;
      onInput();
    }),
  );
  $$(".chorus-weight", box).forEach((inp) =>
    inp.addEventListener("input", () => {
      const idx = Number(inp.dataset.index);
      state.chorus[idx].weight = Math.max(1, Math.min(99, Number(inp.value) || 1));
      recalc();
      onInput();
    }),
  );
  $$(".remove", box).forEach((btn) =>
    btn.addEventListener("click", () => {
      if (state.chorus.length <= 2) return;
      state.chorus.splice(Number(btn.dataset.index), 1);
      renderChorus();
      onInput();
    }),
  );
}

function addChorusMember() {
  if (state.chorus.length >= 4) return;
  const used = new Set(state.chorus.map((m) => m.voice));
  let pick = null;
  for (const a of state.options.authors) {
    for (const t of state.options.translators) {
      const key = `${a.id}/${t.id}`;
      if (!used.has(key) && state.options.pairings[key] === "canonical") {
        pick = key;
        break;
      }
    }
    if (pick) break;
  }
  if (!pick) pick = `${state.options.authors[0].id}/${state.options.translators[0].id}`;
  state.chorus.push({ voice: pick, weight: 20 });
  renderChorus();
  onInput();
}

function renderEnsembleDetails() {
  const ens = (state.options.ensembles || []).find((e) => e.id === state.ensemble);
  $("#ensemble-notes").textContent = ens?.notes || "";
  $("#ensemble-members").innerHTML = (ens?.members || [])
    .map((m) => `<div class="member-row"><b>${esc(m.voice)}</b><span>${m.weight}%</span></div>`)
    .join("");
}

function voiceSpec() {
  switch (state.voiceMode) {
    case "house":
      return "house";
    case "pair":
      return `${state.pair.author}/${state.pair.translator}`;
    case "chorus":
      return state.chorus.map((m) => `${m.voice}:${m.weight}`).join(", ");
    case "ensemble":
      return state.ensemble || "house";
    default:
      return "house";
  }
}

/* ------------------------------------------------------------------ */
/* estimate                                                            */
/* ------------------------------------------------------------------ */

let estimateTimer = null;

function syncChips() {
  const w = Number($("#words").value);
  $$("#word-chips .chip").forEach((c) => c.classList.toggle("active", Number(c.dataset.words) === w));
}

function onInput() {
  clearTimeout(estimateTimer);
  estimateTimer = setTimeout(refreshEstimate, 160);
}

async function refreshEstimate() {
  if (!state.options) return;
  const body = {
    premise: $("#premise").value,
    words: Number($("#words").value),
    voice: voiceSpec(),
    form: $("#form").value,
    pov: $("#pov").value,
    tense: $("#tense").value,
    title: $("#title").value,
  };
  try {
    const res = await fetch("/api/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    state.estimate = data;
    renderEstimate(data);
  } catch (err) {
    renderEstimate({ valid: false, error: "Could not estimate." });
  }
}

function renderEstimate(e) {
  const box = $("#estimate");
  const btn = $("#run-btn");
  if (!e || !e.valid) {
    box.innerHTML = `<div class="est-error">${esc(e?.error || "Add a premise and word count.")}</div>`;
    btn.disabled = true;
    return;
  }
  const avg = Math.round(e.words / Math.max(1, e.scenes));
  box.innerHTML = `
    <div class="est-row"><span>voice</span><b>${esc(e.voiceLabel)}</b></div>
    <div class="est-row"><span>form</span><b>${esc(e.formLabel)} · ${e.scenes} scene${e.scenes === 1 ? "" : "s"} · ~${fmt.format(avg)}w each</b></div>
    <div class="est-row"><span>pairing</span><b>${esc(e.voiceStatus)}${e.pov ? ` · ${esc(e.pov)} / ${esc(e.tense)}` : ""}</b></div>
    <div class="est-row"><span>folder</span><b class="est-path">${esc(e.path)}</b></div>
    <div class="est-row"><span>estimate</span><b>~$${Number(e.costUsd).toFixed(3)}</b></div>`;
  btn.disabled = Boolean(state.run && !state.run.finished);
}

/* ------------------------------------------------------------------ */
/* run                                                                 */
/* ------------------------------------------------------------------ */

async function startRun() {
  const e = state.estimate;
  if (!e || !e.valid) return;
  if (state.run?.es) {
    state.run.es.close();
    state.run.es = null;
  }

  state.run = { id: null, finished: false, es: null, slug: e.slug };
  $("#run-empty").hidden = true;
  $("#run-live").hidden = false;
  $("#run-title").textContent = e.title;
  $("#run-meta").textContent = `${e.voiceLabel} · ${e.formLabel} · ${fmt.format(e.words)} words`;
  setBadge("starting", "muted");
  $("#run-prompt").innerHTML = "";
  $("#run-progress").innerHTML = "";
  $("#run-result").innerHTML = "";
  $("#run-btn").disabled = true;
  $("#run-live").scrollIntoView({ behavior: "smooth", block: "start" });

  const body = {
    premise: $("#premise").value,
    words: Number($("#words").value),
    voice: voiceSpec(),
    form: $("#form").value,
    pov: $("#pov").value,
    tense: $("#tense").value,
    title: $("#title").value,
    force: $("#force").checked,
  };

  let res;
  let data;
  try {
    res = await fetch("/api/runs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    data = await res.json();
  } catch (err) {
    setBadge("error", "fail");
    addRow("error", "Could not reach the server.", "err");
    finishRun();
    return;
  }

  if (!res.ok) {
    setBadge("error", "fail");
    addRow("error", data.error || "Could not start the run.", "err");
    finishRun();
    return;
  }

  state.run.id = data.id;
  const es = new EventSource(`/api/runs/${data.id}/events`);
  state.run.es = es;
  es.onmessage = (event) => {
    try {
      handleEvent(JSON.parse(event.data));
    } catch (err) {
      console.error(err);
    }
  };
  es.onerror = () => {
    /* the browser retries automatically; the `end` event closes the stream */
  };
}

function handleEvent(ev) {
  switch (ev.type) {
    case "started":
      $("#run-title").textContent = ev.title;
      $("#run-meta").textContent = `${ev.voiceLabel} · ${ev.formLabel} · ${fmt.format(ev.words)} words · ${ev.scenes} scene${ev.scenes === 1 ? "" : "s"}`;
      setBadge("running", "running");
      break;
    case "ask":
      renderPrompt(ev);
      break;
    case "plan":
      addRow(
        "plan",
        ev.existing ? `existing plan · ${ev.title}` : `${ev.title} · ${ev.chapters} chapters · ${ev.scenes} scenes`,
        ev.existing ? "muted" : "ok",
      );
      break;
    case "anchors":
      if (ev.existing) {
        addRow("anchors", "using stored anchors", "muted");
      } else {
        addRow("anchors", `${ev.anchors.length} passages generated`, "ok");
        renderAnchors(ev.anchors || []);
      }
      break;
    case "draft":
      if (ev.error) addRow("draft", `${ev.id} failed — ${ev.error}`, "err");
      else if (ev.skipped) addRow("draft", `${ev.id} already drafted · ${ev.words} words`, "muted");
      else addRow("draft", `${ev.id} · ${ev.words} words`, "ok");
      break;
    case "polish":
      if (ev.error) addRow("polish", `${ev.id} failed — ${ev.error}`, "err");
      else if (ev.changed) addRow("polish", `${ev.id} · ${ev.before} → ${ev.after}`, "ok");
      else addRow("polish", `${ev.id} · ${ev.after} (passes)`, "muted");
      break;
    case "audit":
      addRow("audit", ev.audit.pass ? "PASS" : "needs work", ev.audit.pass ? "ok" : "warn");
      $("#run-result").innerHTML = auditCard(ev.audit);
      break;
    case "done":
      setBadge(ev.summary.pass ? "pass" : "needs work", ev.summary.pass ? "pass" : "fail");
      renderDone(ev.summary);
      break;
    case "stopped":
      setBadge("stopped at anchors", "muted");
      $("#run-prompt").innerHTML = "";
      addRow("stop", "Stopped at the anchors. Nothing drafted. Change the voice and run again to continue.", "muted");
      finishRun();
      break;
    case "cancelled":
      setBadge("cancelled", "muted");
      $("#run-prompt").innerHTML = "";
      addRow("stop", "Cancelled before spending anything.", "muted");
      finishRun();
      break;
    case "error":
      setBadge("error", "fail");
      $("#run-prompt").innerHTML = "";
      addRow("error", ev.message, "err");
      finishRun();
      break;
    case "end":
      finishRun();
      break;
  }
}

function finishRun() {
  if (state.run?.es) {
    state.run.es.close();
    state.run.es = null;
  }
  if (state.run) state.run.finished = true;
  const btn = $("#run-btn");
  btn.disabled = !state.estimate?.valid;
}

function setBadge(text, cls) {
  const badge = $("#run-badge");
  badge.textContent = text;
  badge.className = "badge " + cls;
}

function addRow(label, text, kind = "ok") {
  const row = document.createElement("div");
  row.className = `p-row ${kind}`;
  const icon = kind === "ok" ? "✓" : kind === "err" ? "✗" : kind === "warn" ? "!" : "·";
  row.innerHTML = `<span class="p-icon">${icon}</span><span class="p-label">${esc(label)}</span><span class="p-text">${esc(text)}</span>`;
  const progress = $("#run-progress");
  progress.appendChild(row);
  row.scrollIntoView({ block: "nearest" });
}

function renderAnchors(anchors) {
  const wrap = document.createElement("div");
  wrap.className = "anchor-block";
  wrap.innerHTML = anchors
    .map(
      (a, i) =>
        `<div class="anchor-label">anchor ${i + 1}</div><div class="anchor-text">${esc(a)}</div>`,
    )
    .join("");
  $("#run-progress").appendChild(wrap);
}

function renderPrompt(ev) {
  const box = $("#run-prompt");
  if (ev.prompt === "spend") {
    const pathLabel = `${state.options?.rootLabel ?? "work"}/${ev.slug}`;
    box.innerHTML = `<div class="prompt-card">
      <div class="prompt-title">Proceed?</div>
      <p class="prompt-body">
        ${esc(ev.title)}<br>
        <span class="meta">${esc(ev.voiceLabel)} · ${esc(ev.formLabel)} · ${ev.scenes} scene${ev.scenes === 1 ? "" : "s"} · ${esc(pathLabel)}</span>
      </p>
      <p class="prompt-body">Estimated cost <b>~$${Number(ev.estimate).toFixed(3)}</b>. Nothing has been spent yet.</p>
      <div class="prompt-actions">
        <button type="button" class="primary" data-answer="spend" data-value="1">Run · ~$${Number(ev.estimate).toFixed(3)}</button>
        <button type="button" class="ghost" data-answer="spend" data-value="0">Cancel</button>
      </div>
    </div>`;
  } else if (ev.prompt === "anchors") {
    box.innerHTML = `<div class="prompt-card">
      <div class="prompt-title">Is this the voice?</div>
      <p class="prompt-body">These three passages will hold cadence for every scene. If they read wrong, stop here and change the voice — nothing has been drafted yet.</p>
      <div class="prompt-actions">
        <button type="button" class="primary" data-answer="anchors" data-value="1">Approve voice</button>
        <button type="button" class="ghost" data-answer="anchors" data-value="0">Stop here</button>
      </div>
    </div>`;
  }

  $$("[data-answer]", box).forEach((btn) =>
    btn.addEventListener("click", async () => {
      const prompt = btn.dataset.answer;
      const value = btn.dataset.value === "1";
      $$("button", box).forEach((b) => {
        b.disabled = true;
      });
      try {
        await fetch(`/api/runs/${state.run.id}/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt, value }),
        });
      } catch (err) {
        /* ignore */
      }
      box.innerHTML = "";
    }),
  );
}

function signed(n) {
  const v = Number(n) || 0;
  return v > 0 ? "+" + v : String(v);
}

function auditCard(audit) {
  if (!audit) return "";
  const pass = Boolean(audit.pass);
  const curve = (audit.curve || [])
    .map((c) => {
      const v = Math.max(0, Math.min(100, Number(c.meanScore) || 0));
      const low = v < 70 ? " low" : "";
      return `<div class="curve-row"><span>ch ${esc(c.chapter)}</span><div class="curve-bar${low}"><i style="width:${v}%"></i></div><span>${v}</span></div>`;
    })
    .join("");
  const breakers = (audit.breakers || []).slice(0, 10);
  const cont = audit.continuity || {};
  const tot = audit.totals || { words: 0, target: 0, drafted: 0, scenes: 0 };
  const weakest =
    audit.weakest ??
    (audit.scenes ? [...audit.scenes].filter((s) => s.words > 0).sort((a, b) => a.score - b.score)[0] : null);
  const drift = audit.drift
    ? `<span>drift <b>${signed(audit.drift.meanSentenceWords)}</b></span>`
    : "";

  return `<div class="audit-card">
    <div class="audit-top">
      <span class="audit-title">audit</span>
      <span class="badge ${pass ? "pass" : "fail"}">${pass ? "pass" : "needs work"}</span>
    </div>
    <div class="audit-stats">
      <span><b>${fmt.format(tot.words || 0)}</b> / ${fmt.format(tot.target || 0)} words</span>
      <span>scenes <b>${tot.drafted || 0}/${tot.scenes || 0}</b></span>
      ${drift}
      ${weakest ? `<span>weakest <b>${esc(weakest.id)} ${weakest.score}</b></span>` : ""}
    </div>
    ${curve ? `<div class="curve">${curve}</div>` : ""}
    ${breakers.length ? `<div class="breakers">${breakers.map((b) => `<span class="tag">${esc(b.phrase)} ×${b.count}</span>`).join("")}</div>` : ""}
    ${(cont.unansweredThreads || []).length ? `<p class="hint">threads without payoff: ${esc(cont.unansweredThreads.join("; "))}</p>` : ""}
    ${(cont.thinScenes || []).length ? `<p class="hint">thin scenes: ${esc(cont.thinScenes.join(", "))}</p>` : ""}
  </div>`;
}

function renderDone(summary) {
  const box = $("#run-result");
  const failures = summary.failures?.length
    ? `<p class="hint" style="color:var(--red)">${summary.failures.length} scene(s) failed: ${esc(summary.failures.map((f) => f.id).join(", "))}</p>`
    : "";
  const card = document.createElement("div");
  card.className = "audit-card";
  card.innerHTML = `
    <div class="audit-top">
      <span class="audit-title">compiled</span>
      <span class="badge ${summary.pass ? "pass" : "fail"}">${summary.pass ? "pass" : "needs work"}</span>
    </div>
    <div class="audit-stats">
      <span><b>${fmt.format(summary.words)}</b> / ${fmt.format(summary.targetWords)} words</span>
      <span>cost <b>$${Number(summary.costUsd).toFixed(3)}</b></span>
      <span>saved to <b>${esc(summary.slug)}</b></span>
    </div>
    ${failures}
    <div class="prompt-actions">
      <button type="button" class="primary" data-open-project="${esc(summary.slug)}">Read manuscript</button>
    </div>`;
  box.appendChild(card);
  card.querySelector("[data-open-project]").addEventListener("click", () => {
    switchView("library");
    openProject(summary.slug);
  });
}

/* ------------------------------------------------------------------ */
/* views + library                                                     */
/* ------------------------------------------------------------------ */

function switchView(view) {
  state.view = view;
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === view));
  $("#view-new").hidden = view !== "new";
  $("#view-library").hidden = view !== "library";
  $("#form-panel").hidden = view !== "new";
  $("#library-panel").hidden = view !== "library";
  if (view === "library") loadProjects();
}

async function loadProjects() {
  let data;
  try {
    data = await fetch("/api/projects").then((r) => r.json());
  } catch (err) {
    return;
  }
  state.projects = data.projects || [];
  const list = $("#library-list");
  if (!state.projects.length) {
    list.innerHTML = '<p class="hint">No stories yet. Run one from the New story tab.</p>';
    return;
  }
  list.innerHTML = state.projects
    .map(
      (p) => `<button type="button" class="library-item${state.readingSlug === p.slug ? " active" : ""}" data-slug="${esc(p.slug)}">
        <div class="li-title">${esc(p.title)}</div>
        <div class="li-meta">${fmt.format(p.draftedWords)}w · ${p.drafted}/${p.scenes} scenes · ${esc(p.voiceKey)}</div>
        <div class="li-premise">${esc(p.premise)}</div>
      </button>`,
    )
    .join("");
  $$(".library-item", list).forEach((btn) => btn.addEventListener("click", () => openProject(btn.dataset.slug)));
}

async function openProject(slug) {
  let res;
  try {
    res = await fetch(`/api/projects/${encodeURIComponent(slug)}`);
  } catch (err) {
    return;
  }
  if (!res.ok) return;
  const p = await res.json();
  state.readingSlug = slug;
  $("#reading-empty").hidden = true;
  $("#reading").hidden = false;
  $("#reading-voice").textContent = `${p.voiceLabel} · ${p.meta.form}`;
  $("#reading-title").textContent = p.meta.title;
  $("#reading-meta").textContent = `${fmt.format(p.words)} words · updated ${new Date(p.meta.updatedAt).toLocaleString()}`;
  $("#reading-audit").innerHTML = p.audit ? auditCard(p.audit) : "";
  $("#reading-body").innerHTML = renderMarkdown(p.manuscript || "");
  $$(".library-item").forEach((b) => b.classList.toggle("active", b.dataset.slug === slug));
  window.scrollTo({ top: 0, behavior: "smooth" });
}

/* ------------------------------------------------------------------ */
/* markdown (minimal, escaped)                                         */
/* ------------------------------------------------------------------ */

function renderMarkdown(md) {
  const lines = String(md).replace(/\r/g, "").split("\n");
  let html = "";
  let para = [];
  const inline = (s) => s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  const flush = () => {
    if (para.length) {
      html += `<p>${inline(esc(para.join(" ")))}</p>`;
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && line.startsWith("# ")) continue;
    if (!line.trim()) {
      flush();
      continue;
    }
    if (line.startsWith("## ")) {
      flush();
      html += `<h2>${esc(line.slice(3))}</h2>`;
      continue;
    }
    if (line.startsWith("# ")) {
      flush();
      html += `<h1>${esc(line.slice(2))}</h1>`;
      continue;
    }
    if (line.startsWith("> ")) {
      flush();
      html += `<blockquote>${inline(esc(line.slice(2)))}</blockquote>`;
      continue;
    }
    if (/^\s*---+\s*$/.test(line)) {
      flush();
      html += "<hr>";
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return html;
}
