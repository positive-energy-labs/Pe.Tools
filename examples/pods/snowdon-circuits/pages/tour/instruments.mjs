import { SCHEMA_VERSION, adaptCircuits, circuitCalculation, wireProposal } from './circuits.mjs';
import { sizes } from './calc.mjs';
import { worksheetCss } from './styles.mjs';

export function createInstruments(api) {
const { createElement: h, useEffect, useState, Fragment, ArtifactFrame, Switcher, Input, Code, Button } = api.ui;
const sources = api.sources || {};
const fmt = value => value == null ? 'Unavailable' : Number(value).toFixed(2);
const when = at => at ? new Date(at).toLocaleString() : 'No reading yet';
const tabs = ['inputs', 'trace', 'source'].map(value => ({ value, label: { inputs: 'Inputs', trace: 'Calc trace', source: 'Source' }[value], hint: 'Show ' + value }));
const table = ({ rows, columns, rowKey, activeKey, label, maxHeight, empty }) => rows.length
  ? h('div', { className: 'table', style: { maxHeight } }, h('table', { 'aria-label': label }, h('thead', null, h('tr', null, columns.map(c => h('th', { key: c.key }, c.label)))), h('tbody', null, rows.map(row => h('tr', { key: rowKey(row), 'data-active': rowKey(row) === activeKey ? '' : undefined }, columns.map(c => h('td', { key: c.key }, c.cell(row))))))))
  : h('p', { className: 'muted' }, empty);

const saving = {};
function VoltageDrop() {
  const { state, fire: dispatch } = api.useState();
  const fire = event => dispatch({ ...event, v: SCHEMA_VERSION });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [bound, setBound] = useState(null);
  const [filter, setFilter] = useState('');
  const [panels, setPanels] = useState('');
  const [typed, setTyped] = useState(null);
  const [inspection, setInspection] = useState(null);
  const [picture, setPicture] = useState(null);
  const rows = state.reading?.rows || [];
  const visible = rows.filter(row => [row.panel, row.number, row.load, row.id].join(' ').toLowerCase().includes(filter.toLowerCase()));
  const counts = rows.reduce((counts, row) => { const status = circuitCalculation(row, state.overrides[row.id], state.target).status; counts[status]++; return counts; }, { above: 0, within: 0, unavailable: 0 });
  const selected = rows.find(row => row.id === state.selectedId);
  const overrides = state.overrides[state.selectedId] || {};
  const result = circuitCalculation(selected || { ...state.inputs }, selected ? overrides : {}, state.target);
  const input = result.input;
  const tell = change => Promise.resolve(change).catch(e => setError(e.message));
  const set = (key, value) => tell(fire({ type: 'set', key, value }));
  const act = async (label, run) => {
    setBusy(label); setError('');
    try { await run(); } catch (e) { setError(e.message); } finally { setBusy(''); }
  };
  const assertTarget = async () => {
    const target = await api.target(); setBound(target);
    const read = api.getState().reading?.act;
    if (!api.sameDocumentAct(read, await api.documentAct())) throw new Error('The document changed since this circuit reading. Read circuits again before acting.');
    return { target, expectedDocument: read };
  };
  const refresh = async () => {
    const panelNames = [...new Set(panels.split(',').map(name => name.trim()).filter(Boolean))];
    if (!panelNames.length) throw new Error('Enter at least one panel name before reading circuits.');
    const target = await api.target(); setBound(target);
    const expectedDocument = await api.documentAct();
    const catalog = await api.read('revit.catalog.electrical-circuits.roster', { filter: { panelNames } }, expectedDocument);
    const values = await api.do('script:@snowdon-circuits/src/Census.cs', { timeoutSeconds: 60 }, expectedDocument);
    if (!values || values.error) throw new Error(values?.error || 'Circuit census returned no data.');
    const current = await api.documentAct();
    if (!api.sameDocumentAct(current, expectedDocument)) throw new Error('The document changed during the reading. Read circuits again.');
    await fire({ type: 'reading', reading: { v: SCHEMA_VERSION, panelNames, source: 'revit.catalog.electrical-circuits.roster + script:@snowdon-circuits/src/Census.cs', at: Date.now(), document: target, act: expectedDocument, copyOnly: values.copyOnly, total: values.total, rows: adaptCircuits(catalog, values), issues: catalog.issues || [] } });
  };
  const assertCopy = async () => {
    const { target, expectedDocument } = await assertTarget();
    if (!/copy|sandbox/i.test(target.title || '') || api.getState().reading?.copyOnly !== true) throw new Error('Wire changes are refused outside a disposable copy. Open a model whose title includes copy or sandbox, open this Page on it, then read circuits.');
    return expectedDocument;
  };
  const show = async row => {
    const { expectedDocument } = await assertTarget();
    if (!row.elementIds.length) throw new Error('This circuit has no connected load or wire elements to show.');
    const lens = await api.do('revit.context.lens', { elementIds: row.elementIds }, expectedDocument);
    await api.do('revit.context.show-elements', { elementIds: row.elementIds, viewId: lens.viewId }, expectedDocument);
    return expectedDocument;
  };
  const select = row => {
    fire({ type: 'select', id: row.id });
    setPicture(null); setInspection(null); api.onCapture?.(null);
    if (row.elementIds.length) act('Highlighting circuit', async () => {
      await show(row);
    });
  };
  const prepare = () => act('Reading wire evidence', async () => {
    const expectedDocument = await assertCopy();
    if (!selected.wireParameter) throw new Error('The circuit has no Wire Size parameter. The override changes this calculation only.');
    const answer = await api.do('revit.apply.parameter-values', { dryRun: true, edits: [{ elementId: selected.id, parameterId: selected.wireParameter.parameterId, value: input.size }] }, expectedDocument);
    const evidence = answer.results?.[0]?.current;
    if (!evidence) throw new Error(answer.results?.[0]?.error || 'Revit did not return exact wire evidence.');
    await fire({ type: 'proposal', proposal: { ...wireProposal(selected, input.size, evidence), act: expectedDocument } });
  });
  const approve = () => act('Applying approved wire change', async () => {
    const proposal = api.getState().proposal;
    const expectedDocument = await assertCopy();
    if (!proposal || proposal.circuitId !== api.getState().selectedId) throw new Error('Prepare the selected circuit proposal again.');
    if (proposal.blocked || !proposal.input) throw new Error(proposal.blocked || 'This proposal has no executable change.');
    if (!api.sameDocumentAct(expectedDocument, proposal.act)) throw new Error('Prepare the wire proposal again for this opening.');
    const receipt = await api.do(proposal.key, proposal.input, proposal.act);
    if (receipt.applied !== 1) throw new Error(receipt.results?.[0]?.error || 'Revit did not apply the conductor change.');
    await refresh();
    await fire({ type: 'receipt', receipt: { at: Date.now(), ...receipt } });
  });
  const inspect = () => act('Inspecting selected circuit', async () => {
    const expectedDocument = await show(selected);
    const response = await api.do('script:@snowdon-circuits/src/InspectRun.cs', { timeoutSeconds: 60 }, expectedDocument);
    setInspection({ source: 'script:@snowdon-circuits/src/InspectRun.cs', at: Date.now(), rows: response });
    set('tab', 'trace');
  });
  const capture = () => act('Capturing selected circuit', async () => {
    const { expectedDocument } = await assertTarget();
    const lens = await api.do('revit.context.lens', { elementIds: selected.elementIds, paddingFeet: 8 }, expectedDocument);
    const response = await api.read('revit.context.view-image', { target: { id: lens.viewId }, pixelSize: 2000 }, expectedDocument);
    const url = response.captureUrl || response.imageUrl;
    if (!url) throw new Error('The circuit lens image was not kept by the host.');
    const image = { url, sha: (url.match(/([a-f0-9]{64})/i) || [])[1] || null, at: Date.now(), viewId: lens.viewId, viewName: lens.viewName, registration: response.registration || null };
    const current = await api.documentAct();
    const read = api.getState().reading.document;
    if (!api.sameDocumentAct(current, expectedDocument)) throw new Error('The document changed while capturing. Capture the circuit again.');
    const captured = { ...image, document: read, circuitId: selected.id, panel: selected.panel, number: selected.number };
    setPicture(captured); api.onCapture?.(captured);
  });
  useEffect(() => {
    Promise.resolve(api.initialize?.()).catch(e => setError(e.message));
    api.target().then(setBound).catch(e => setError(e.message));
  }, []);
  useEffect(() => {
    api.onState?.(state);
  }, [state]);
  const send = (key, value) => fire(selected ? { type: 'override', id: selected.id, key, value } : { type: 'input', key, value });
  const change = (key, value) => tell(send(key, value));
  const typing = (label, value, save) => ({ 'aria-label': label, value: typed?.label === label ? typed.text : value,
    onChange: event => setTyped({ label, from: typed?.label === label ? typed.from : value, text: event.target.value }),
    onKeyDown: event => event.key === 'Enter' && event.target.blur(),
    onBlur: async event => {
      const text = event.target.value, from = typed?.label === label ? typed.from : value;
      if (text === value && !saving[label]) return setTyped(null);
      if (from !== value && !saving[label]) { setTyped({ label, from: value, text }); event.target.focus(); return setError('This changed to ' + value + ' while you were typing. Press Enter again to save yours.'); }
      setTyped({ label, from: text, text });
      const mine = saving[label] = save(text);
      try { await mine; setTyped(now => now?.text === text ? null : now); } catch (e) { setTyped(now => now?.label === label ? { ...now, from } : now); setError(e.message); }
      if (saving[label] === mine) delete saving[label];
    } });
  const pick = (key, label, options) => h('label', { className: 'field', key }, h('span', { className: 'muted' }, label), h('select', { 'aria-label': label, value: input[key] ?? '', onChange: event => change(key, event.target.value) },
    h('option', { value: '', disabled: true }, 'Unavailable · choose override'), options.map(o => h('option', { key: o.value, value: o.value }, o.label))));
  const field = (key, label) => h('label', { className: 'field', key }, h('span', { className: 'muted' }, label), h(Input, { ...typing(label, input[key] ?? '', text => send(key, text)), placeholder: 'Unavailable · enter override', type: 'number', min: 0, step: 'any', className: 'mono' }));
  const num = (row, key) => h('span', { className: 'mono' }, fmt(row[key]));
  const circuitColumns = [
    { key: 'panel', label: 'Panel', cell: row => h(Button, { label: 'Select ' + row.panel + ' circuit ' + row.number, pressed: row.id === state.selectedId, onPress: () => select(row) }, row.panel) },
    { key: 'number', label: 'Circuit', cell: row => h('span', { className: 'mono', title: 'Circuit element ' + row.id }, row.number) },
    { key: 'load', label: 'Load', cell: row => row.load },
    ...[['amps', 'Load · A'], ['voltage', 'V'], ['poles', 'Poles'], ['length', 'Length · ft']].map(([key, label]) => ({ key, label, cell: row => num(row, key) })),
    { key: 'wireSize', label: 'Wire size', cell: row => row.wireSize || 'Unavailable' },
    { key: 'drop', label: 'Drop / target', cell: row => { const r = circuitCalculation(row, state.overrides[row.id], state.target); return h('span', { 'data-tone': r.status === 'above' ? 'alarm' : undefined, title: r.reason }, r.status === 'unavailable' ? 'Override required' : fmt(r.percent) + '% · ' + (r.status === 'above' ? '△ Above' : 'Within')); } },
  ];
  const comparison = result.status === 'unavailable' ? [] : sizes.map(row => ({ ...row, ...circuitCalculation({ ...input, size: row.size }, {}, state.target) }));
  const trace = result.status === 'unavailable' ? result.reason : 'Copper K method · 75 °C, PF = 1\nΔV = ' + result.multiplier.toFixed(6) + ' × 12.9 × ' + input.amps + ' × ' + input.length + ' / ' + result.area + '\n   = ' + result.drop.toFixed(6) + ' V\nDrop = ' + result.percent.toFixed(6) + '%\n\n' + (selected ? 'Circuit element ' + selected.id + ' · ' + selected.panel + ' / ' + selected.number + '\nOverrides: ' + JSON.stringify(overrides) : 'Manually entered example; no Revit measurement') + '\n\nPoles 1/2 use the single-phase two-wire model.\nThree poles assume balanced three phase.\nOne-way path length. No reactance, ampacity, derating or code check.';
  return h(Fragment, null, h('style', null, worksheetCss), h('main', { className: 'snowdon-circuits' },
    h('header', { className: 'mast' }, h('span', { className: 'eyebrow' }, 'PE / Electrical'), h('div', { className: 'actions' }, h('span', { className: 'muted' }, bound?.title || 'Choose a document'), h(Button, { label: 'Change theme', onPress: () => set('theme', state.theme === 'dark' ? 'light' : 'dark') }, state.theme === 'dark' ? 'Light' : 'Dark'))),
    h('div', { className: 'heading' }, h('div', null, h('h1', null, 'Voltage drop'), h('p', { className: 'muted' }, 'Read real electrical circuits. Compare conductors against an explicit design target.')), h('div', { className: 'actions' }, h('label', null, 'Panel names', h(Input, { 'aria-label': 'Panel names', placeholder: 'Panel names, separated by commas', value: panels, onChange: event => setPanels(event.target.value) })), h(Button, { label: 'Read circuits', kind: 'framed', refusal: busy || null, onPress: () => act('Reading circuits', refresh) }, 'Read circuits'))),
    error ? h('p', { role: 'alert', className: 'error' }, error) : null,
    busy ? h('p', { role: 'status', className: 'muted' }, busy) : null,
    h('section', { 'aria-label': 'Electrical circuits' }, h('div', { className: 'section-head' }, h('h2', null, 'Electrical circuits'), h('span', { className: 'muted' }, (state.reading?.document?.title || 'No document reading') + ' · ' + when(state.reading?.at))),
      h('div', { className: 'actions' }, h(Input, { 'aria-label': 'Filter circuits', placeholder: 'Panel, circuit, load or element id', value: filter, onChange: event => setFilter(event.target.value) }), h('span', { className: 'muted' }, visible.length + ' shown / ' + rows.length + ' read'), selected ? h(Button, { label: 'Inspect selected circuit', refusal: busy || null, onPress: inspect }, 'Inspect selected circuit') : null, selected?.elementIds.length ? h(Button, { label: 'Capture selected circuit', refusal: busy || null, onPress: capture }, 'Capture selected circuit') : null),
      rows.length ? h('p', { className: 'result-note mono', 'aria-live': 'polite' }, 'Reading at ' + state.target + '% target: ' + counts.above + ' above · ' + counts.within + ' within · ' + counts.unavailable + ' override required') : null,
      table({ rows: visible, columns: circuitColumns, rowKey: row => String(row.id), activeKey: String(state.selectedId), label: 'Electrical circuits', maxHeight: '380px', empty: rows.length ? 'No circuits match this filter. Clear the filter to see the reading.' : 'Choose a document, then read circuits. No example rows stand in for the model.' }),
      h('p', { className: 'result-note muted' }, 'Select a panel row to fill the calculator and highlight its connected loads and wires in Revit. Missing values require an override.')),
    picture ? h('figure', { className: 'capture' }, h('img', { src: picture.url, alt: picture.document.title + ' · panel ' + picture.panel + ' circuit ' + picture.number + ' connected loads and wires', style: { maxWidth: '100%' } }), h('figcaption', { className: 'muted' }, picture.document.title + ' · circuit element ' + picture.circuitId + ' · captured ' + when(picture.at) + ' · ', h('a', { href: picture.url, target: '_blank', rel: 'noreferrer' }, picture.viewName + ' / view ' + picture.viewId))) : null,
    h('div', { className: 'workspace' },
      h('section', { 'aria-label': 'Results' }, h('div', { className: 'section-head' }, h('h2', null, selected ? selected.panel + ' / ' + selected.number : 'Manual example'), selected ? h(Button, { label: 'Clear circuit overrides', onPress: () => tell(fire({ type: 'clear-overrides', id: selected.id })) }, 'Use measured values') : null),
        result.status === 'unavailable' ? h('p', { className: 'error' }, result.reason) : h('div', { className: 'summary', 'aria-live': 'polite' }, ...[['Voltage drop', result.drop, 'V'], ['Percent drop', result.percent, '%'], ['At the load', result.delivered, 'V']].map(([label, value, unit]) => h('div', { key: label }, h('div', { className: 'muted' }, label), h('div', { className: 'metric', 'data-testid': label }, fmt(value), h('span', { className: 'unit' }, unit))))),
        h('label', { className: 'target' }, 'Design target · %', h(Input, { ...typing('Design target percent', state.target, text => fire({ type: 'set', key: 'target', value: text })), type: 'number', min: 0.01, step: 'any' })),
        h('div', { className: 'section-head' }, h('h2', null, 'Conductor comparison')), table({ rows: comparison, columns: [
          { key: 'size', label: 'Copper · AWG', cell: row => h(Button, { label: 'Use ' + row.size + ' AWG', pressed: input.size === row.size, onPress: () => change('size', row.size) }, row.size) },
          { key: 'drop', label: 'Drop · V', cell: row => num(row, 'drop') }, { key: 'percent', label: 'Drop · %', cell: row => num(row, 'percent') },
          { key: 'status', label: 'Design target', cell: row => h('span', { 'data-tone': row.status === 'above' ? 'alarm' : undefined }, row.status === 'above' ? '△ Above' : 'Within') },
        ], rowKey: row => row.size, activeKey: input.size, label: 'Conductor comparison', maxHeight: '300px', empty: 'Complete the unavailable circuit facts to compare conductors.' })),
      h('section', { 'aria-label': 'Calculation artifact' }, h(ArtifactFrame, { label: 'Voltage drop worksheet', head: h('span', { className: 'muted' }, (selected ? 'Circuit element ' + selected.id : 'Manual calculation') + ' · Copper · 75 °C · resistance only') },
        h(Switcher, { label: 'Artifact views', options: tabs, value: state.tab, onChange: value => set('tab', value) }),
        h('div', { className: 'artifact-body' }, state.tab === 'inputs' ? h('div', { className: 'fields' },
          pick('size', 'Conductor size', sizes.map(row => ({ value: row.size, label: row.size + ' AWG · copper' }))), field('length', 'One-way length · ft'), field('amps', 'Apparent load · A'), field('voltage', 'Supply · V'),
          pick('phase', 'Phase assumption', [{ value: '1', label: '1φ · two wire' }, { value: '3', label: '3φ · balanced' }]), pick('material', 'Conductor material', [{ value: 'Copper', label: 'Copper · explicit confirmation' }]))
          : state.tab === 'trace' ? h(Code, { code: trace + (inspection ? '\n\nInspection at ' + when(inspection.at) + '\n' + JSON.stringify(inspection.rows, null, 2) : ''), lang: 'plaintext', title: 'Calculation trace' }) : h(Code, { code: Object.values(sources).join('\n\n'), lang: 'plaintext', title: 'Editable source' })),
        h('div', { className: 'notes muted' }, selected ? 'Measured material: ' + (selected.material || 'unavailable') + '. Measured wire: ' + (selected.wireSize || 'unavailable') + '. Overrides: ' + (Object.keys(overrides).join(', ') || 'none') + '.' : 'Manual example inputs. Select a real circuit above to replace them.', ' Calculation overrides do not change Revit.')),
        selected ? h('div', { className: 'proposal' }, h('h2', null, 'Wire change proposal'), h('p', { className: 'muted' }, 'Circuit ' + selected.id + ': ' + (selected.wireSize || 'unavailable') + ' → ' + (input.size || 'choose conductor') + ' AWG. Revit\'s calculated Wire Size may be read-only.'), h(Button, { label: 'Prepare wire proposal', kind: 'framed', refusal: busy || null, onPress: prepare }, 'Prepare proposal'), state.proposal ? h('div', null, h(Code, { code: JSON.stringify(state.proposal, null, 2), lang: 'json', title: 'Reviewed wire change' }), state.proposal.blocked ? h('p', { className: 'error' }, state.proposal.blocked) : h(Button, { label: 'Approve and apply wire change', kind: 'framed', refusal: busy || null, onPress: approve }, 'Approve and apply wire change')) : null, state.receipt ? h('p', { role: 'status' }, 'Applied ' + state.receipt.applied + ' change; circuit facts read again at ' + when(state.receipt.at) + '.') : null) : null)),
    h('footer', { className: 'foot muted' }, h('span', null, 'Design comparison only. Check ampacity, reactance, derating, load balance and complete circuit design.'), h('span', { className: 'mono' }, 'Event schema ' + SCHEMA_VERSION))));
}

return VoltageDrop;
}
