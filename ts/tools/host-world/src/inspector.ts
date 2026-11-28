import {
  isRefused,
  maturityLabel,
  nameDoc,
  nameSource,
  PART_GUIDES,
  sourceKindLabel,
} from "./parts-catalog";
import { refinementForPart, slicesForPart } from "./refinements";
import { isHostWorldState } from "./scene/layout-contract";
import type { Maturity, ModelInfo, TlcSnapshot } from "./types";

interface InspectorElements {
  inspectTitle: HTMLElement;
  inspectTag: HTMLElement;
  inspectBody: HTMLElement;
}

interface InspectorActions {
  openModel(id: string, cfg?: string): void;
  stepAction(action: string): void;
  openSource: (opts: { module: string }) => void;
}

const HOST_WORLD = "host-world/HostWorld";

export function renderPartInspector(
  els: InspectorElements,
  snapshot: TlcSnapshot,
  partId: string,
  models: readonly ModelInfo[],
  actions: InspectorActions,
) {
  els.inspectBody.replaceChildren();

  if (!isHostWorldState(snapshot.state)) {
    const path = partId.startsWith("var:") ? partId.slice(4) : "__beacon__";
    const separator = path.indexOf("/");
    const varName = separator < 0 ? path : path.slice(0, separator);
    const itemId = separator < 0 ? undefined : path.slice(separator + 1);
    els.inspectTitle.textContent =
      varName === "__beacon__" ? snapshot.modelName : itemId ? varName + " / " + itemId : varName;
    els.inspectTag.textContent = varName === "__beacon__" ? "TLA+ SPEC" : "TLA+ VARIABLE";
    const backBtn = document.createElement("button");
    backBtn.type = "button";
    backBtn.className = "hw-btn";
    backBtn.textContent = "Return to HostWorld Switchyard";
    backBtn.addEventListener("click", () => actions.openModel(HOST_WORLD, "HostWorld.cfg"));
    els.inspectBody.appendChild(backBtn);
    const value = varName === "__beacon__" ? snapshot.invariants : snapshot.state[varName];
    const item =
      itemId === undefined || typeof value !== "object" || value === null
        ? value
        : Object.entries(value).find(([key]) => key === itemId)?.[1];
    appendInspectorValue(els.inspectBody, itemId === undefined ? "LIVE TLC VALUE" : itemId, item);
    return;
  }

  const s = snapshot.state;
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
        actions.stepAction(action);
      });
      review.appendChild(btn);
    }
    els.inspectBody.appendChild(review);
  }

  if (guide) {
    for (const [title, copy] of [
      ["FOR MEP ENGINEERS", guide.engineerSummary],
      ["SAFETY NET", guide.safetyNet],
    ]) {
      const block = inspectorBlock(title);
      const paragraph = document.createElement("p");
      paragraph.textContent = copy;
      block.append(paragraph);
      els.inspectBody.append(block);
    }
  }

  const availableSlices = slicesForPart(partId).filter(({ modelId }) =>
    models.some((model) => model.id === modelId),
  );
  if (availableSlices.length) {
    const block = inspectorBlock("OPEN TLA+ SLICE");
    const row = document.createElement("div");
    row.className = "hw-slice-links";
    for (const slice of availableSlices) {
      row.append(sourceButton(slice.label, () => actions.openModel(slice.modelId)));
    }
    block.append(row);
    els.inspectBody.append(block);
  }
  const refinement = refinementForPart(partId);
  if (refinement) els.inspectBody.append(refinementCard(refinement, actions.openSource));

  // Live TLA+ state readout for this part
  let slice: unknown = { hostPhase: s.hostPhase, cutRev: s.cutRev, offThread: s.offThread };
  if (docId) {
    const doc = s.docs[docId];
    if (doc)
      slice = {
        ...doc,
        source: nameSource(doc.source),
        activeTab: s.activeDoc[doc.revit] === docId,
        work: s.work[docId],
      };
  } else if (op) {
    slice = { ...op, target: nameDoc(op.doc), appliedTo: nameDoc(op.appliedDoc) };
  } else if (partId.startsWith("revit-")) {
    const rId = partId.slice(6);
    const rDocs = Object.fromEntries(
      Object.entries(s.docs)
        .filter(([, d]) => d.revit === rId)
        .map(([k, d]) => [
          nameDoc(k),
          {
            open: d.open,
            openId: d.openId,
            epoch: d.epoch,
            role: d.role,
            source: nameSource(d.source),
            isModified: d.isModified,
            digest: d.digest,
            baseDigest: d.baseDigest,
            work: s.work[k],
          },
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
    slice = held.map(({ seq, kind, doc, baseDigest }) => ({
      seq,
      kind,
      doc: nameDoc(doc),
      baseDigest,
    }));
  } else if (partId === "fence-bin") {
    slice = Object.values(s.ops).filter((item) => isRefused(item.stage));
  } else if (partId === "consumers-rail") {
    slice = { hostCut: s.cutRev, consumers: s.consumers };
  } else if (partId === "source-rail") {
    const maturities: Maturity[] = ["live", "vision"];
    for (const maturity of maturities) {
      const edges = (s.sources ?? [])
        .filter((edge) => edge.maturity === maturity)
        .map(
          ({ from, to, kind, source }) =>
            `${nameDoc(from)} → ${nameDoc(to)} · ${sourceKindLabel[kind]} · ${nameSource(source)}`,
        );
      appendInspectorValue(
        els.inspectBody,
        maturityLabel(maturity),
        edges.length ? edges.join("\n") : "No edges",
      );
    }
    const openDocs = Object.entries(s.docs).filter(([, doc]) => doc.open);
    appendInspectorValue(
      els.inspectBody,
      "OPEN DOCUMENTS",
      Object.fromEntries(
        openDocs.map(([id, { source, isModified, digest }]) => [
          nameDoc(id),
          { source: nameSource(source), isModified, digest },
        ]),
      ),
    );
    return;
  } else if (partId.startsWith("actor-")) {
    const aId = partId.slice(6);
    slice = { actor: aId, state: s.actors[aId] };
  } else if (partId === "offthread-bay") {
    slice = s.offThread;
  } else if (partId === "journal-drum") {
    slice = { receipts: s.receipts, work: s.work };
  }
  appendInspectorValue(els.inspectBody, "LIVE TLA+ STATE", slice);
}

function appendInspectorValue(parent: HTMLElement, label: string, value: unknown) {
  const block = inspectorBlock(label);
  const pre = document.createElement("pre");
  pre.className = "hw-inspect-kv";
  pre.textContent =
    typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "Unavailable");
  block.append(pre);
  parent.append(block);
}

function inspectorBlock(title: string) {
  const block = document.createElement("div");
  block.className = "hw-inspect-block";
  const heading = document.createElement("strong");
  heading.textContent = title;
  block.append(heading);
  return block;
}

function sourceButton(label: string, open: () => void) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hw-btn";
  button.textContent = label;
  button.addEventListener("click", open);
  return button;
}

