// Ecran d'accueil (aucun fichier ouvert), fichiers recents et glisser-deposer.

import { open } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { escapeHtml, setStatus } from './utils.js';
import { openFiles } from './files.js';

/* global __APP_VERSION__ */
// Numero de version (injecte par Vite depuis package.json)
const versionEl = document.getElementById('app-version');
if (versionEl) versionEl.textContent = `HexRegius v${__APP_VERSION__}`;
document.querySelector('.brand')?.setAttribute('title', `HexRegius v${__APP_VERSION__}`);

const RECENT_KEY = 'hexregius.recent';
const RECENT_MAX = 8;
const DUMP_FILTERS = [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 'rom', 'ecu', '*'] }];

const baseName = (p) => String(p).split(/[\\/]/).pop();

/** Quitte l'ecran d'accueil et affiche l'espace de travail. */
export function showWorkspace() {
  document.body.classList.remove('no-file');
}

// --- Fichiers recents ----------------------------------------------------------
function readRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => typeof r?.path1 === 'string') : [];
  } catch {
    return [];
  }
}

/** Memorise une ouverture (un fichier ou une paire comparee), la plus recente en tete. */
export function addRecentFile(path1, path2 = null) {
  if (!path1) return;
  const key = `${path1}|${path2 || ''}`.toLowerCase();
  const list = readRecent().filter((r) => `${r.path1}|${r.path2 || ''}`.toLowerCase() !== key);
  list.unshift({ path1, path2: path2 || null, at: Date.now() });
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    /* stockage indisponible */
  }
  renderRecent();
}

function renderRecent() {
  const box = document.getElementById('welcome-recent');
  const list = document.getElementById('recent-list');
  if (!box || !list) return;
  const items = readRecent();
  box.classList.toggle('hidden', items.length === 0);
  list.innerHTML = items
    .map(
      (r, i) => `<button type="button" class="recent-item" data-recent="${i}" title="${escapeHtml(r.path1)}${r.path2 ? '\n' + escapeHtml(r.path2) : ''}">
        <span class="recent-icon ${r.path2 ? 'f2' : 'f1'}">${r.path2 ? '⇄' : '◆'}</span>
        <span class="recent-names">
          <span class="recent-name">${escapeHtml(baseName(r.path1))}</span>
          ${r.path2 ? `<span class="recent-name second">${escapeHtml(baseName(r.path2))}</span>` : ''}
        </span>
        <span class="recent-date">${new Date(r.at).toLocaleDateString()}</span>
      </button>`
    )
    .join('');
  list.querySelectorAll('.recent-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = items[Number(btn.dataset.recent)];
      if (r) openFiles(r.path1, r.path2);
    });
  });
}

// --- Boutons de l'accueil --------------------------------------------------------
async function pickFile(title) {
  try {
    const selected = await open({ multiple: false, title, filters: DUMP_FILTERS });
    return typeof selected === 'string' ? selected : null;
  } catch (err) {
    setStatus(`Dialog error: ${err}`, 'error');
    return null;
  }
}

document.getElementById('btn-welcome-open')?.addEventListener('click', async () => {
  const p = await pickFile('Open a dump');
  if (p) openFiles(p);
});

document.getElementById('btn-welcome-compare')?.addEventListener('click', async () => {
  const p1 = await pickFile('File 1 — original / reference');
  if (!p1) return;
  const p2 = await pickFile('File 2 — modified');
  if (p2) openFiles(p1, p2);
});

// --- Glisser-deposer (evenement natif Tauri : donne les chemins des fichiers) ----
const overlay = document.getElementById('drop-overlay');
getCurrentWebview()
  .onDragDropEvent((event) => {
    const { type, paths } = event.payload;
    if (type === 'enter' || type === 'over') {
      overlay?.classList.remove('hidden');
    } else if (type === 'leave') {
      overlay?.classList.add('hidden');
    } else if (type === 'drop') {
      overlay?.classList.add('hidden');
      const files = (paths || []).filter(Boolean);
      if (files.length > 2) {
        setStatus('Drop one file to analyze it, or two files to compare them', 'error');
        return;
      }
      if (files.length) openFiles(files[0], files[1] || null);
    }
  })
  .catch((err) => console.warn('Drag & drop unavailable:', err));

renderRecent();
