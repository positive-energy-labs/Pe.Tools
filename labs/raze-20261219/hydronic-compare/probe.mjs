// Can Hydronic's Pod math run outside its Page? And what can its contract say about a partial read?
//   node labs/raze-20261219/hydronic-compare/probe.mjs
import { size, hydraulics } from "../../../examples/pods/hydronic/pages/sizing/size.mjs";

const catalogs = { seg: [{ nominal: 15, inner: 16.1 }, { nominal: 20, inner: 21.6 }, { nominal: 25, inner: 27.3 }, { nominal: 32, inner: 35.9 }] };
const limits = { maxVelocity: 1.5, maxFriction: 400 };
const pipe = (uniqueId, flow, diameter, upstream) => ({ uniqueId, label: uniqueId, flow, diameter, length: 10, upstream, segment: "seg" });
const complete = [pipe("a", 0.4, 25, null), pipe("b", 0.2, 20, "a"), pipe("c", 0.2, 20, "a")];
// A partial read: one pipe has no flow, and the walk did not reach another from the pump.
const partial = [pipe("a", 0.4, 25, null), pipe("b", null, 20, "a"), pipe("c", 0.2, 20, "a")];
const out = {
  headless: typeof size === "function",
  hydraulics_0_4Ls_25mm: hydraulics(0.4, 27.3),
  complete: size(complete, catalogs, limits, {}, true).pumpHead,
  partialNoFlow: (({ unresolved, pumpHead }) => ({ unresolved, pumpHead }))(size(partial, catalogs, limits, {}, true)),
  partialUnrooted: size(complete, catalogs, limits, {}, false).pumpHead,
  // What the contract cannot carry: there is no field for the threshold a reading was taken under, the
  // limits' origin (firm vs local), a fork of either, or the elements the read did not include.
  inputsTheMathAccepts: ["pipes[] (uniqueId, flow, diameter, length, upstream, segment)", "catalogs", "limits {maxVelocity, maxFriction}", "chosen", "rooted: boolean"],
};
console.log(JSON.stringify(out, null, 2));
