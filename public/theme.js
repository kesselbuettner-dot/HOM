'use strict';
// Colour scheme (accent hue) and light/dark mode. Loaded synchronously in <head> so the page is drawn
// in the chosen colours from the first frame. The choice is stored per browser.
window.homTheme = (() => {
  const accents = {petrol:'Petrol', wald:'Wald', ozean:'Ozean', terrakotta:'Terrakotta', aubergine:'Aubergine', graphit:'Graphit'};
  const modes = {light:'Hell', dark:'Dunkel', system:'System'};
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  const read = (key, allowed, fallback) => {
    try { const value = localStorage.getItem(key); return Object.hasOwn(allowed, value) ? value : fallback; }
    catch { return fallback; }
  };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  let accent = read('hom-accent', accents, 'petrol');
  let mode = read('hom-mode', modes, 'system');
  const listeners = new Set();

  function apply() {
    root.dataset.accent = accent;
    root.dataset.mode = mode === 'dark' || (mode === 'system' && dark.matches) ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = root.dataset.mode === 'dark' ? '#0f1517' : '#ffffff';
    for (const listener of listeners) listener();
  }
  dark.addEventListener('change', () => { if (mode === 'system') apply(); });
  apply();
  return {
    accents, modes,
    get accent() { return accent; },
    get mode() { return mode; },
    setAccent(value) { if (!Object.hasOwn(accents, value)) return; accent = value; write('hom-accent', value); apply(); },
    setMode(value) { if (!Object.hasOwn(modes, value)) return; mode = value; write('hom-mode', value); apply(); },
    onChange(listener) { listeners.add(listener); }
  };
})();
