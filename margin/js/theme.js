// Light unless Settings says otherwise ('light' | 'dark' | 'auto', kept per device). Loaded before the page draws.
(() => {
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const pick = () => { try { return JSON.parse(localStorage.getItem('theme')) || 'light'; } catch { return 'light'; } };
  const apply = () => {
    const p = pick(), t = p === 'auto' ? (dark.matches ? 'dark' : 'light') : p;
    document.documentElement.dataset.theme = t;
    document.querySelector('meta[name=theme-color]').content = t === 'dark' ? '#0b0b0b' : '#fafafa';
  };
  apply();
  dark.addEventListener('change', apply);
  addEventListener('storage', e => { if (e.key === 'theme') apply(); }); // the Journal follows the Library, and other tabs too
  window.theme = { get: pick, set(v) { try { localStorage.setItem('theme', JSON.stringify(v)); } catch {} apply(); } };
})();
