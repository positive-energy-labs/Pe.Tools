import "@pe/kit/base.css";
import "./styles.css";
import { TlcClient } from "./client";
import { renderPartInspector } from "./inspector";
import {
  ACTION_GROUPS,
  describeEvent,
  groupForAction,
  isMisrouted,
  isRefused,
  maturityLabel,
  nameActor,
  nameDoc,
  nameJob,
  nameRevit,
} from "./parts-catalog";
import { isHostWorldState } from "./scene/layout-contract";
import { HostWorldStage } from "./scene/stage";
import type { Maturity, ModelInfo, TlcSnapshot } from "./types";

function buildHostWorldWeights(chaos: number): Record<string, number> {
  return {
    CompleteInRevit: 4.5,
    FinishOffThread: 4.2,
    HostRecover: 5.0,
    DispatchToRevit: 3.8,
    RefuseStaleFence: 4.0,
    RefuseClosed: 4.0,
    RefuseConflict: 4.0,
    DismissModal: 3.2,
    SessionResetRevit: 3.2,
    CancelQueuedOp: 2.8,
    EnqueueRead: 2.4,
    EnqueueWrite: 2.6,
    EnqueuePreview: 2.8,
    EnqueueSync: 1.8,
    ApproveHeldAct: 4.0,
    RejectHeldAct: 1.1,
    EditWorkWhileBusy: 4.2,
    SyncConsumers: 0.9,
    SwitchActiveTab: 1.3,
    StartOffThread: 2.4,
    StageWork: 1.9,
    DetachCopyForPea: 2.0,
    ApplyBackToMain: 3.2,
    DiscardDetachedBranch: 0.25 + chaos,
    SaveAsMainDoc: 0.6 + chaos * 2.2,
    CloseAndReopenDoc: 0.6 + chaos * 2.2,
    RevitModalJam: Math.max(0.05, chaos * 2.8),
    RevitApiHang: Math.max(0.05, chaos * 2.2),
    RevitCrash: Math.max(0.02, chaos * 1.4),
    HostCrash: Math.max(0.01, chaos * 0.35),
  };
}

const client = new TlcClient();
let models: ModelInfo[] = [];
let snapshot: TlcSnapshot | null = null;
let selectedPart: string | null = "host-kernel";
// ponytail: `?paused` boots still so a staged server state can be inspected or captured as-is.
let playing = !new URLSearchParams(location.search).has("paused");
let tempo = 1.2;
let chaos = 0.35;
let dark = false;
let stepping = false;
let bugPlaybackQueue: number[] = [];

function mustEl<T extends HTMLElement>(id: string, Ctor: { new (): T }): T {
  const el = document.getElementById(id);
  if (el instanceof Ctor) return el;
  throw new Error("Missing or invalid element #" + id);
}

const els = {
  engineBadge: mustEl("engine-badge", HTMLElement),
  modelSelect: mustEl("model-select", HTMLSelectElement),
  internalSpecs: mustEl("internal-specs", HTMLInputElement),
  cfgSelect: mustEl("cfg-select", HTMLSelectElement),
  initWrap: mustEl("init-wrap", HTMLElement),
  initSelect: mustEl("init-select", HTMLSelectElement),
  btnReload: mustEl("btn-reload", HTMLButtonElement),
  btnFindBug: mustEl("btn-find-bug", HTMLButtonElement),
  tlcLatency: mustEl("tlc-latency", HTMLElement),
  btnTheme: mustEl("btn-theme", HTMLButtonElement),
  btnFrame: mustEl("btn-frame", HTMLButtonElement),
  invariantList: mustEl("invariant-list", HTMLElement),
  lastEventBanner: mustEl("last-event-banner", HTMLElement),
  readout: mustEl("event-readout", HTMLElement),
  readoutTag: mustEl("event-readout-tag", HTMLElement),
  maturity: mustEl("event-maturity", HTMLElement),
  stepCounter: mustEl("step-counter", HTMLElement),
  btnPlay: mustEl("btn-play", HTMLButtonElement),
  btnBack: mustEl("btn-back", HTMLButtonElement),
  btnStep: mustEl("btn-step", HTMLButtonElement),
  btnReset: mustEl("btn-reset", HTMLButtonElement),
  tempoSlider: mustEl("tempo-slider", HTMLInputElement),
  tempoVal: mustEl("tempo-val", HTMLElement),
  chaosSlider: mustEl("chaos-slider", HTMLInputElement),
  chaosVal: mustEl("chaos-val", HTMLElement),
  actionCount: mustEl("action-count", HTMLElement),
  injectGrid: mustEl("inject-grid", HTMLElement),
  inspectTitle: mustEl("inspect-title", HTMLElement),
  inspectTag: mustEl("inspect-tag", HTMLElement),
  inspectBody: mustEl("inspect-body", HTMLElement),
  transCount: mustEl("trans-count", HTMLElement),
  transitionsList: mustEl("transitions-list", HTMLElement),
  sourceDialog: mustEl("source-dialog", HTMLDialogElement),
  sourceTitle: mustEl("source-dialog-title", HTMLElement),
  sourceCode: mustEl("source-dialog-code", HTMLElement),
  sourceClose: mustEl("source-dialog-close", HTMLButtonElement),
};

