import "@pe/kit/base.css";
import "./styles.css";
import { TlcClient } from "./client";
import {
  ACTION_GROUPS,
  describeEvent,
  groupForAction,
  isMisrouted,
  isRefused,
  lineageKindLabel,
  maturityLabel,
  nameActor,
  nameDoc,
  nameJob,
  nameRevit,
  PART_GUIDES,
} from "./parts-catalog";
import { isHostWorldState } from "./scene/layout-contract";
import { HostWorldStage } from "./scene/stage";
import type { HostWorldState, Maturity, ModelInfo, TlcSnapshot } from "./types";

const HOST_WORLD = "host-world/HostWorld";

/**
 * Station -> real production TLA+ specs for 1-click drilldown from Switchyard.
 */
const STATION_SLICES: Record<string, Array<{ label: string; modelId: string }>> = {
  "fence-gate": [
    { label: "SDK DocumentIdentity.tla", modelId: "sdk/DocumentIdentity" },
    { label: "DocumentIdentityConsumer.tla", modelId: "kernel-tla/DocumentIdentityConsumer" },
  ],
  "journal-drum": [
    { label: "WorkCommit.tla", modelId: "kernel-tla/WorkCommit" },
    { label: "WorkLineage.tla", modelId: "kernel-tla/WorkLineage" },
  ],
  "host-kernel": [
    { label: "ShellReadings.tla", modelId: "kernel-tla/ShellReadings" },
    { label: "KernelComposition.tla", modelId: "kernel-tla/KernelComposition" },
  ],
};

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

