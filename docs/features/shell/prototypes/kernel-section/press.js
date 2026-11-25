(() => {
  // Project every mating face from the same assembly coordinates. The rounded
  // stock, lit creases and fitted collars follow Anatomy’s dial-indicator study.
  let serial = 0;
  const pitch = 1.62;
  const half = pitch / 2;
  const run = pitch * Math.sqrt(3) / 2;
  const xy = ([x, y, z]) => [420 + run * (x - y), 302 + half * (x + y) - pitch * z];
  const fmt = (n) => Number(n.toFixed(2));
  const pair = (point) => xy(point).map(fmt).join(',');
  const path = (points, closed = false) => 'M' + points.map(pair).join('L') + (closed ? 'Z' : '');
  const face = (points, fill, stroke = '#a5a7a0', width = .75) =>
    '<path d="' + path(points, true) + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + width + '" stroke-linejoin="round"/>';
  const line = (points, stroke = '#a8a8a1', width = .7) =>
    '<path d="' + path(points) + '" fill="none" stroke="' + stroke + '" stroke-width="' + width + '" stroke-linecap="round"/>';
  const AL = ['#fafaf7', '#e7e7e1', '#d0d0c9'];
  const CERAMIC = ['#fefefc', '#efefea', '#deded7'];
  const STEEL = ['#edede5', '#d5d6ce', '#c0c1b8'];
  const BRASS = ['#e9ddbd', '#d3c29d', '#b9a681'];
  const CUT = ['#eeeae0', '#dbd7ce', '#c5c0b7'];

  function rounded(x, y, w, d, r) {
    return [[x+w-r,y+r,-90], [x+w-r,y+d-r,0], [x+r,y+d-r,90], [x+r,y+r,180]]
      .flatMap(([a,b,start]) => Array.from({length: 5}, (_, i) => {
        const t = (start + i * 22.5) * Math.PI / 180;
        return [a + Math.cos(t) * r, b + Math.sin(t) * r];
      }));
  }

  function extrude(ring, bottom, top, tones, stroke) {
    const at = (p, z) => [...p, z];
    let out = '';
    for (const [i, a] of ring.entries()) {
      const b = ring[(i + 1) % ring.length];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      if (dy - dx > .0001) {
        out += face([at(a,bottom), at(b,bottom), at(b,top), at(a,top)], tones[dy > -dx ? 2 : 1], 'none');
      }
    }
    out += face(ring.map((p) => at(p, top)), tones[0], stroke);
    return out;
  }

  function stock(x, y, w, d, z, h, radius = 2, tones = AL) {
    const bevel = Math.min(h / 2, .7);
    const ring = rounded(x,y,w,d,radius);
    const upper = rounded(x+bevel,y+bevel,w-2*bevel,d-2*bevel,Math.max(.2,radius-bevel));
    return extrude(ring,z,z+h-bevel,tones,'#b2b3aa')
      + extrude(upper,z+h-bevel,z+h,tones,'#b9bab2');
  }

  const circle = (x,y,r,steps=38) => Array.from({length:steps}, (_, i) => {
    const t = i * Math.PI * 2 / steps;
    return [x+r*Math.cos(t),y+r*Math.sin(t)];
  });
  const upright = (x,y,r,z,h,tones=AL) => extrude(circle(x,y,r),z,z+h,tones,'#a8a99f');
  const engraved = (x,y,w,d,z,r=1.6) => '<path d="' + path(rounded(x,y,w,d,r).map((p) => [...p,z]),true)
    + '" fill="none" stroke="#c2c2b9" stroke-width=".74"/>';

  function bolt(x,y,z,r=2.4) {
    return upright(x,y,r,z-.15,.68,STEEL)
      + line([[x-r*.7,y+.5,z+.57],[x+r*.7,y-.5,z+.57]], '#999b92', .64);
  }

  function matrix(U, V, origin) {
    return 'matrix(' + [...U,...V,...xy(origin)].map(fmt).join(' ') + ')';
  }
  const front = (x,y,z) => matrix([run,half],[0,pitch],[x,y,z]);
  const top = (x,y,z) => matrix([run,half],[-run,half],[x,y,z]);
  const etch = (x,y,z,text,plane=top) => '<text class="engraving" transform="' + plane(x,y,z) + '">' + text + '</text>';
  const inFront = (x,y,z,content) => '<g transform="' + front(x,y,z) + '">' + content + '</g>';
  const overlay = ([x,y,z], content) => '<g transform="translate(' + pair([x,y,z]) + ')">' + content + '</g>';

  function mark(index, world) {
    return overlay(world, '<circle class="mark" r="9"/><text class="mark-n" y=".5">' + index + '</text>');
  }
  const part = (id,label,geometry) => '<g class="part" data-part="' + id + '" role="button" tabindex="0" aria-label="' + label + '">' + geometry + '</g>';

  function frameOutline(profile, y0, y1) {
    const near = profile.map(([x,z]) => [x,y1,z]);
    const away = profile.map(([x,z]) => [x,y0,z]);
    let sides = face(away,'#d6d6cf');
    for (const [i,[x,z]] of profile.entries()) {
      const j = (i + 1) % profile.length;
      const [nx,nz] = profile[j];
      if (nx - x > nz - z) sides += face([away[i],away[j],near[j],near[i]],Math.abs(nx-x) > Math.abs(nz-z) ? '#fafaf8' : '#d1d2ca', '#abada4', .72);
    }
    return sides + face(near,'#ebebe6','#abaea5',.9);
  }

  function feedPlate(x,y,width) {
    return stock(x-2,y-8,width+4,14,.7,3,2)
      + stock(x+1,y-4,width-2,5,3.7,2.4,1.2,STEEL)
      + stock(x,y-4,3,7,6,5,1.15)
      + stock(x+width-3,y-4,3,7,6,5,1.15)
      + bolt(x+2,y+4,3.5,1.35) + bolt(x+width-2,y+4,3.5,1.35);
  }

  function ticket(x,y,z,kind,width) {
    return '<g data-node="' + kind + '-feed">' + inFront(x,y,z,
      '<path data-node="' + kind + '-paper" fill="#fffef7" stroke="#b5ac95" stroke-width=".56"/>' +
      '<path d="M3 9H' + (width-5) + 'M3 25H' + (width-6) + '" stroke="#c9c1ac" stroke-width=".39"/>' +
      '<text class="ticket-label" x="3" y="7">' + (kind === 'work' ? 'WORK TICKET' : 'JOURNAL TICKET') + '</text>' +
      '<text class="ticket-id" data-node="' + kind + '-id" x="3" y="22"/>' +
      '<text class="ticket-value" data-node="' + kind + '-value" x="26" y="20"/>' +
      '<text class="ticket-label" data-node="' + (kind === 'work' ? 'work-stamp' : 'journal-phase') + '" x="3" y="32"/>' +
      (kind === 'work' ? '<g data-node="work-spent"><rect x="2.2" y="26.7" width="34" height="7.3" rx=".8" fill="#f8f1e5" stroke="#a36b54" stroke-width=".55"/><text class="spent" x="4" y="32.1">RETIRED</text></g>' : '')
    ) + '</g>';
  }

  function clip(x,y) {
    return stock(x-2.5,y-2.3,5,4,6,5,.65,BRASS)
      + upright(x,y-.35,1.55,11,.65,STEEL);
  }

  function handle() {
    // The shaft and lever share a projected face; rotation stays in that plane.
    return '<path d="M-3 4L31 -37" stroke="#a5a79d" stroke-width="4.4" stroke-linecap="round"/>'
      + '<path d="M-3 3L31 -38" stroke="#e9eae2" stroke-width="2.1" stroke-linecap="round"/>'
      + '<g transform="translate(28 -34) rotate(38)">'
      + '<rect x="-4.8" y="-24" width="9.6" height="26" rx="4.1" fill="#d4c5a4" stroke="#9d9178" stroke-width=".49"/>'
      + '<path d="M-3.5 -19v15M3.4-19v15" stroke="#f5ead2" stroke-width=".65"/>'
      + Array.from({length: 12}, (_, i) => '<path d="M-4 ' + (-20+i*1.35) + 'l8 4m-8 0 8-4" stroke="#a99c7f" stroke-width=".26" opacity=".75"/>').join('')
      + '<ellipse cy="-21" rx="3.6" ry="2.75" fill="#e3d8bd" stroke="#a49c86" stroke-width=".43"/></g>';
  }

  function gear() {
    const n = 60;
    const points = Array.from({length:n}, (_,i) => {
      const t = Math.PI * 2 * i / n;
      const r = i % 4 < 2 ? 12.9 : 10.1;
      return fmt(r*Math.cos(t)) + ',' + fmt(r*Math.sin(t));
    });
    return '<polygon points="' + points.join(' ') + '" fill="#d9caac" stroke="#a19176" stroke-width=".59"/>'
      + '<circle r="8.7" fill="#eeece1" stroke="#aaa99b" stroke-width=".55"/>'
      + '<circle r="5.7" fill="#c6c6bd" stroke="#9fa195" stroke-width=".44"/>'
      + '<path d="M-7 0h4m10 0H3M0-7v4m0 10V3" stroke="#a49d86" stroke-width=".52"/>';
  }

  function operation(name,label,world,w) {
    return overlay(world, '<g data-operation="' + name + '" class="operate" role="button" tabindex="-1" aria-label="' + label + '">'
      + '<rect x="' + (-w/2) + '" y="-12" width="' + w + '" height="24" rx="3"/>'
      + '<text text-anchor="middle" y="3">' + label + '</text></g>');
  }

  function illustration(id) {
    const shadow = 'url(#' + id + '-shadow)';
    const feet = [[-91,-53],[90,-53],[-91,50],[90,50]];
    const casing = [[-54,0],[-54,113],[-49,120],[31,120],[39,114],[39,100],[34,96],[-17,96],[-23,90],[-23,0]];
    const gate = [[-45,7],[-45,112],[28,112],[32,108],[29,103],[-19,103],[-31,92],[-31,7]];
    const track = stock(-38,-4,97,14,1.3,2.6,2.4)
      + stock(-34,-4,89,2,3.7,1.3,.8,STEEL) + stock(-34,8,89,2,3.7,1.3,.8,STEEL)
      + stock(7,-7,32,23,4,3,2.4,STEEL) + stock(11,-4,24,17,7,1.2,1.8,CUT);
    const rack = stock(14,-1,7,5,36,72,1.2,STEEL)
      + Array.from({length:18}, (_,i) => stock(12.7,0,1.8,3,47+i*3.15,1.18,.35,BRASS)).join('')
      + upright(17.5,1.5,3,26,14,STEEL) + stock(10,-5,15,13,24,4,1.55,BRASS);
    const workX = -101, workY = 42, workWidth = 58;
    const journalX = 52, journalY = 42, journalWidth = 57;
    const holder = stock(journalX,journalY-3,journalWidth,2,6,38,1.1,CERAMIC)
      + inFront(journalX,journalY,44,'<path d="M4 5h49v23H4z" fill="none" stroke="#c3c4bc" stroke-dasharray="1 1.1" stroke-width=".58"/>'
        + '<text class="ticket-label" x="7" y="18">EMPTY JOURNAL</text>');
    return `<svg class="ticket-press" viewBox="122 41 590 427" role="group" aria-labelledby="${id}-title">
      <title id="${id}-title">Precision ticket stamping bench</title>
      <style>
        .ticket-press{display:block;width:100%;height:auto;overflow:visible}
        .ticket-press .engraving{fill:#686961;font:700 5.35px Consolas,monospace;letter-spacing:.43px}
        .ticket-press .ticket-label,.ticket-press .ticket-value,.ticket-press .spent{fill:#625e53;font:700 4.65px Consolas,monospace;letter-spacing:.20px}
        .ticket-press .spent{fill:#9b654e}
        .ticket-press .ticket-id{fill:#46453e;font:700 13.1px Consolas,monospace}
        .ticket-press .mark{fill:#fbfbf8;stroke:#a5a79f;stroke-width:1}
        .ticket-press .mark-n{fill:#55574f;font:700 8.2px Consolas,monospace;text-anchor:middle;dominant-baseline:central}
        .ticket-press .part,.ticket-press .operate{cursor:pointer}
        .ticket-press .part:focus,.ticket-press .operate:focus{outline:none}
        .ticket-press .part:is(:hover,:focus-visible,.selected) .mark{fill:#e6dac0;stroke:#927a5b;stroke-width:1.35}
        .ticket-press .operate{display:none}
        .ticket-press .operate.available{display:inline}
        .ticket-press .operate rect{fill:#f8f6ee;stroke:#9b947e;stroke-width:1}
        .ticket-press .operate:is(:hover,:focus-visible) rect{fill:#e9ddc2;stroke:#866b4e}
        .ticket-press .operate text{fill:#545043;font:700 10px Consolas,monospace}
      </style>
      <defs><filter id="${id}-shadow" x="-35%" y="-70%" width="170%" height="240%"><feGaussianBlur stdDeviation="8"/></filter>
      <filter id="${id}-contact" x="-35%" y="-70%" width="170%" height="240%"><feGaussianBlur stdDeviation="2.2"/></filter></defs>
      <g aria-hidden="true">
        <path d="${path(rounded(-117,-69,237,138,12).map((p) => [...p,-17]),true)}" fill="#24281e" opacity=".13" filter="${shadow}"/>
        ${feet.map(([x,y]) => upright(x,y,7,-14,3,STEEL) + upright(x,y,5.5,-11,3,AL)).join('')}
        ${stock(-114,-68,230,134,-9,8.8,9,CERAMIC)}
        ${stock(-111,-65,224,128,-.2,1.4,7,CERAMIC)}
        ${engraved(-107,-61,216,120,1.22,6)}
        ${[[-103,-56],[105,-56],[-103,53],[105,53]].map(([x,y]) => bolt(x,y,1.22)).join('')}
        ${stock(-61,-40,49,53,1.1,4,4,AL)}
        <path d="${path([[-56,-36,5.15],[-18,-36,5.15],[-18,8,5.15],[-56,8,5.15]],true)}" fill="#20241e" opacity=".16" filter="url(#${id}-contact)"/>
        ${frameOutline(casing,-32,-5)}
        ${frameOutline(gate,-4,-2)}
        ${[[-46,-.9,12],[-46,-.9,110],[26,-.9,110]].map(([x,y,z]) => inFront(x,y,z,'<circle r="2.7" fill="#d2d2c8" stroke="#a3a497" stroke-width=".55"/><path d="M-1.4 -1.2l2.8 2.4" stroke="#8e9084" stroke-width=".6"/>')).join('')}
        ${track}
      </g>
      ${part('ram','Inspect ram and native dispatch',
        '<g data-node="impression">' + stock(12,-3,22,15,8.25,.36,1.2,BRASS)
          + etch(14,5,8.63,'STRUCK') + '</g>'
          + '<g data-node="ram">' + rack + '</g>'
          + stock(9,-6,17,15,62,5,2.1,AL)
          + stock(9,-6,17,15,36,5,2.1,AL)
          + upright(17.5,1.5,4.5,40.6,1.5,BRASS)
          + mark(4,[29,6,50]))}
      ${part('drive','Inspect executor drive',
        inFront(0,4,78,'<ellipse rx="14" ry="14" fill="#c9c8be" stroke="#a2a294" stroke-width=".55"/>'
          + '<g data-node="gear">' + gear() + '</g>'
          + '<g data-node="handle">' + handle() + '</g>'
          + '<circle r="3.35" fill="#e1e0d7" stroke="#a8a79b" stroke-width=".55"/>'
          + '<path d="M-1.8 -.7l3.6 1.4" stroke="#919287" stroke-width=".46"/>')
        + inFront(-32,0,56,'<rect width="7" height="33" rx="3.1" fill="#d5d4ca" stroke="#a6a79b" stroke-width=".55"/><path d="M3.5 5v23" stroke="#b2ad9d" stroke-width="1.8"/>'
          + '<g data-node="latch"><rect x=".6" y="3.5" width="5.8" height="7.2" rx=".9" fill="#dac9a9" stroke="#a3977e" stroke-width=".55"/><path d="M1.5 6h4m-4 2h4" stroke="#f0e4c8" stroke-width=".55"/></g>')
        + mark(3,[-4,5,92])
        + '<text class="engraving" data-node="drive-state" transform="' + front(-47,-1,18) + '"/>')}
      ${part('work','Inspect current Work ticket',
        feedPlate(workX,workY,workWidth) + ticket(workX,workY,43,'work',workWidth)
        + '<g data-node="work-clip">' + clip(workX+workWidth-8,workY) + '</g>'
        + mark(1,[workX-7,workY,22]))}
      ${part('journal','Inspect durable journal ticket',
        feedPlate(journalX,journalY,journalWidth) + holder + ticket(journalX,journalY,43,'journal',journalWidth)
        + '<g data-node="journal-clip">' + clip(journalX+journalWidth-8,journalY) + '</g>'
        + mark(2,[journalX+journalWidth+6,journalY,22]))}
      ${part('sdk','Inspect the SDK answer',
        stock(69,-47,32,18,1.1,3,2.3)
        + stock(72,-44,26,11,4.1,.45,1.1,CUT)
        + etch(74,-40,4.58,'SDK ANSWER')
        + '<text class="engraving" data-node="sdk-state" transform="' + top(74,-35,4.58) + '"/>'
        + upright(68,-39,4,2.7,1.5,STEEL)
        + '<g data-node="witness">' + upright(68,-39,3.3,4.2,2,BRASS) + '</g>'
        + mark(5,[105,-45,9]))}
      ${part('retirement','Inspect retirement by edit version',
        stock(69,-21,32,18,1.1,3,2.3)
        + stock(72,-18,26,11,4.1,.45,1.1,CUT)
        + etch(74,-14,4.58,'RETIREMENT')
        + '<text class="engraving" data-node="retirement-state" transform="' + top(74,-9,4.58) + '"/>'
        + mark(6,[105,-19,9]))}
      <text class="engraving" data-node="dispatch-count" transform="${front(2,66,-2)}"/>
      ${operation('dispatch','Pull handle',[32,6,143],94)}
      ${operation('restage','Restage ticket',[-80,61,13],110)}
    </svg>`;
  }

  function mount(element, {inspect, operate}) {
    const id = 'ticket-bench-' + ++serial;
    element.innerHTML = illustration(id);
    const svg = element.querySelector('svg');
    const keyed = (selector, key) => new Map([...svg.querySelectorAll(selector)].map((node) => [node.dataset[key], node]));
    const nodes = keyed('[data-node]', 'node');
    const parts = keyed('[data-part]', 'part');
    const controls = keyed('[data-operation]', 'operation');
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
    let animation = 0;
    let settle = () => {};

    function bind(button, action) {
      const fire = (event) => {
        event.preventDefault();
        event.stopPropagation();
        action();
      };
      button.addEventListener('click', fire);
      button.addEventListener('keydown', (event) => {
        if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) fire(event);
      });
    }
    for (const [key, button] of parts) bind(button, () => inspect(key));
    for (const [key, button] of controls) bind(button, () => {
      if (button.classList.contains('available')) operate?.(key);
    });

    function select(partId) {
      for (const [key, partNode] of parts) {
        partNode.classList.toggle('selected', key === partId);
        partNode.setAttribute('aria-pressed', String(key === partId));
      }
    }

    function offer(key, available) {
      const control = controls.get(key);
      control.classList.toggle('available', !!operate && available);
      control.setAttribute('tabindex', operate && available ? '0' : '-1');
    }

    const write = (key, text) => {nodes.get(key).textContent = text;};
    const show = (key, visible) => {nodes.get(key).style.visibility = visible ? 'visible' : 'hidden';};
    const transform = (key, value) => nodes.get(key).setAttribute('transform', value);
    const attribute = (key, name, value) => nodes.get(key).setAttribute(name, String(value));
    function paper(key,width,version) {
      const cut = version === 2 ? 21 : 13;
      attribute(key + '-paper', 'd', 'M0 0H' + (width - 3) + 'l3 3V' + cut + 'h-1a1.75 1.75 0 0 0 0 3.5h1V37H0z');
    }
    const smooth = (x) => x*x*(3 - 2*x);
    const clamp = (x) => Math.min(1,Math.max(0,x));
    function animate(duration, frame, end = () => frame(1)) {
      settle = end;
      const start = performance.now();
      frame(0);
      const tick = (now) => {
        const t = clamp((now - start) / duration);
        frame(t);
        if (t < 1) animation = requestAnimationFrame(tick);
        else { animation = 0; settle = () => {}; }
      };
      animation = requestAnimationFrame(tick);
    }

    function slide(key, x, y, during) {
      animate(530, (t) => {
        const open = Math.sin(Math.PI * t);
        const distance = 1 - smooth(t);
        transform(key + '-feed', 'translate(' + fmt(x*distance) + ' ' + fmt(y*distance) + ')');
        transform(key + '-clip', 'translate(0 ' + fmt(-7*open) + ')');
        attribute(key + '-feed', 'opacity', Math.min(1, t*3.8));
        during?.(t);
      });
    }

    function strike() {
      animate(730, (t) => {
        const stroke = t < .47 ? smooth(t/.47) : t <= .55 ? 1 : 1 - smooth((t-.55)/.45);
        transform('handle', 'rotate(' + fmt(70*stroke) + ')');
        transform('gear', 'rotate(' + fmt(70*stroke) + ')');
        transform('ram', 'translate(0 ' + fmt(15.35*pitch*stroke) + ')');
        attribute('impression', 'opacity', clamp((t-.43)*17));
      });
    }

    function render(step, previousStep, {canRestage=false} = {}) {
      const raw = step?.raw;
      offer('dispatch', step?.action === 'Admit');
      offer('restage', canRestage);
      cancelAnimationFrame(animation);
      settle();
      animation = 0;
      settle = () => {};
      if (!raw) return;

      const row = raw.rowPhase !== 'none';
      const stamp = raw.workRetired;
      const native = raw.revitWrites;
      paper('work',58,raw.workVersion);
      write('work-id','v' + raw.workVersion);
      write('work-value','VALUE ' + raw.workValue);
      write('work-stamp','STAGED');
      show('work-stamp', !stamp);
      show('work-spent', stamp);
      show('journal-feed', row);
      if (row) {
        paper('journal',57,raw.consumedVersion);
        write('journal-id','v' + raw.consumedVersion);
        write('journal-value','VALUE ' + raw.consumedValue);
        write('journal-phase',raw.rowPhase.toUpperCase());
      }
      show('impression', native > 0);
      write('drive-state', raw.executor.toUpperCase() + ' · ' + raw.executorEntries);
      const engaged = raw.executor === 'running';
      transform('latch', 'translate(0 ' + (engaged ? 16 : 0) + ')');
      const witnessed = raw.native === 'succeeded';
      show('witness', witnessed);
      write('dispatch-count', native + (native === 1 ? ' DISPATCH' : ' DISPATCHES'));
      write('sdk-state', raw.native === 'succeeded' ? 'SUCCEEDED' : raw.native === 'running' ? 'AWAITED' : 'NO DISPATCH');
      const target = 'v' + raw.retirementVersion;
      write('retirement-state', raw.rowPhase === 'retired' ? 'RECORDED ' + target : raw.retirementStarted ? 'CHECKED ' + target : raw.retirementQueued ? 'QUEUED ' + target : 'NO TARGET');
      if (!previousStep?.raw || reduce.matches) return;

      switch (previousStep.action + ':' + step.action) {
        case 'Init:Admit':
          slide('journal',60,-22, (t) => transform('latch','translate(0 ' + fmt(16*smooth(t)) + ')'));
          break;
        case 'Admit:Dispatch': if (previousStep.raw.revitWrites === 0 && native === 1) strike(); break;
        case 'Dispatch:Edit': if (raw.workVersion > previousStep.raw.workVersion) slide('work',-68,-23); break;
        case 'Dispatch:Crash':
        case 'Edit:Crash':
          animate(270, (t) => transform('latch','translate(0 ' + fmt(16*(1-smooth(t))) + ')'));
          break;
        case 'Crash:SdkAnswer':
        case 'Dispatch:NativeAnswer':
          if (witnessed) animate(260, (t) => transform('witness','translate(0 ' + fmt(4*(1-smooth(t))) + ')'));
          break;
        case 'SdkAnswer:Recover':
        case 'NativeAnswer:LiveRetire':
          if (stamp && !previousStep.raw.workRetired) {
            animate(310, (t) => attribute('work-spent','opacity',smooth(t)));
          }
          break;
        case 'LiveRetire:RecordRetire':
          animate(270, (t) => transform('latch','translate(0 ' + fmt(16*(1-smooth(t))) + ')'));
          break;
      }
    }
    return {render, select};
  }

  window.ticketPress = {mount};
})();
