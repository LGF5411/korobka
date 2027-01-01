// Подключается до стилей, чтобы страница не мигала другой темой.
(() => {
  let saved = null;
  try { saved = localStorage.getItem('box:theme'); } catch { /* хранилище закрыто */ }
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const own = saved === 'light' || saved === 'dark';
  document.documentElement.dataset.theme = own ? saved : dark.matches ? 'dark' : 'light';
})();
