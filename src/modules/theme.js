// Light / dark theme: the button in the top bar and the one of the home
// screen, saved in localStorage.
//
// public/theme-boot.js applies the saved theme before the first paint.
// The CSS colors are tokens (styles.css, :root = dark, [data-theme='light']).
// Canvases (2D view, 3D scene) read their colors with themeColor() and
// redraw on the 'themechange' window event.

const THEME_KEY = 'hexregius.theme';

export function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

/** Value of a CSS token of the current theme, e.g. themeColor('f1'). */
export function themeColor(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
}

/** rgba() of a "r, g, b" token, e.g. themeRgba('accent-rgb', 0.2). */
export function themeRgba(name, alpha) {
  return `rgba(${themeColor(name)}, ${alpha})`;
}

function updateButton() {
  const dark = currentTheme() === 'dark';
  const title = dark ? 'Switch to the light theme' : 'Switch to the dark theme';
  const btn = document.getElementById('btn-theme');
  if (btn) btn.title = title;
  // Home screen button: its label names the theme it switches to.
  const home = document.getElementById('btn-theme-home');
  if (home) home.title = title;
  const label = document.getElementById('lbl-theme-home');
  if (label) label.textContent = dark ? 'Light theme' : 'Dark theme';
}

export function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
  try {
    localStorage.setItem(THEME_KEY, currentTheme());
  } catch {
    // Not saved: the theme still applies until the app is closed.
  }
  updateButton();
  window.dispatchEvent(new CustomEvent('themechange', { detail: currentTheme() }));
}

for (const id of ['btn-theme', 'btn-theme-home']) {
  document.getElementById(id)?.addEventListener('click', () => {
    setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
}
updateButton();