function refinementCard(
  proof: NonNullable<ReturnType<typeof refinementForPart>>,
  openSource: InspectorActions["openSource"],
) {
  const block = inspectorBlock("REFINEMENT PROOF");
  block.classList.add("hw-refine-card");
  const proven = proof.status === "proven";
  const pill = document.createElement("span");
  pill.className = proven ? "hw-refine-pill--proven" : "hw-refine-pill--pending";
  pill.textContent = proven ? "PROVEN" : "PENDING R-1";
  pill.title = proven ? "TLC refinement proof" : "Pending trunk request R-1";
  const bridge = document.createElement("p");
  bridge.className = "hw-refine-bridge";
  const slice = proof.slice.modelId.split("/").at(-1);
  bridge.textContent = proven
    ? "HostWorld \u2500\u2500\u25b6 " + proof.contract + " \u25c0\u2500\u2500 " + slice
    : proof.contract + " / " + slice;
  const links = document.createElement("div");
  links.className = "hw-slice-links";
  const contract = sourceButton("Contract .tla", () => openSource({ module: proof.contract }));
  contract.title = proof.group + "/" + proof.contract + ".tla";
  links.append(contract);
  for (const [label, module] of Object.entries({
    "HostWorld proof": proof.hostProof,
    "Slice proof": proof.sliceProof,
  })) {
    if (module) {
      const button = sourceButton(label, () => openSource({ module }));
      button.title = module + ".tla";
      links.append(button);
    }
  }
  block.append(pill, bridge, links);
  return block;
}
