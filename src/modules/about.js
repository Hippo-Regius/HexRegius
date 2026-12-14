// About: name, version and credits, opened by every [data-about] button
// (home screen footer, rail). Closed by Close, Escape or a click outside.

/* global __APP_VERSION__ */
import { invoke } from '@tauri-apps/api/core';
import { setStatus } from './utils.js';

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
// Links to the official repository (home screen, About): opened in the
// default browser (Rust side: the WebView does not navigate away from the app).
document.querySelectorAll('[data-repo]').forEach((link) => {
  link.addEventListener('click', (e) => {
    e.preventDefault();
    invoke('cmd_open_repo').catch((err) => setStatus(String(err), 'error'));
  });
});
overlay?.addEventListener('click', (e) => {
  if (e.target === overlay) close();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !overlay?.classList.contains('hidden')) close();
});
