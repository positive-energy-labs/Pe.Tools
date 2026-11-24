(() => {
  let instance = 0;

  function mount(element, {inspect, operate}) {
    const id = 'pe-press-' + (++instance);
    element.innerHTML = `
      <svg class="ticket-press" viewBox="0 0 820 492" role="group" aria-labelledby="${id}-label">
        <title id="${id}-label">Cutaway of the Work ticket press</title>
        <style>
          .ticket-press{display:block;width:100%;height:auto;overflow:visible}
          .ticket-press .edge{stroke:#142b2e;stroke-width:1.45;stroke-linejoin:round}
          .ticket-press .seam{fill:none;stroke:#162f32;stroke-width:1}
          .ticket-press .gleam{fill:none;stroke:#e0e8d6;stroke-width:1;opacity:.65}
          .ticket-press .leader{fill:none;stroke:#425759;stroke-width:1;stroke-dasharray:3 4}
          .ticket-press .stamp{font:700 12px "Cascadia Mono",Consolas,monospace;letter-spacing:.1em}
          .ticket-press .ticket-title{font:700 12px "Cascadia Mono",Consolas,monospace;letter-spacing:.12em}
          .ticket-press .ticket-number{font:700 35px "Cascadia Mono",Consolas,monospace;letter-spacing:-.07em}
          .ticket-press .ticket-state{font:700 10px "Cascadia Mono",Consolas,monospace;letter-spacing:.04em}
          .ticket-press .plate{font:700 9px "Cascadia Mono",Consolas,monospace;letter-spacing:.11em}
          .ticket-press .number{font:700 11px "Cascadia Mono",Consolas,monospace;fill:#f6f1dd;text-anchor:middle;dominant-baseline:central}
          .ticket-press .legend{font:700 11px "Cascadia Mono",Consolas,monospace;letter-spacing:.07em;fill:#294348;paint-order:stroke;stroke:#e7eadb;stroke-width:3px;stroke-linejoin:round}
          .ticket-press [data-part]{cursor:pointer}
          .ticket-press [data-part]:focus{outline:none}
          .ticket-press [data-part]:hover .part-mark,.ticket-press [data-part]:focus-visible .part-mark{fill:#b64427;stroke:#fcf2df;stroke-width:2}
          .ticket-press .part-mark{fill:#24464a;stroke:#f0ead3;stroke-width:1}
          .ticket-press .is-selected .part-mark{fill:#b64427;stroke:#fcf2df;stroke-width:2}
          .ticket-press .operate{cursor:pointer;display:none;color:#f7eed8}
          .ticket-press .operate.is-available{display:inline}
          .ticket-press .operate rect{fill:#274649;stroke:#172d2e;stroke-width:1.3}
          .ticket-press .operate text{fill:currentColor}
          .ticket-press .operate:hover rect,.ticket-press .operate:focus-visible rect{fill:#9a422c;stroke:#f7eed8;stroke-width:2}
          .ticket-press .operate:focus{outline:none}
          .ticket-press .motion{transform-box:view-box}
          .ticket-press [data-node="handle"],.ticket-press [data-node="gear"]{transform-origin:365px 181px}
          .ticket-press .word{fill:#294348}
          .ticket-press .spent{fill:#963a24;stroke:#963a24}
          .ticket-press .spent text{stroke:none}
          .ticket-press [data-node="work-spent"]{transform-origin:160px 305px}
          .ticket-press .punch-tick{fill:none;stroke:#626759;stroke-width:.8;opacity:.7}
        </style>
        <defs>
          <pattern id="${id}-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M24 0H0v24" fill="none" stroke="#66766d" stroke-opacity=".21" stroke-width=".8"/></pattern>
          <pattern id="${id}-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(40)"><path d="M1 0v7" stroke="#e0ebd8" stroke-opacity=".65" stroke-width="1.3"/></pattern>
          <pattern id="${id}-rack" width="8" height="8" patternUnits="userSpaceOnUse"><path d="M1 0h6v4H1z" fill="#9ca99b" stroke="#263f40" stroke-width=".7"/></pattern>
          <pattern id="${id}-grip" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)"><path d="M0 0v5" stroke="#c48254" stroke-width=".8"/></pattern>
          <radialGradient id="${id}-shade"><stop stop-color="#294248" stop-opacity=".33"/><stop offset="1" stop-color="#294248" stop-opacity="0"/></radialGradient>
          <linearGradient id="${id}-steel"><stop stop-color="#637d78"/><stop offset=".23" stop-color="#afc0aa"/><stop offset=".45" stop-color="#d4dbc5"/><stop offset=".66" stop-color="#82978b"/><stop offset="1" stop-color="#3b5e5c"/></linearGradient>
          <linearGradient id="${id}-brass"><stop stop-color="#766542"/><stop offset=".28" stop-color="#cab47b"/><stop offset=".62" stop-color="#e2cc8f"/><stop offset="1" stop-color="#856942"/></linearGradient>
          <g id="${id}-bolt"><circle r="5" fill="#163c40" opacity=".65"/><path d="M-3-2 0-4l3 2v4L0 4l-3-2z" fill="#bdc8aa" stroke="#223e3f" stroke-width=".8"/><path d="m-1-2 2 4" stroke="#41595b"/></g>
          <g id="${id}-rivet"><circle r="3.5" fill="#254a4b"/><circle r="2" cx="-.6" cy="-.65" fill="#abbfac"/></g>
        </defs>

        <path d="M0 0H820V492H0Z" fill="url(#${id}-grid)" opacity=".75"/>
        <path d="M16 52V28h24m740 0h24v24M16 443v24h24m740 0h24v-24" fill="none" stroke="#657b70" stroke-width=".9"/>
        <path d="M77 64h123m425 0h124M96 447h628" class="leader"/>
        <ellipse cx="411" cy="423" rx="357" ry="47" fill="url(#${id}-shade)"/>

        <!-- Bed and tower are a continuous C-shaped casting, with the inner face cut away. -->
        <g class="edge">
          <path d="M210 369l291-51 128 37-297 67z" fill="#77928a"/>
          <path d="M210 369v22l122 57v-26z" fill="#456d6b"/>
          <path d="M332 422l297-67v23l-297 70z" fill="#264b50"/>
          <path d="M215 383l117 55 294-69" fill="none" stroke="#678681"/>
          <path d="M224 382l19 9 2 13-25-12zm377-17 20-5-1 14-18 4z" fill="#9dad94"/>
          <path d="M263 369l208-40 92 23-211 54z" fill="#a3b1a1"/>
          <path d="M263 369v8l89 37v-8z" fill="#527573"/>
          <path d="M352 406l211-54v8l-211 54z" fill="#42605e"/>
          <path d="M306 367l163-33m-144 42 164-35m-144 44 165-37m-143 46 164-39" fill="none" stroke="#587674" stroke-width="2"/>
          <path d="M307 368l162-33m-143 42 162-35m-142 44 163-37m-141 46 162-39" fill="none" stroke="#d2d8be" stroke-width=".8"/>
          <path d="M469 344V128l-96 24-80-28 65-43 156-43 102 40v235l-65 45z" fill="#264a50"/>
          <path d="M358 81l156-43 102 40-149 47-94 27-80-28z" fill="#99b4a7"/>
          <path d="M616 78v235l-65 45V129z" fill="#284c50"/>
          <path d="M467 125l149-47-65 51-82 27z" fill="#638b86"/>
          <path d="M293 124l80 28 94-27 84 4v229l-82-14V175l-97 26-79-29z" fill="#517d7b"/>
          <path d="M311 141l61 24 94-25 64 4v191l-45-8V155l-113 29-61-22z" fill="#233e42"/>
          <path d="M293 124l80 28 94-27 84 4v229l-22-4V144l-63-4-94 25-61-24v21l61 22 113-29v172l-16 17V175l-97 26-79-29z" fill="url(#${id}-hatch)" stroke="none"/>
          <path d="M302 127l71 24 94-27 82 5v219m18-223v215m12-223v215m12-229v221m13-232v222" class="gleam"/>
          <path d="M364 84l148-40 97 37m-228 7 131-36 83 33M340 109l70 29m-41-43 73 33" class="seam"/>
          <path d="M499 237l19-5v72l-19 7z" fill="#456964"/>
          <path d="m500 244 17-5m-17 12 17-5m-17 12 17-5m-17 12 17-5m-17 12 17-5m-17 12 17-5m-17 12 17-5m-17 12 17-5" fill="none" stroke="#9bb0a0" stroke-width="1.1"/>
        </g>
        <g><use href="#${id}-bolt" x="316" y="131"/><use href="#${id}-bolt" x="439" y="145"/><use href="#${id}-bolt" x="536" y="150"/><use href="#${id}-bolt" x="537" y="336"/><use href="#${id}-bolt" x="222" y="375"/><use href="#${id}-bolt" x="348" y="419"/><use href="#${id}-bolt" x="610" y="358"/></g>

        <!-- Anvil and impression counter. -->
        <path d="M323 342l84-23 78 24-85 25z" fill="#b2b6a0" class="edge"/>
        <path d="M323 342v11l77 28v-13z" fill="#688581" class="edge"/>
        <path d="M400 368l85-25v11l-85 27z" fill="#385a5b" class="edge"/>
        <path d="M354 339l51-14 52 17-53 15z" fill="#8f9f8e" stroke="#425d5d"/>
        <g data-node="impression" aria-hidden="true">
          <path d="m352 341 56-16 44 14-57 17z" fill="#b86139" stroke="#684e3b" stroke-width="1.2"/>
          <path d="m363 342 44-13 33 10-44 13z" fill="#d39a6b" stroke="#7e4d31" stroke-width=".9"/>
          <path d="m380 338 22-6m-8 9 23-7m-7 10 19-6" fill="none" stroke="#804623" stroke-width="1.4"/>
        </g>

        <!-- Vertical rack, ram, and guide. -->
        <g data-part="ram" role="button" tabindex="0" aria-label="Inspect ram and native dispatch">
          <path d="M356 218l43-15 48 18-43 16z" fill="#98afa0" class="edge"/>
          <path d="M356 218v24l48 19v-24z" fill="#547c76" class="edge"/>
          <path d="M404 237l43-16v25l-43 15z" fill="#315951" class="edge"/>
          <path d="M376 218l23-7 27 10-23 8z" fill="#213e41" class="edge"/>
          <g class="motion" data-node="ram">
            <path d="M391 146h23v126l-11 13-12-7z" fill="url(#${id}-steel)" class="edge"/>
            <path d="M386 148h12v91h-12z" fill="url(#${id}-rack)"/>
            <path d="M411 152v120l-8 9" class="seam"/>
            <path d="M379 269l23-8 27 11-25 9z" fill="#acbaab" class="edge"/>
            <path d="M379 269v12l25 10v-10z" fill="#6c8980" class="edge"/>
            <path d="M404 281l25-9v12l-25 7z" fill="#375958" class="edge"/>
          </g>
          <path d="M358 234l45 18 41-16" fill="none" stroke="#c4d1be" stroke-width="1.2"/>
          <path d="M447 262h24l14 15h41" class="leader"/>
          <circle class="part-mark" cx="503" cy="277" r="11"/><text class="number" x="503" y="277">4</text>
          <text class="legend" x="518" y="281">RAM</text>
        </g>

        <!-- Gear teeth and spoked handle rotate on the same axle. -->
        <g data-part="drive" role="button" tabindex="0" aria-label="Inspect executor drive">
          <path d="M340 172l28-12 32 12v28l-30 11-30-11z" fill="#274b4e" class="edge"/>
          <g data-node="gear" class="motion">
            ${Array.from({length: 12}, (_, i) => '<path d="M361 152h8l2 9h-12z" fill="#9bae9c" stroke="#263f41" transform="rotate(' + (i * 30) + ' 365 181)"/>').join('')}
            <circle cx="365" cy="181" r="23" fill="url(#${id}-steel)" class="edge"/>
            <circle cx="365" cy="181" r="17" fill="none" stroke="#253e41" stroke-width="1.2"/>
            <path d="M356 169l10-3 3 13-10 4zm13 16 9-7 2 10-7 6zm-15 1 8 1v10l-9-5z" fill="#476969" class="seam"/>
          </g>
          <g data-node="handle" class="motion">
            <path d="M363 178l-92-71-11 10 101 70z" fill="url(#${id}-steel)" class="edge"/>
            <path d="M267 111l91 68" class="gleam"/>
            <path d="M266 118l-43-31 10-14 45 31v8z" fill="#9b5034" class="edge"/>
            <path d="M266 118l-43-31 10-14 45 31v8z" fill="url(#${id}-grip)"/>
            <path d="M223 87c-8-6 3-21 10-14 5 5-4 18-10 14z" fill="#ba7751" class="edge"/>
            <path d="M272 103l5 4-6 9-5-4z" fill="url(#${id}-brass)" class="edge"/>
          </g>
          <circle cx="365" cy="181" r="8" fill="#294f52" class="edge"/>
          <use href="#${id}-bolt" x="365" y="181"/>
          <path d="M215 94h-38l-25 27H95" class="leader"/>
          <circle class="part-mark" cx="85" cy="121" r="11"/><text class="number" x="85" y="121">3</text>
          <text class="legend" x="103" y="125">EXECUTOR DRIVE</text>
          <path d="M74 137h150v25H74z" fill="#e7e9db" stroke="#657972"/>
          <text data-node="drive-state" class="stamp word" x="83" y="154"></text>
        </g>

        <!-- Angled paper carriers retain the input and the durable receipt separately. -->
        <g data-part="work" role="button" tabindex="0" aria-label="Inspect current Work ticket">
          <path d="M111 303l119-27 58 22-116 30z" fill="#66857d" class="edge"/>
          <path d="M171 326l117-28v13l-117 32-60-26v-14z" fill="#3d6462" class="edge"/>
          <path d="M272 291l36 6 42-18" class="leader"/>
          <g class="motion" data-node="work-feed">
          <g transform="rotate(-12 187 283)">
            <path data-node="work-paper" fill="#f1eacf" stroke="#526259" stroke-width="1.35"/>
            <path d="M117 222h125l5 8v85H117z" fill="none" stroke="#b2a787" stroke-width=".8"/>
            <path d="M246 253h4m-4 21h4" class="punch-tick"/>
            <path d="M246 217v12h12" fill="#cbc192" stroke="#9e9475" stroke-width=".9"/>
            <path d="M123 247h119m-119 47h119" stroke="#827e6a" stroke-width=".75" stroke-dasharray="2 2"/>
            <text x="124" y="241" class="ticket-title word">WORK TICKET</text>
            <text x="122" y="285" class="ticket-number word" data-node="work-id"></text>
            <text x="195" y="281" class="ticket-state word" data-node="work-value"></text>
            <text x="124" y="307" class="ticket-state word" data-node="work-stamp">STAGED</text>
            <g data-node="work-spent" class="spent motion">
              <path d="M121 297h82v17h-82z" fill="#eddcc0" stroke-width="1.65"/>
              <path d="M124 300h76v11h-76z" fill="none" stroke-width=".45"/>
              <text x="129" y="309" class="ticket-state">RETIRED</text>
            </g>
          </g>
          </g>
          <g class="motion" data-node="work-clip">
            <path d="M217 305l17-10 20 8v10l-19 7-18-7z" fill="url(#${id}-brass)" class="edge"/>
            <use href="#${id}-rivet" x="233" y="310"/>
          </g>
          <path d="M120 328h-18l-20-17H57" class="leader"/>
          <circle class="part-mark" cx="46" cy="311" r="11"/><text class="number" x="46" y="311">1</text>
        </g>
        <g data-part="journal" role="button" tabindex="0" aria-label="Inspect durable journal ticket">
          <path d="M553 200l150-34 50 21-146 39z" fill="#6e897c" class="edge"/>
          <path d="M553 200v9l54 28v-11z" fill="#395f60" class="edge"/>
          <path d="M607 226l146-39v11l-146 39z" fill="#26494f" class="edge"/>
          <g data-node="journal-holder" transform="rotate(-10 656 173)">
            <path d="M582 105h144l13 12v109H582z" fill="#9cb0a2" class="edge"/>
            <path d="M590 113h131l10 11v89H590z" fill="#c9d2bd" stroke="#4d6b64"/>
            <path d="M597 145h124v47H597z" fill="none" stroke="#6e8b80" stroke-width="1" stroke-dasharray="3 3"/>
            <text x="597" y="132" class="ticket-title word">JOURNAL ROW</text>
            <text x="610" y="173" class="stamp word">EMPTY HOLDER</text>
          </g>
          <g data-node="journal-feed" class="motion">
          <g transform="rotate(-10 656 173)">
            <path data-node="journal-paper" fill="#f1eacf" stroke="#526259" stroke-width="1.4"/>
            <path d="M589 112h133l6 9v96H589z" fill="none" stroke="#b3a788" stroke-width=".9"/>
            <path d="M727 152h4m-4 21h4" class="punch-tick"/>
            <path d="M726 105v12h13" fill="#cbc192" stroke="#9e9475" stroke-width=".9"/>
            <path d="M594 139h128m-128 54h128" stroke="#7d7965" stroke-width=".75" stroke-dasharray="2 2"/>
            <text x="597" y="132" class="ticket-title word">JOURNAL ROW</text>
            <text x="597" y="180" class="ticket-number word" data-node="journal-id"></text>
            <text x="665" y="162" class="ticket-state word">CONSUMED</text>
            <text x="665" y="179" class="ticket-state word" data-node="journal-value"></text>
            <text x="597" y="208" class="ticket-state word" data-node="journal-phase"></text>
          </g>
          </g>
          <g class="motion" data-node="journal-clip">
            <path d="M642 214l17-10 23 5v11l-21 9-19-5z" fill="url(#${id}-brass)" class="edge"/>
            <use href="#${id}-rivet" x="661" y="219"/>
          </g>
          <path d="M733 129h31" class="leader"/>
          <circle class="part-mark" cx="775" cy="129" r="11"/><text class="number" x="775" y="129">2</text>
        </g>
        <g data-part="sdk" role="button" tabindex="0" aria-label="Inspect the SDK answer">
          <path d="M625 287h150v38H625z" fill="#d5dcc8" class="edge"/>
          <path d="M630 292h139v28H630z" fill="none" stroke="#8a9c88"/>
          <circle class="part-mark" cx="644" cy="306" r="10"/><text class="number" x="644" y="306">5</text>
          <text class="plate word" x="660" y="301">SDK ANSWER</text>
          <text data-node="sdk-state" class="ticket-state word" x="660" y="315"></text>
          <path d="M625 304h-20v-74l13-4" class="leader"/>
        </g>
        <g data-part="retirement" role="button" tabindex="0" aria-label="Inspect retirement by edit version">
          <path d="M615 354h167v44H615z" fill="#d5dcc8" class="edge"/>
          <path d="M621 359h156v34H621z" fill="none" stroke="#8a9c88"/>
          <circle class="part-mark" cx="635" cy="376" r="10"/><text class="number" x="635" y="376">6</text>
          <text class="plate word" x="650" y="370">RETIREMENT</text>
          <text data-node="retirement-state" class="ticket-state word" x="650" y="385"></text>
          <path d="M615 379h-36l-19-14" class="leader"/>
        </g>
        <g class="operate" data-operation="dispatch" role="button" tabindex="-1" aria-label="Pull handle" transform="translate(74 62)">
          <path d="M135 16h22l15 22" class="leader" pointer-events="none"/>
          <rect width="135" height="30" rx="1"/>
          <text x="12" y="20" class="stamp">Pull handle</text>
        </g>
        <g class="operate" data-operation="restage" role="button" tabindex="-1" aria-label="Restage ticket" transform="translate(63 355)">
          <path d="M143 15h21l16-30" class="leader" pointer-events="none"/>
          <rect width="143" height="30" rx="1"/>
          <text x="12" y="20" class="stamp">Restage ticket</text>
        </g>
        <g pointer-events="none" aria-hidden="true">
          <path d="M449 401l116-27v25l-116 27z" fill="#274647" stroke="#a0ab8d"/>
          <path d="M454 405l106-24v14l-106 24z" fill="none" stroke="#819f8e" stroke-width=".7"/>
          <text data-node="dispatch-count" class="plate" x="460" y="413" transform="rotate(-13 460 413)" fill="#e2e5cc"></text>
        </g>
      </svg>`;

    const svg = element.querySelector('svg');
    const nodes = Object.fromEntries([...svg.querySelectorAll('[data-node]')].map((node) => [node.dataset.node, node]));
    const parts = new Map();
    for (const part of svg.querySelectorAll('[data-part]')) {
      const key = part.dataset.part;
      parts.set(key, part);
      part.addEventListener('click', () => inspect(key));
      part.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          inspect(key);
        }
      });
    }

    const controls = new Map();
    for (const button of svg.querySelectorAll('[data-operation]')) {
      const action = button.dataset.operation;
      controls.set(action, button);
      const trigger = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (button.classList.contains('is-available')) operate?.(action);
      };
      button.addEventListener('click', trigger);
      button.addEventListener('keydown', (event) => {
        if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) trigger(event);
      });
    }

    function select(partId) {
      for (const [key, part] of parts) {
        part.classList.toggle('is-selected', key === partId);
        part.setAttribute('aria-pressed', String(key === partId));
      }
    }

    function offer(action, available) {
      const control = controls.get(action);
      control.classList.toggle('is-available', Boolean(operate && available));
      control.setAttribute('tabindex', operate && available ? '0' : '-1');
    }

    let motion = [];
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const write = (node, value) => {nodes[node].textContent = value;};
    const show = (node, visible) => {nodes[node].style.visibility = visible ? 'visible' : 'hidden';};
    const edge = (left, right, top, folded, bottom, notch) =>
      'M' + left + ' ' + top + 'H' + (right - folded) + 'l' + folded + ' ' + folded +
      'V' + (notch - 5) + 'h-3a5 5 0 0 0 0 10h3V' + bottom + 'H' + left + 'z';
    const punch = (node, left, right, top, folded, bottom, first, version) => {
      nodes[node].setAttribute('d', edge(left, right, top, folded, bottom, first + (version === 2 ? 21 : 0)));
    };

    function render(step, previousStep, {canRestage = false} = {}) {
      const raw = step?.raw;
      offer('dispatch', Boolean(raw && step.action === 'Admit'));
      offer('restage', Boolean(raw && canRestage));
      if (!raw) return;
      for (const animation of motion) animation.cancel();
      motion = [];

      const hasRow = raw.rowPhase !== 'none';
      const hasAnswer = raw.native === 'succeeded';
      const retirementDone = raw.rowPhase === 'retired';
      const recordedTarget = 'v' + raw.retirementVersion;
      const nativeDispatches = raw.revitWrites;

      write('work-id', 'v' + raw.workVersion);
      write('work-value', 'VALUE ' + raw.workValue);
      punch('work-paper', 111, 258, 217, 12, 322, 253, raw.workVersion);
      show('work-stamp', !raw.workRetired);
      show('work-spent', raw.workRetired);
      show('journal-feed', hasRow);
      if (hasRow) {
        punch('journal-paper', 582, 739, 105, 13, 226, 152, raw.consumedVersion);
        write('journal-id', 'v' + raw.consumedVersion);
        write('journal-value', 'VALUE ' + raw.consumedValue);
        write('journal-phase', raw.rowPhase.toUpperCase());
      }
      write('drive-state', raw.executor.toUpperCase() + ' · ' + raw.executorEntries + (raw.executorEntries === 1 ? ' ENTRY' : ' ENTRIES'));
      write('sdk-state', hasAnswer ? 'SUCCEEDED' : raw.native === 'running' ? 'AWAITED' : 'NO DISPATCH');
      write('retirement-state', retirementDone ? 'RECORDED ' + recordedTarget : raw.retirementStarted ? 'CHECKED ' + recordedTarget : raw.retirementQueued ? 'QUEUED ' + recordedTarget : 'NO TARGET');
      write('dispatch-count', nativeDispatches + (nativeDispatches === 1 ? ' DISPATCH' : ' DISPATCHES'));
      show('impression', nativeDispatches > 0);

      if (reduceMotion.matches || !previousStep?.raw) return;
      const transition = previousStep.action + ' → ' + step.action;
      if (transition === 'Admit → Dispatch' && previousStep.raw.revitWrites === 0 && nativeDispatches === 1) {
        const timing = {duration: 780, easing: 'cubic-bezier(.30,.10,.20,1)'};
        const frame = (transform, offset) => ({transform, offset});
        const pulse = (node, home, stroke) => nodes[node].animate([frame(home, 0), frame(stroke, .48), frame(stroke, .58), frame(home, 1)], timing);
        motion = [
          pulse('handle', 'rotate(0deg)', 'rotate(72deg)'),
          pulse('gear', 'rotate(0deg)', 'rotate(72deg)'),
          pulse('ram', 'translateY(0px)', 'translateY(46px)'),
          nodes.impression.animate([{opacity: 0}, {opacity: 0, offset: .45}, {opacity: 1, offset: .54}, {opacity: 1}], timing)
        ];
      }
      if (transition === 'Init → Admit' && hasRow) {
        feed('journal', 54, -24);
      }
      if (transition === 'Dispatch → Edit' && raw.workVersion > previousStep.raw.workVersion) {
        feed('work', -76, 28);
      }
      if (transition === 'SdkAnswer → Recover' && raw.workRetired && !previousStep.raw.workRetired) {
        motion.push(nodes['work-spent'].animate(
          [{opacity: 0, transform: 'scale(1.65) rotate(-6deg)'}, {opacity: 1, transform: 'scale(.94)'}, {opacity: 1, transform: 'scale(1)'}],
          {duration: 340, easing: 'cubic-bezier(.30,.10,.20,1)'}
        ));
      }
    }

    function feed(key, x, y) {
      const timing = {duration: 580, easing: 'cubic-bezier(.25,.15,.28,1)'};
      motion.push(
        nodes[key + '-feed'].animate(
          [{transform: 'translate(' + x + 'px,' + y + 'px)', opacity: 0}, {transform: 'translate(0px,0px)', opacity: 1, offset: .88}, {transform: 'translate(0px,0px)', opacity: 1}],
          timing
        ),
        nodes[key + '-clip'].animate(
          [{transform: 'translateY(0px)'}, {transform: 'translateY(-11px)', offset: .23}, {transform: 'translateY(-11px)', offset: .70}, {transform: 'translateY(0px)'}],
          timing
        )
      );
    }
    return {render, select};
  }

  window.ticketPress = {mount};
})();
