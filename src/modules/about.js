// About: name, version and credits, opened by every [data-about] button
// (home screen footer, rail). Closed by Close, Escape or a click outside.

/* global __APP_VERSION__ */
const overlay = document.getElementById('about-overlay');
const version = document.getElementById('about-title');
if (version) version.textContent = `HexRegius v${__APP_VERSION__}`;

function close() {
  overlay?.classList.add('hidden');
}

document.querySelectorAll('[data-about]').forEach((btn) => {
  btn.addEventListener('click', () => {
    overlay?.classList.remove('hidden');
    document.getElementById('btn-about-close')?.focus();
  });
});
document.getElementById('btn-about-close')?.addEventListener('click', close);
overlay?.addEventListener('click', (e) => {
  if (e.target === overlay) close();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !overlay?.classList.contains('hidden')) close();
});