// Action groups carry the category; the only hue on an action button is "this step would break an invariant".
function toneForAction(_name: string, wouldBreak: boolean): string {
  return wouldBreak ? "bug" : "";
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

const els = {
  engineBadge: document.getElementById("engine-badge")!,
  modelSelect: document.getElementById("model-select") as HTMLSelectElement,
  internalSpecs: document.getElementById("internal-specs") as HTMLInputElement,
  cfgSelect: document.getElementById("cfg-select") as HTMLSelectElement,
  initWrap: document.getElementById("init-wrap") as HTMLElement,
  initSelect: document.getElementById("init-select") as HTMLSelectElement,
  btnReload: document.getElementById("btn-reload") as HTMLButtonElement,
  btnFindBug: document.getElementById("btn-find-bug") as HTMLButtonElement,
  tlcLatency: document.getElementById("tlc-latency")!,
  btnTheme: document.getElementById("btn-theme") as HTMLButtonElement,
  btnFrame: document.getElementById("btn-frame") as HTMLButtonElement,
  invariantList: document.getElementById("invariant-list")!,
  lastEventBanner: document.getElementById("last-event-banner")!,
  readout: document.getElementById("event-readout")!,
  readoutTag: document.getElementById("event-readout-tag")!,
  maturity: document.getElementById("event-maturity")!,
  stepCounter: document.getElementById("step-counter")!,
  btnPlay: document.getElementById("btn-play") as HTMLButtonElement,
  btnBack: document.getElementById("btn-back") as HTMLButtonElement,
  btnStep: document.getElementById("btn-step") as HTMLButtonElement,
  btnReset: document.getElementById("btn-reset") as HTMLButtonElement,
  tempoSlider: document.getElementById("tempo-slider") as HTMLInputElement,
  tempoVal: document.getElementById("tempo-val")!,
  chaosSlider: document.getElementById("chaos-slider") as HTMLInputElement,
  chaosVal: document.getElementById("chaos-val")!,
  actionCount: document.getElementById("action-count")!,
  injectGrid: document.getElementById("inject-grid")!,
  inspectTitle: document.getElementById("inspect-title")!,
  inspectTag: document.getElementById("inspect-tag")!,
  inspectBody: document.getElementById("inspect-body")!,
  transCount: document.getElementById("trans-count")!,
  transitionsList: document.getElementById("transitions-list")!,
  sourceDialog: document.getElementById("source-dialog") as HTMLDialogElement,
  sourceTitle: document.getElementById("source-dialog-title")!,
  sourceCode: document.getElementById("source-dialog-code")!,
  sourceClose: document.getElementById("source-dialog-close") as HTMLButtonElement,
};

const stage = new HostWorldStage(
  document.getElementById("stage-canvas-host")!,
  document.getElementById("stage-labels")!,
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
    chip.addEventListener("click", () => openSourceModal(inv.name));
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
      const tone = toneForAction(actionName, breakKnown && info.wouldBreak);
      btn.className = `hw-inject-btn${tone ? ` hw-inject-btn--${tone}` : ""}`;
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
  const s = snap.state as unknown as HostWorldState;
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
  const partId = selectedPart ?? "host-kernel";
  els.inspectBody.replaceChildren();

  if (!isHostWorldState(snapshot.state)) {
    const varName = partId.startsWith("var:") ? partId.slice(4) : "__beacon__";
    els.inspectTitle.textContent = varName === "__beacon__" ? snapshot.modelName : varName;
    els.inspectTag.textContent = varName === "__beacon__" ? "TLA+ SPEC" : "TLA+ VARIABLE";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "hw-btn";
    backBtn.textContent = "Return to HostWorld Switchyard";
    backBtn.addEventListener("click", () => openModel(HOST_WORLD, "HostWorld.cfg"));
    els.inspectBody.appendChild(backBtn);
    const value = varName === "__beacon__" ? snapshot.invariants : snapshot.state[varName];
    appendInspectorValue("LIVE TLC VALUE", value);
    return;
  }

  const s = snapshot.state as unknown as HostWorldState;
  const guide = PART_GUIDES[partId];
  const docId = partId.startsWith("doc-") ? partId.slice(4) : null;
  const op = partId.startsWith("op-") ? s.ops[partId.slice(3)] : undefined;
  els.inspectTitle.textContent = docId
    ? nameDoc(docId)
    : op
      ? `Operation #${op.seq}`
      : (guide?.title ?? partId);
  els.inspectTag.textContent =
    (docId ? s.docs[docId]?.role : (op?.kind ?? guide?.role ?? "TLC ENTITY"))?.toUpperCase() ?? "";

  const held = Object.values(s.ops).filter((item) => item.stage === "held_for_human");
  if (partId === "human-hold" || held.length) {
    const review = document.createElement("div");
    review.className = "hw-slice-links";
    const status = document.createElement("span");
    status.textContent = `Human Hold · ${held.length} awaiting review`;
    review.appendChild(status);
    for (const [label, action] of [
      ["Approve", "ApproveHeldAct"],
      ["Reject", "RejectHeldAct"],
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hw-btn";
      btn.textContent = label;
      btn.disabled = !snapshot.transitions.some((t) => t.action === action);
      btn.addEventListener("click", () => {
        bugPlaybackQueue = [];
        runStep(() => client.stepAction(action));
      });
      review.appendChild(btn);
    }
    els.inspectBody.appendChild(review);
  }

  if (guide) {
    const b1 = document.createElement("div");
    b1.className = "hw-inspect-block";
    b1.innerHTML = `<strong>FOR MEP ENGINEERS</strong><p>${escapeHtml(guide.engineerSummary)}</p>`;
    const b2 = document.createElement("div");
    b2.className = "hw-inspect-block";
    b2.innerHTML = `<strong>SAFETY NET</strong><p>${escapeHtml(guide.safetyNet)}</p>`;
    els.inspectBody.append(b1, b2);
  }

  // Station drilldown into real production kernel/SDK TLA+ models
  const slices = STATION_SLICES[partId];
  if (slices && slices.length) {
    const sliceBlock = document.createElement("div");
    sliceBlock.className = "hw-inspect-block";
    sliceBlock.innerHTML = `<strong>OPEN REAL PRODUCTION TLA+ SLICE</strong>`;
    const row = document.createElement("div");
    row.className = "hw-slice-links";
    for (const sl of slices) {
      if (!models.some((m) => m.id === sl.modelId)) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hw-btn";
      btn.textContent = sl.label;
      btn.addEventListener("click", () => openModel(sl.modelId));
      row.appendChild(btn);
    }
    sliceBlock.appendChild(row);
    els.inspectBody.appendChild(sliceBlock);
  }

  // Live TLA+ state readout for this part
  let slice: unknown = { hostPhase: s.hostPhase, cutRev: s.cutRev, offThread: s.offThread };
  if (docId) {
    const doc = s.docs[docId];
    if (doc) slice = { ...doc, activeTab: s.activeDoc[doc.revit] === docId, work: s.work[docId] };
  } else if (op) {
    slice = { ...op, target: nameDoc(op.doc), appliedTo: nameDoc(op.appliedDoc) };
  } else if (partId.startsWith("revit-")) {
    const rId = partId.slice(6);
    const rDocs = Object.fromEntries(
      Object.entries(s.docs)
        .filter(([, d]) => d.revit === rId)
        .map(([k, d]) => [
          nameDoc(k),
          { open: d.open, openId: d.openId, epoch: d.epoch, role: d.role, work: s.work[k] },
        ]),
    );
    slice = {
      phase: s.revitPhase[rId],
      incarnation: s.revitInc[rId],
      activeTab: nameDoc(s.activeDoc[rId]),
      runningOp: s.revitRunning[rId],
      queue: s.revitQueue[rId],
      documents: rDocs,
    };
  } else if (partId === "human-hold") {
    slice = held.map(({ seq, kind, doc, baseRev }) => ({ seq, kind, doc: nameDoc(doc), baseRev }));
  } else if (partId === "fence-bin") {
    slice = Object.values(s.ops).filter((item) => isRefused(item.stage));
  } else if (partId === "consumers-rail") {
    slice = { hostCut: s.cutRev, consumers: s.consumers };
  } else if (partId === "lineage-rail") {
    for (const maturity of ["live", "vision"] as const) {
      const edges = s.lineage
        .filter((edge) => edge.maturity === maturity)
        .map(
          ({ from, to, kind }) => `${nameDoc(from)} → ${nameDoc(to)} · ${lineageKindLabel[kind]}`,
        );
      appendInspectorValue(maturityLabel(maturity), edges.length ? edges.join("\n") : "No edges");
    }
    return;
  } else if (partId.startsWith("actor-")) {
    const aId = partId.slice(6);
    slice = { actor: aId, state: s.actors[aId] };
  } else if (partId === "offthread-bay") {
    slice = s.offThread;
  } else if (partId === "journal-drum") {
    slice = { receipts: s.receipts, work: s.work };
  }
  appendInspectorValue("LIVE TLA+ STATE", slice);
}

function appendInspectorValue(label: string, value: unknown) {
  const block = document.createElement("div");
  block.className = "hw-inspect-block";
  const reading =
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "Unavailable");
  block.innerHTML = `<strong>${escapeHtml(label)}</strong><pre class="hw-inspect-kv">${escapeHtml(reading)}</pre>`;
  els.inspectBody.appendChild(block);
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

async function openSourceModal(highlightToken?: string) {
  try {
    const data = await client.getSource();
    els.sourceTitle.textContent = `${data.modelId} (${data.sourcePath})`;
    const lines = data.source.split(/\r?\n/);
    els.sourceCode.textContent = lines
      .map((l, i) => `${String(i + 1).padStart(4)}  ${l}`)
      .join("\n");
    els.sourceDialog.showModal();
    if (highlightToken) {
      const idx = lines.findIndex((l) => l.includes(highlightToken));
      if (idx > 0) els.sourceCode.scrollTop = Math.max(0, (idx - 4) * 16.5);
    }
  } catch (e) {
    console.error(e);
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
    stage.applyCameraPreset(btn.dataset.cam as "iso" | "top" | "front" | "revits");
  });
});

window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement | null)?.tagName;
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
  if (bugPlaybackQueue.length > 0) {
    const nextIdx = bugPlaybackQueue.shift()!;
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
