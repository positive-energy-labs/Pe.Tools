(async () => {
await pe.uiReady;
const { h, createRoot, useState, Fragment, HintHost } = pe.ui;
const sources = JSON.parse(document.getElementById('page-source').textContent);
const base = structuredClone(initialCircuitState);
const params = new URLSearchParams(location.hash.slice(1));
for (const key of ['tab', 'theme']) if (params.has(key)) base[key] = params.get(key);
let redraw = () => {};
let local = base;
const said = async outcome => {
  const result = await outcome;
  if (!result.ok) throw new Error((result.refused || []).map(refusal => refusal.reason).join(' ') || result.error);
  return true;
};
const view = () => {
  const target = cells.get('target');
  const kept = target.staged?.find(({ tier }) => tier === 'user')?.value ?? target.value;
  return {
    ...local,
    target: String(kept),
    overrides: Object.fromEntries((local.reading?.rows || []).map(row => [row.id, cells.get('overrides', row.uniqueId)?.value || {}])),
  };
};
const cells = await pe.cells(() => redraw(view()));
const fire = event => {
  const row = local.reading?.rows.find(row => row.id === event.id);
  if (event.type === 'clear-overrides') {
    local = { ...local, proposal: null };
    return said(cells.set('overrides', null, row.uniqueId));
  }
  const next = circuitReduce(local, event);
  if (next === local) return false;
  local = next;
  redraw(view());
  return true;
};
const Page = createInstruments({
  ui: pe.ui, sources,
  field: (name, label, row, part) => cells.field(name, row?.uniqueId, { label, part }),
  type: (field, text) => {
    local = { ...local, proposal: null };
    field.type(text);
    redraw(view());
  },
  getState: view,
  useState: () => {
    const [state, setState] = useState(view());
    redraw = setState;
    return { state, fire };
  },
  target: () => pe.target(), documentAct: () => pe.documentAct(), sameDocumentAct: pe.sameDocumentAct,
  read: (key, input, act) => pe.read(key, input, act), do: (key, input, act) => pe.do(key, input, act),
  initialize: async () => {
    redraw(view());
  },
  onState: state => {
    document.documentElement.style.colorScheme = state.theme === 'system' ? '' : state.theme;
    history.replaceState(null, '', location.pathname + location.search + '#' + new URLSearchParams({ tab: state.tab, theme: state.theme }));
    window.pageState = { state };
  },
  onCapture: captured => { window.pageCapture = captured; },
});
createRoot(document.getElementById('app')).render(h(Fragment, null, h(Page), h(HintHost)));
window.__walk = () => {
  const r = calculate({ size: '10', length: 200, amps: 10, voltage: 120, phase: '1' });
  if (Math.abs(r.drop - 4.971098265895954) > 1e-8) throw new Error('Reference calculation changed');
  if (!document.querySelector('table')) throw new Error('Circuit table not mounted');
  return ['reference vector', 'circuit table', 'schema v1'];
};
})().catch(error => { document.getElementById('app').textContent = error.message; console.error(error); });
