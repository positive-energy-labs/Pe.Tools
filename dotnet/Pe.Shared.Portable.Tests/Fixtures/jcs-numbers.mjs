// Generates jcs-numbers.txt: one "<IEEE-754 bits as 16 hex digits> <JSON.stringify(value)>" line per double.
// ECMAScript Number::toString is the RFC 8785 number form, so these lines are the expected canonical numbers.
// Regenerate (Node 20+): node dotnet/Pe.Shared.Portable.Tests/Fixtures/jcs-numbers.mjs > dotnet/Pe.Shared.Portable.Tests/Fixtures/jcs-numbers.txt
const buf = new ArrayBuffer(8);
const f64 = new Float64Array(buf);
const u64 = new BigUint64Array(buf);
const bitsOf = (v) => ((f64[0] = v), u64[0]);
const ofBits = (b) => ((u64[0] = b), f64[0]);
const nums = new Map();
const add = (v) => Number.isFinite(v) && nums.set(bitsOf(v), v);
const neighbours = (v, span) => {
  const b0 = bitsOf(v);
  for (let d = -BigInt(span); d <= BigInt(span); d++) if (b0 + d >= 0n) add(ofBits(b0 + d));
};

// The review's fuzz corpus (ev/review-w4-j8/jcs-fuzz.mjs), reproduced exactly.
[0, -0, 1, -1, 0.1, 0.2, 0.3, 0.1 + 0.2, 0.7, 0.3048, 1 / 3, 2 / 3, 1 / 6, 1 / 7, 1 / 12, 5 / 12, 7 / 12, 11 / 12,
  Math.PI, Math.E, Math.SQRT2, Math.SQRT1_2, 1e-7, 1e-6, 9.999999999999999e-7, 1.0000000000000002,
  1e20, 1e21, 9.999999999999999e20, 1e-5, 1e-20, 1e25, 1e30, 12345678901234567890, 9007199254740991, 9007199254740992,
  Number.MAX_SAFE_INTEGER, Number.MIN_VALUE, 1e-308, 1e308, 5e-324, 2.2250738585072014e-308, 1.7976931348623157e308].forEach(add);
for (let deg = 0; deg <= 360; deg++) {
  const rad = (deg * Math.PI) / 180;
  [Math.cos(rad), Math.sin(rad), -Math.cos(rad), -Math.sin(rad)].forEach(add);
}
for (let i = 1; i <= 500; i++) [i / 12, i / 16, i / 100, i * 0.3048, 1 / i].forEach(add);
let seed = 123456789;
const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000;
for (let i = 0; i < 5000; i++) {
  const exp = Math.floor(rand() * 50) - 25;
  add((rand() * 2 - 1) * 10 * Math.pow(10, exp));
}
for (const base of [0.1, 0.5, 1.0, 10.0, 1e-6, 1e-7, 1e20, 1e21, Math.cos(Math.PI / 6)]) neighbours(base, 20);

// Dyadic values (2^-24 and 2^-44 were the review's counterexamples) and their neighbours, across the whole range.
for (let k = -1074; k <= 1023; k++) {
  add(2 ** k);
  add(-(2 ** k));
  if (k % 7 === 0) neighbours(2 ** k, 2);
}
// Subnormals, the normal boundary, integers past 2^53, the 1e21 and 1e-7 layout boundaries.
for (let i = 1; i <= 64; i++) add(i * Number.MIN_VALUE);
neighbours(2.2250738585072014e-308, 4);
neighbours(Number.MAX_VALUE, 4);
for (let k = 53; k <= 80; k++) {
  add(2 ** k + 2 ** (k - 52));
  add(2 ** k - 2 ** (k - 53));
}
for (let p = -10; p <= 25; p++) neighbours(Number(`1e${p}`), 3);
for (const v of [123456789012345680000, 999999999999999900000, 1e21 - 65536, 0.000001, 0.0000009999999999999999, 4.35, 0.3048 * 12, -0.1])
  add(v);

const lines = [...nums.entries()]
  .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  .map(([b, v]) => `${b.toString(16).padStart(16, "0")} ${JSON.stringify(v)}`);
process.stdout.write(lines.join("\n") + "\n");