const stage = new HostWorldStage(
  mustEl("stage-canvas-host", HTMLElement),
  mustEl("stage-labels", HTMLElement),
  {
    onSelectPart(partId) {
      selectedPart = partId;
      renderInspector();
    },
  },
);

function setPlaying(next: boolean) {
  playing = next;
  els.btnPlay.textContent = playing ? "Pause" : "Play";
  stage.setPaused(!playing);
}

function populateModels() {
  const current = snapshot?.modelId;
  els.modelSelect.replaceChildren();
  for (const m of models) {
    if (m.audience !== "exhibit" && !els.internalSpecs.checked && m.id !== current) continue;
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = `${m.group} / ${m.name}${m.audience === "dev-internal" ? " [internal]" : ""}`;
    opt.selected = m.id === current;
    els.modelSelect.appendChild(opt);
  }
}

function populateCfgs(modelId: string, selectedCfg: string) {
  const m = models.find((x) => x.id === modelId);
  els.cfgSelect.replaceChildren();
  if (!m) return;
  for (const cfg of m.cfgs) {
    const opt = document.createElement("option");
    opt.value = cfg;
    opt.textContent = cfg.replace(`${m.name}__`, "").replace(`${m.name}-`, "");
    if (cfg === selectedCfg) opt.selected = true;
    els.cfgSelect.appendChild(opt);
  }
}

function populateInits(initCount: number, initIndex: number) {
  els.initWrap.style.display = initCount > 1 ? "inline-flex" : "none";
  if (initCount <= 1) return;
  els.initSelect.replaceChildren();
  for (let i = 0; i < initCount; i++) {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = `#${i + 1} / ${initCount}`;
    if (i === initIndex) opt.selected = true;
    els.initSelect.appendChild(opt);
  }
}

/** Real verdicts only: an invariant TLC could not evaluate is "unknown", never "violated" (house law 2). */
function verdicts(snap: TlcSnapshot) {
  const all = [...snap.invariants, ...snap.impliedActions];
  return {
    violated: all.filter((i) => !i.ok && !i.error).map((i) => i.name),
    unknown: all.filter((i) => !i.ok && i.error).map((i) => i.name),
  };
}

