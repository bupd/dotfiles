/* Shared by the full-screen scenes, starting.html and signal.html: URL params, a seeded random source,
   the 1920x1080 stage, the log tail, the OBS active hook and the poll of /scenes (what the dock sets). */
window.Scenes = (() => {
  const qs = new URLSearchParams(location.search);
  const root = document.documentElement;

  const num = (key, fallback, min, max) => {
    const n = Number(qs.get(key));
    return qs.get(key) && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  // 754 -> "12:34", and "1:02:03" from an hour up.
  const mmss = (seconds) => {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    return (h ? h + ':' : '') + pad(Math.floor(s / 60) % 60) + ':' + pad(s % 60);
  };
  const clock = (ms = Date.now()) => new Date(ms).toTimeString().slice(0, 8);

  // mulberry32. ?seed=anything repeats a run; without it every load differs.
  function rng(seedText) {
    let a = 2166136261;
    if (seedText) for (const ch of String(seedText)) a = Math.imul(a ^ ch.codePointAt(0), 16777619) >>> 0;
    else a = (Date.now() ^ Math.floor(Math.random() * 4294967296)) >>> 0;
    const f = () => {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (lo, hi) => lo + Math.floor(f() * (hi - lo + 1));
    const pick = (list) => list[Math.floor(f() * list.length)];
    const shuffle = (list) => {
      const out = list.slice();
      for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(f() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
      return out;
    };
    // Draws without repeats until the list is used up, then reshuffles, never giving the same entry twice in a row.
    const bag = (list) => {
      let rest = [], last;
      return () => {
        if (!rest.length) {
          rest = shuffle(list);
          if (rest.length > 1 && rest[rest.length - 1] === last) rest.unshift(rest.pop());
        }
        last = rest.pop();
        return last;
      };
    };
    // "{3-40}" is a number in that range, "{a|b|c}" one of the choices, "{x4}" four hex digits.
    const fill = (text) => text
      .replace(/\{(\d+)-(\d+)\}/g, (_, lo, hi) => int(Number(lo), Number(hi)))
      .replace(/\{x(\d)\}/g, (_, n) => int(0, 16 ** Number(n) - 1).toString(16).padStart(Number(n), '0'))
      .replace(/\{([^{}]*\|[^{}]*)\}/g, (_, c) => pick(c.split('|')));
    return { f, int, pick, shuffle, bag, fill };
  }

  // The page is drawn at 1920x1080 and scaled to whatever size the source or the browser window has.
  function fit(stage) {
    const apply = () => {
      const k = Math.min(innerWidth / 1920, innerHeight / 1080) || 1;
      stage.style.transform = Math.abs(k - 1) < 0.001 ? '' : 'scale(' + k + ')';
    };
    apply();
    addEventListener('resize', apply);
  }

  const LEVELS = { ok: '[ OK ]', info: '[INFO]', warn: '[WARN]', fail: '[FAIL]', go: '[ !! ]', run: '[ .. ]' };
  function log(box, rows, R) {
    let seq = R.int(0x0100, 0x0e00);
    const span = (cls, text) => { const n = document.createElement('span'); n.className = cls; n.textContent = text; return n; };
    return {
      add(kind, text) {
        const ln = document.createElement('div');
        ln.className = 'ln ' + kind;
        ln.append(span('hash', seq.toString(16).padStart(4, '0')), span('lvl', LEVELS[kind] || LEVELS.info), span('msg', text));
        seq = (seq + 1) & 0xffff;
        box.append(ln);
        while (box.children.length > rows) box.firstChild.remove();
      },
      clear() { box.textContent = ''; },
      // How many lines fit. Lowering it drops the oldest lines at once.
      rows(n) { rows = n; while (box.children.length > rows) box.firstChild.remove(); },
    };
  }

  // Letters settle into place from left to right. Short, and only the unsettled letters change.
  function scramble(el, text, R, ms = 900) {
    const glyphs = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#/<>[]=+*';
    const t0 = performance.now();
    clearInterval(el._scramble);
    el._scramble = setInterval(() => {
      const k = (performance.now() - t0) / ms;
      if (k >= 1) { clearInterval(el._scramble); el.textContent = text; return; }
      const settled = Math.floor(k * text.length);
      let out = text.slice(0, settled);
      for (let i = settled; i < text.length; i++) out += text[i] === ' ' ? ' ' : R.pick(glyphs);
      el.textContent = out;
    }, 70);
  }

  // start() runs at page load and again each time the OBS source becomes active (the scene is switched to),
  // so timers begin when viewers first see the page. stop() runs when the source leaves the program output.
  // Outside OBS, or in an OBS without these events, the page simply runs from load.
  function lifecycle(start, stop) {
    let last = -1e9;
    const change = (active) => {
      try {
        if (active) {
          if (performance.now() - last < 400) return;   // the event and the callback both fire
          last = performance.now();
          root.classList.remove('paused');
          start();
        } else {
          root.classList.add('paused');
          stop();
        }
      } catch (err) { console.warn('scene: active change ignored', err); }
    };
    last = performance.now();   // an active event right at load does not start things twice
    start();
    addEventListener('obsSourceActiveChanged', (e) => change(!!(e.detail && e.detail.active)));
    try {
      if (window.obsstudio && 'onActiveChange' in window.obsstudio) window.obsstudio.onActiveChange = (active) => change(!!active);
    } catch (err) { console.warn('scene: OBS active callback not usable', err); }
  }

  // What the dock holds: { mins, note, restart }. cb(state, restarted) runs on every read that worked;
  // restarted is true when Restart countdown was pressed since the previous read.
  function watch(cb, every = 2500) {
    let stamp = null;
    const read = async () => {
      try {
        const r = await fetch('/scenes', { cache: 'no-store' });
        if (!r.ok) return;
        const state = await r.json();
        const restarted = stamp !== null && state.restart !== stamp;
        stamp = state.restart;
        cb(state, restarted);
      } catch (err) { /* server away, keep what we have and try again */ }
    };
    read();
    setInterval(read, every);
  }

  return { qs, num, pad, mmss, clock, rng, fit, log, scramble, lifecycle, watch };
})();
