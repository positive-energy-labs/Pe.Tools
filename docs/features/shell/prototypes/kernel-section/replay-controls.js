// The companion instruments inspect a trace. Play advances the existing range control.
(() => {
  const control = document.querySelector('[data-play]');
  const range = document.querySelector('input[type=range]');
  let timer;
  function pause() {
    clearInterval(timer);
    timer = undefined;
    control.textContent = 'Play';
    control.setAttribute('aria-pressed', 'false');
  }
  function advance() {
    range.valueAsNumber = (range.valueAsNumber + 1) % (Number(range.max) + 1);
    range.oninput();
  }
  control.addEventListener('click', () => {
    if (timer !== undefined) return pause();
    advance();
    control.textContent = 'Pause';
    control.setAttribute('aria-pressed', 'true');
    timer = setInterval(advance, 2100);
  });
  range.addEventListener('input', pause);
  for (const other of document.querySelectorAll('button:not([data-play])')) other.addEventListener('click', pause);
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  window.addEventListener('pagehide', pause);
})();
