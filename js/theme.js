// Подключается до стилей, чтобы страница не мигала другой темой.
(() => {
  let saved = null;
  try { saved = localStorage.getItem('box:theme'); } catch { /* хранилище закрыто */ }
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
})();
