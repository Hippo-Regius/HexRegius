// Applies the saved theme before the first paint, so the window never
// flashes the other theme. Plain script (not a module, loaded in <head>);
// theme.js handles the switch afterwards. Same key as theme.js.
(function () {
  var theme = null;
  try {
    theme = localStorage.getItem('hexregius.theme');
  } catch (e) {
    // Storage unavailable: follow the system below.
  }
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = theme;
})();
