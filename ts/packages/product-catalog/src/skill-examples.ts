export const parameterTableExample = String.raw`const ui = await pe.uiReady;
const params = await pe.parameters();
window.addEventListener("pagehide", () => params.dispose(), { once: true });
const root = ui.createRoot(document.getElementById("table"));
async function render() {
  const rows = await readRows();
  root.render(ui.h(params.Table, {
    rows, columns, getRowId, bind, ariaLabel: "Parameters", onDone: render,
  }));
}
await render();`;

export const podExample = {
  manifest: String.raw`{
  "schemaVersion": 2,
  "id": "pipe-sizes",
  "name": "Pipe sizes",
  "version": "1.0.0",
  "description": "Choose a diameter for each pipe of the first piping system",
  "entrypoints": [],
  "cells": {
    "maxVelocity": { "home": "setting", "label": "Max velocity", "default": 8,
      "domain": { "kind": "number", "unit": "ft/s", "exclusiveMin": 0 } },
    "chosen": { "home": "work", "per": "subject", "record": true, "label": "Chosen diameter",
      "domain": { "kind": "number", "unit": "in", "exclusiveMin": 0 } }
  },
  "readings": {
    "publishes": { "pipe-sizes.pipes": { "fields": {
      "flow": { "label": "Flow", "unit": "gpm", "tolerance": 0.5 },
      "velocity": { "label": "Velocity", "unit": "ft/s" }
    } } },
    "consumes": ["mep.system.members"]
  }
}`,
  page: String.raw`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Pipe sizes</title>
<meta name="pe-needs" content="document">
<link rel="stylesheet" href="/pages/pe.css">
<script src="/pages/pe.js"></script>
<p id="says" role="status"></p>
<p id="limit"></p>
<button id="undo">Undo my last choice</button>
<table><tbody id="pipes"></tbody></table>
<script type="module">
  const PIPES = "mep.system.members";
  const at = (id) => document.getElementById(id);
  const says = (text) => { at("says").textContent = text; };
  const rows = new Map();
  let pipes = null, recorded = [], cells = null;

  const chosenOf = (pipe) => cells.get("chosen", pipe.uniqueId)?.value ?? null;
  const gpm = ({ value }) => (value === null ? null : Number((value * 448.831).toFixed(1)));
  const feetPerSecond = (pipe) => {
    const inches = chosenOf(pipe), { value } = pipe.flowCubicFeetPerSecond;
    return inches === null || value === null ? null : Number((value / (Math.PI * (inches / 24) ** 2)).toFixed(2));
  };

  async function record(pipe) {
    says("");
    const answer = await cells.record("chosen", pipe.uniqueId, "Sized on the Page");
    await readRecorded();
    if (!answer.ok) says(answer.error);
  }

  function rowOf(pipe) {
    const row = document.createElement("tr");
    const [name, choice, team, act] = [0, 1, 2, 3].map(() => row.insertCell());
    const [input, note, button] = ["input", "span", "button"].map((tag) => document.createElement(tag));
    const field = cells.field("chosen", pipe.uniqueId, { label: "Diameter of " + pipe.name });
    name.textContent = pipe.name;
    input.setAttribute("aria-label", "Diameter of " + pipe.name + " in inches");
    input.oninput = () => field.type(input.value);
    input.onkeydown = input.onblur = field.save;
    button.textContent = "Record " + pipe.name;
    button.addEventListener("click", () => record(pipe));
    choice.append(input, note);
    act.append(button);
    at("pipes").append(row);
    return { row, input, note, field, team };
  }

  function draw() {
    if (!cells) return;
    const { value, staged } = cells.get("maxVelocity") ?? {};
    const mine = staged?.find(({ tier }) => tier === "user");
    at("limit").textContent = "Max velocity " + (mine?.value ?? value) + " ft/s";
    if (!pipes) return;
    for (const pipe of pipes) {
      if (!rows.has(pipe.uniqueId)) rows.set(pipe.uniqueId, rowOf(pipe));
      const { input, note, field, team } = rows.get(pipe.uniqueId);
      if (input.value !== (field.text ?? "")) input.value = field.text;
      note.textContent = field.says;
      const kept = recorded.find(({ element }) => element === pipe.uniqueId);
      team.textContent = !kept ? "" : kept.contested ? "People disagree" : kept.value + " " + kept.unit + " by " + kept.by;
    }
    for (const [id, { row }] of rows)
      if (!pipes.some(({ uniqueId }) => uniqueId === id)) { row.remove(); rows.delete(id); }
    publish();
  }

  async function publish() {
    const answer = await pe.publish("pipe-sizes.pipes", pipes.map((pipe) => ({
      element: pipe.uniqueId,
      label: pipe.name,
      values: {
        flow: { value: gpm(pipe.flowCubicFeetPerSecond), unit: "gpm" },
        velocity: { value: feetPerSecond(pipe), unit: "ft/s" },
      },
    })));
    if (!answer.ok) says(answer.error);
  }

  async function readPipes() {
    const all = await pe.consume(PIPES, { request: { domain: "piping" } });
    if (!all.ok) return says(all.reason);
    const [first] = all.value.systems;
    const one = await pe.consume(PIPES, { request: { domain: "piping", systemUniqueId: first.uniqueId } });
    if (!one.ok) return says(one.reason);
    pipes = one.value.elements.filter(({ kind }) => kind === "curve");
    draw();
  }

  async function readRecorded() {
    const answer = await cells.recorded("chosen");
    if (!answer.ok) return says(answer.error);
    recorded = answer.values;
    draw();
  }

  at("undo").addEventListener("click", async () => {
    const answer = await cells.undo();
    says(answer.ok ? "" : answer.error);
  });
  if (pe.doc === null) says("Open this Page on a model.");
  else {
    cells = await pe.cells(draw);
    pe.followReading(PIPES, readPipes);
    await readPipes();
    await readRecorded();
  }
</script>
</html>`,
};

export const podApplyExample = String.raw`const PIPES = "mep.system.members", SHARED = "<pod id>.<name>";
let act = null, pipes = [], current = false;

async function read(request) {
  const opening = await pe.documentAct();
  const answer = await pe.consume(PIPES, { request, expectedDocument: opening });
  if (!answer.ok) return void says(answer.reason);
  act = opening;
  pipes = answer.value.elements;
  current = true;
  await publish();
  return true;
}

async function apply(request, edits) {
  const seen = { act, pipes };
  if (!(await read(request))) return;
  if (!pe.sameDocumentAct(seen.act, act) || JSON.stringify(seen.pipes) !== JSON.stringify(pipes))
    return says("Nothing was applied. The model changed. Check the new reading, then apply again.");
  current = false;
  await pe.withdraw(SHARED);
  let outcome = "Applied.";
  try {
    await pe.script("src/Apply.cs", { input: { edits }, expectedDocument: act });
  } catch (error) {
    outcome = "Not confirmed: " + error.message;
  }
  if (await read(request)) says(outcome);
}`;