function renderSnapshot(snap: TlcSnapshot) {
  const modelChanged = snapshot?.modelId !== snap.modelId;
  snapshot = snap;
  stage.updateSnapshot(snap);
  if (modelChanged) {
    populateModels();
    stage.selectPart(null);
  }

  const { violated, unknown } = verdicts(snap);
  els.engineBadge.textContent = violated.length
    ? "INVARIANT VIOLATED"
    : unknown.length
      ? "CHECK ERROR"
      : snap.transitionsTruncated
        ? "LIVE TLC · TRUNCATED"
        : "LIVE TLC";
  els.engineBadge.className = `hw-badge ${
    violated.length
      ? "hw-badge--alarm"
      : unknown.length || snap.transitionsTruncated
        ? "hw-badge--warn"
        : "hw-badge--live"
  }`;
  els.engineBadge.title = unknown.length ? `TLC could not evaluate: ${unknown.join(", ")}` : "";
  els.tlcLatency.textContent = `${snap.tlcMs.toFixed(1)} ms`;
  els.stepCounter.textContent = `Step ${snap.stepIndex} / ${snap.historyLength - 1}`;
  els.btnBack.disabled = snap.stepIndex <= 0;
  els.btnReload.className = `hw-btn${snap.fileChangedOnDisk ? " hw-btn--dirty" : ""}`;
  els.btnReload.textContent = snap.fileChangedOnDisk ? "Reload .tla *" : "Reload .tla";

  els.modelSelect.value = snap.modelId;
  populateCfgs(snap.modelId, snap.cfg);
  populateInits(snap.initCount, snap.initIndex);

  // Invariants strip: holds / violated / could-not-evaluate are three different marks.
  els.invariantList.replaceChildren();
  for (const inv of [...snap.invariants, ...snap.impliedActions]) {
    const chip = document.createElement("button");
    chip.type = "button";
    const state = inv.ok ? "ok" : inv.error ? "unknown" : "broken";
    chip.className = `hw-inv-chip hw-inv-chip--${state}`;
    chip.textContent = inv.name;
    chip.title =
      state === "ok"
        ? "Holds in this state (click for TLA+)"
        : state === "broken"
          ? `Violated: ${inv.name}`
          : `TLC could not evaluate: ${inv.error}`;
    chip.addEventListener("click", () => openSourceModal({ highlightToken: inv.name }));
    els.invariantList.appendChild(chip);
  }

  renderReadout(snap, violated);

  // Enabled actions, grouped by verb and projected purely from snap.transitions.
  const grouped = new Map<string, { count: number; wouldBreak: boolean }>();
  for (const t of snap.transitions) {
    const cur = grouped.get(t.action) ?? { count: 0, wouldBreak: false };
    cur.count++;
    if (t.wouldBreak) cur.wouldBreak = true;
    grouped.set(t.action, cur);
  }
  // wouldBreak folds in invariants that fail to evaluate; while any do, it cannot single out a real bug.
  const breakKnown = unknown.length === 0;
  els.actionCount.textContent = `${grouped.size} enabled`;
  els.injectGrid.replaceChildren();
  for (const groupName of ACTION_GROUPS) {
    const actions = [...grouped.entries()].filter(([name]) => groupForAction(name) === groupName);
    if (!actions.length) continue;
    const row = document.createElement("div");
    row.className = "hw-action-group";
    const head = document.createElement("span");
    head.className = "hw-action-group-name";
    head.textContent = groupName;
    const btns = document.createElement("div");
    btns.className = "hw-action-group-btns";
    for (const [actionName, info] of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        breakKnown && info.wouldBreak ? "hw-inject-btn hw-inject-btn--bug" : "hw-inject-btn";
      btn.textContent = actionName;
      if (info.count > 1) {
        const n = document.createElement("span");
        n.className = "hw-inject-count";
        n.textContent = String(info.count);
        btn.appendChild(n);
      }
      btn.title = `${info.count} legal ${actionName} step${info.count === 1 ? "" : "s"} from this state`;
      btn.addEventListener("click", () => {
        bugPlaybackQueue = [];
        runStep(() => client.stepAction(actionName));
      });
      btns.appendChild(btn);
    }
    row.append(head, btns);
    els.injectGrid.appendChild(row);
  }

  // Transitions list
  els.transCount.textContent = `${snap.transitions.length}${snap.transitionsTruncated ? "+" : ""}`;
  els.transitionsList.replaceChildren();
  for (const t of snap.transitions.slice(0, 40)) {
    const row = document.createElement("button");
    row.type = "button";
    const bug = breakKnown && t.wouldBreak;
    row.className = `hw-trans-row${bug ? " hw-trans-row--bug" : ""}`;
    const actorTag = t.actor && t.actor !== "none" ? nameActor(t.actor) : "";
    const targetTag =
      t.doc && t.doc !== "none"
        ? nameDoc(t.doc).replace(/\.rvt$|\.rfa$/, "")
        : t.revit && t.revit !== "none" && t.revit !== "host"
          ? nameRevit(t.revit)
          : t.detail && t.detail.length < 18
            ? nameJob(t.detail)
            : t.changedVars.slice(0, 2).join(",");
    const meta = [actorTag, targetTag].filter(Boolean).join(" · ");
    row.innerHTML = `<span>${bug ? "! " : ""}${escapeHtml(t.action)}</span><span class="hw-micro">${escapeHtml(meta)}</span>`;
    row.addEventListener("click", () => runStep(() => client.stepTransition(t.id)));
    els.transitionsList.appendChild(row);
  }

  renderInspector();
}

