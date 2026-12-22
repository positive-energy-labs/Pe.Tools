export async function pickFansWriteScope(
  fan: string,
  press: (scope: string, pattern: string) => Promise<unknown>,
  wait: (scope: string, pattern: string) => Promise<unknown>,
  unitId: string | null,
) {
  const scope = '[data-choice-cell="Write scope"]';
  const mark = fan.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!unitId || !/^[1-9]\d*$/.test(unitId)) throw Error(`WRITE_SCOPE_UNIT_ID_MISSING: ${fan}`);
  const label = `(${mark}|unit ${unitId})`;
  await press(scope, `^(None|${label} · )`);
  await press('[role="listbox"][aria-label="options"]', `^${label} · \\d+ staged`);
  await wait(scope, `^${label} · `);
}