/** One plain-English line: what the last step did and why the model stayed safe (or which rule broke). */
function renderReadout(snap: TlcSnapshot, violated: string[]) {
  if (!isHostWorldState(snap.state)) {
    setReadout(
      violated.length ? "alarm" : "",
      violated.length ? `Broken · ${violated.join(", ")}` : snap.actionName,
      `TLC step ${snap.stepIndex} of ${snap.modelName}`,
    );
    return;
  }
  const s = snap.state;
  const le = s.lastEvent;
  const op = le.opSlot ? s.ops[String(le.opSlot)] : undefined;
  const { tone, text } = describeEvent({
    ...le,
    fenceOk: op ? op.validAtApply : null,
    kind: op && op.kind !== "none" ? op.kind : null,
    held: op?.stage === "held_for_human",
    refused: op ? isRefused(op.stage) : false,
  });
  if (op && isMisrouted(op)) {
    setReadout(
      "alarm",
      "Wrong document",
      `Target ${nameDoc(op.doc)} · applied to ${nameDoc(op.appliedDoc)}`,
      le.maturity,
    );
  } else if (violated.length) {
    setReadout("alarm", `Broken · ${violated.join(", ")}`, text, le.maturity);
  } else {
    setReadout(tone, le.action, text, le.maturity);
  }
}

function setReadout(tone: string, tag: string, text: string, maturity?: Maturity) {
  els.readout.className = `hw-readout${tone ? ` hw-readout--${tone}` : ""}`;
  els.readoutTag.textContent = tag;
  els.lastEventBanner.textContent = text;
  els.lastEventBanner.title = text;
  els.maturity.hidden = maturity !== "live" && maturity !== "vision";
  els.maturity.textContent = maturity ? maturityLabel(maturity) : "";
  els.maturity.classList.toggle("hw-maturity--vision", maturity === "vision");
}

function renderInspector() {
  if (!snapshot) return;
  renderPartInspector(els, snapshot, selectedPart ?? "host-kernel", models, {
    openModel,
    openSource: openSourceModal,
    stepAction(action) {
      bugPlaybackQueue = [];
      runStep(() => client.stepAction(action));
    },
  });
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function openSourceModal(opts?: { module?: string; highlightToken?: string }) {
  try {
    const data = await client.getSource(opts);
    const highlightToken = opts?.highlightToken;
    els.sourceTitle.textContent = `${data.modelId} (${data.sourcePath})`;
    const lines = data.source.split(/\r?\n/);
    els.sourceCode.textContent = lines
      .map((l, i) => `${String(i + 1).padStart(4)}  ${l}`)
      .join("\n");
    if (!els.sourceDialog.open) els.sourceDialog.showModal();
    els.sourceCode.scrollTop = 0;
    if (highlightToken) {
      const idx = lines.findIndex((l) => l.includes(highlightToken));
      if (idx > 0) els.sourceCode.scrollTop = Math.max(0, (idx - 4) * 16.5);
    }
  } catch (e) {
    els.sourceTitle.textContent = opts?.module ?? "TLA+ source";
    els.sourceCode.textContent = "Could not load source. " + String(e);
    if (!els.sourceDialog.open) els.sourceDialog.showModal();
  }
}

async function runStep(fn: () => Promise<TlcSnapshot>) {
  if (stepping) return;
  stepping = true;
  try {
    const next = await fn();
    renderSnapshot(next);
    if (verdicts(next).violated.length) {
      setPlaying(false);
      bugPlaybackQueue = [];
    }
  } catch (e) {
    console.error("TLC step failed:", e);
  } finally {
    stepping = false;
  }
}

function stepAutoNow() {
  const weights = snapshot && isHostWorldState(snapshot.state) ? buildHostWorldWeights(chaos) : {};
  return client.stepWeighted(weights);
}

function openModel(id: string, cfg?: string) {
  if (stepping) return;
  setPlaying(false);
  bugPlaybackQueue = [];
  runStep(() => client.load(id, cfg));
}

// Controls
els.btnPlay.addEventListener("click", () => setPlaying(!playing));
els.btnStep.addEventListener("click", () => {
  bugPlaybackQueue = [];
  runStep(stepAutoNow);
});
els.btnBack.addEventListener("click", () => {
  setPlaying(false);
  bugPlaybackQueue = [];
  runStep(() => client.back());
});
els.btnReset.addEventListener("click", () => {
  bugPlaybackQueue = [];
  runStep(() => client.reset());
});
els.tempoSlider.addEventListener("input", () => {
  tempo = Number(els.tempoSlider.value);
  els.tempoVal.textContent = `${tempo.toFixed(1)}/s`;
});
els.chaosSlider.addEventListener("input", () => {
  chaos = Number(els.chaosSlider.value);
  els.chaosVal.textContent = `${Math.round(chaos * 100)}%`;
});
els.internalSpecs.addEventListener("change", populateModels);
els.modelSelect.addEventListener("change", () => openModel(els.modelSelect.value));
els.cfgSelect.addEventListener("change", () => {
  bugPlaybackQueue = [];
  runStep(() => client.load(els.modelSelect.value, els.cfgSelect.value, 0));
});
els.initSelect.addEventListener("change", () => {
  bugPlaybackQueue = [];
  runStep(() =>
    client.load(els.modelSelect.value, els.cfgSelect.value, Number(els.initSelect.value)),
  );
});
els.btnReload.addEventListener("click", () => {
  bugPlaybackQueue = [];
  runStep(() => client.reload());
});
els.btnFindBug.addEventListener("click", async () => {
  if (stepping) return;
  setPlaying(false);
  bugPlaybackQueue = [];
  stepping = true;
  els.btnFindBug.disabled = true;
  els.btnFindBug.textContent = "Searching…";
  try {
    const isHost = snapshot ? isHostWorldState(snapshot.state) : false;
    const res = await client.findBug(
      isHost
        ? {
            skipPasses: [
              [
                "StartOffThread",
                "FinishOffThread",
                "EnqueueRead",
                "EnqueuePreview",
                "CancelQueuedOp",
                "DiscardDetachedBranch",
                "DismissModal",
                "SessionResetRevit",
                "RevitModalJam",
                "RevitApiHang",
                "RevitCrash",
                "SwitchActiveTab",
                "SyncConsumers",
                "EnqueueSync",
                "CloseAndReopenDoc",
                "SaveAsMainDoc",
              ],
              [
                "StartOffThread",
                "FinishOffThread",
                "EnqueueRead",
                "EnqueuePreview",
                "CancelQueuedOp",
                "DiscardDetachedBranch",
                "DismissModal",
                "SessionResetRevit",
                "RevitModalJam",
                "RevitApiHang",
                "RevitCrash",
              ],
            ],
            ignoreVars: ["cutRev", "lastEvent", "nextOpSeq", "actors"],
            maxStates: 20000,
            maxDepth: 9,
          }
        : { maxStates: 6000, maxDepth: 7 },
    );
    if (res.found && res.startIndex !== undefined && res.endIndex !== undefined) {
      setReadout(
        "alarm",
        "Seek bug",
        `TLC found the shortest path to ${res.brokenInvariant}: ${res.steps?.length} steps (${res.ms} ms). Playing it back.`,
      );
      bugPlaybackQueue = [];
      for (let idx = res.startIndex + 1; idx <= res.endIndex; idx++) bugPlaybackQueue.push(idx);
      setPlaying(true);
    } else {
      setReadout(
        "done",
        "Seek bug",
        `TLC explored ${res.explored} states in ${res.ms} ms and found no invariant violation.`,
      );
    }
  } catch (e) {
    console.error(e);
  } finally {
    stepping = false;
    els.btnFindBug.disabled = false;
    els.btnFindBug.textContent = "Seek Bug";
  }
});
els.btnTheme.addEventListener("click", () => {
  dark = !dark;
  document.documentElement.classList.toggle("dark", dark);
  els.btnTheme.textContent = dark ? "Light" : "Dark";
  stage.setDark(dark);
});
els.btnFrame.addEventListener("click", () => stage.frameSelection());
els.sourceClose.addEventListener("click", () => els.sourceDialog.close());

document.querySelectorAll<HTMLButtonElement>(".hw-cam-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = btn.dataset.cam;
    if (preset === "iso" || preset === "top" || preset === "front" || preset === "revits") {
      stage.applyCameraPreset(preset);
    }
  });
});

window.addEventListener("keydown", (e) => {
  if (els.sourceDialog.open) return;
  const tag = e.target instanceof HTMLElement ? e.target.tagName : undefined;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
  if (e.key === "f" || e.key === "F") stage.frameSelection();
  else if (e.key === " ") {
    e.preventDefault();
    setPlaying(!playing);
  }
});

let lastTickAt = performance.now();
setInterval(() => {
  if (!playing || stepping || !snapshot) return;
  const now = performance.now();
  if (now - lastTickAt < 1000 / Math.max(0.2, tempo)) return;
  lastTickAt = now;
  const nextIdx = bugPlaybackQueue.shift();
  if (nextIdx !== undefined) {
    runStep(() => client.jump(nextIdx));
  } else {
    runStep(stepAutoNow);
  }
}, 90);

async function boot() {
  setPlaying(playing);
  try {
    models = await client.listModels();
    const initial = await client.getState();
    renderSnapshot(initial);
  } catch (err) {
    els.engineBadge.textContent = "TLC DAEMON OFFLINE";
    els.engineBadge.className = "hw-badge hw-badge--alarm";
    setReadout(
      "alarm",
      "Offline",
      `Start the server: node ts/tools/host-world/dev.ts (${String(err)})`,
    );
  }
}

boot();
