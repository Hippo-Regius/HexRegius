// Home screen, recent files and drag & drop. The logo of the top bar comes
// back here without closing the files (a "Back to" card returns to them).

import { open } from '@tauri-apps/plugin-dialog';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { escapeHtml, setStatus } from './utils.js';
import { openFiles } from './files.js';
import { openProject, saveProject } from './project.js';
import { state } from './state.js';

/* global __APP_VERSION__ */
// Version number (injected by Vite from package.json)
const versionEl = document.getElementById('app-version');
if (versionEl) versionEl.textContent = `HexRegius v${__APP_VERSION__}`;
document.querySelector('.brand')?.setAttribute('title', `Home screen — HexRegius v${__APP_VERSION__}`);

const RECENT_KEY = 'hexregius.recent';
const RECENT_MAX = 8;
const DUMP_FILTERS = [{ name: 'Binary / ECU Dumps', extensions: ['bin', 'ori', 'mod', 'hex', 's19', 'mot', 'srec', 'rom', 'ecu', '*'] }];

const baseName = (p) => String(p).split(/[\\/]/).pop();

/** Leaves the home screen and shows the workspace. */
export function showWorkspace() {
  document.body.classList.remove('no-file');
}

/**
 * Home screen. The loaded files stay loaded (edits included): the
 * "Back to" card returns to them, opening other files asks first.
 */
export function showHome() {
  const loaded = state.activeBytes.length > 0;
  const resume = document.getElementById('btn-welcome-resume');
  resume?.classList.toggle('hidden', !loaded);
  if (loaded) {
    const names = state.isSingleMode ? state.file1Name : `${state.file1Name} vs ${state.file2Name}`;
    document.getElementById('welcome-resume-title').textContent = `Back to ${names}`;
    if (resume) resume.title = `Back to ${names}`;
    document.getElementById('welcome-resume-sub').textContent = state.editedCount
      ? `${state.editedCount} edited byte(s) not saved yet`
      : 'Continue where you were';
  }
  renderRecent();
  document.body.classList.add('no-file');
}

const brand = document.getElementById('brand-home');
brand?.addEventListener('click', showHome);
brand?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    showHome();
  }
});

document.getElementById('btn-welcome-resume')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  showWorkspace();
  // The views were hidden: let them measure and draw again.
  window.dispatchEvent(new Event('resize'));
});

// --- Recent files ----------------------------------------------------------------
function readRecent() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(list) ? list.filter((r) => typeof r?.path1 === 'string') : [];
  } catch {
    return [];
  }
}

/** Remembers an opening (one file or a compared pair), most recent first. */
export function addRecentFile(path1, path2 = null) {
  if (!path1) return;
  const key = `${path1}|${path2 || ''}`.toLowerCase();
  const list = readRecent().filter((r) => `${r.path1}|${r.path2 || ''}`.toLowerCase() !== key);
  list.unshift({ path1, path2: path2 || null, at: Date.now() });
  writeRecent(list.slice(0, RECENT_MAX));
}

function writeRecent(list) {
  try {
    if (list.length) localStorage.setItem(RECENT_KEY, JSON.stringify(list));
    else localStorage.removeItem(RECENT_KEY);
  } catch {
    /* storage unavailable */
  }
  renderRecent();
}

const REMOVE_ICON =
  '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

function renderRecent() {
  const box = document.getElementById('welcome-recent');
  const list = document.getElementById('recent-list');
  if (!box || !list) return;
  const items = readRecent();
  box.classList.toggle('hidden', items.length === 0);
  list.innerHTML = items
    .map(
      (r, i) => `<div class="recent-row">
        <button type="button" class="recent-item" data-recent="${i}" title="${escapeHtml(r.path1)}${r.path2 ? '\n' + escapeHtml(r.path2) : ''}">
          <span class="recent-icon ${r.path2 ? 'f2' : 'f1'}">${r.path2 ? '⇄' : '◆'}</span>
          <span class="recent-names">
            <span class="recent-name">${escapeHtml(baseName(r.path1))}</span>
            ${r.path2 ? `<span class="recent-name second">${escapeHtml(baseName(r.path2))}</span>` : ''}
          </span>
          <span class="recent-date">${new Date(r.at).toLocaleDateString()}</span>
        </button>
        <button type="button" class="recent-remove" data-remove="${i}" title="Remove from the list">${REMOVE_ICON}</button>
      </div>`
    )
    .join('');
  list.querySelectorAll('.recent-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = items[Number(btn.dataset.recent)];
      if (r) openFiles(r.path1, r.path2);
    });
  });
  // Removes an entry from the list (the file on disk is not touched).
  list.querySelectorAll('.recent-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.remove);
      writeRecent(items.filter((_, j) => j !== i));
    });
  });
}

document.getElementById('btn-recent-clear')?.addEventListener('click', () => writeRecent([]));

// --- Home screen buttons ---------------------------------------------------------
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

// New project: the files of the work, then where to keep it (.hxr).
document.getElementById('btn-welcome-new-project')?.addEventListener('click', async () => {
  const p1 = await pickFile('New project — File 1: original / reference');
  if (!p1) return;
  const p2 = await pickFile('New project — File 2: modified (Cancel: File 1 only)');
  if (!(await openFiles(p1, p2 || null))) return;
  await saveProject();
});

document.getElementById('btn-welcome-compare')?.addEventListener('click', async () => {
  const p1 = await pickFile('File 1 — original / reference');
  if (!p1) return;
  const p2 = await pickFile('File 2 — modified');
  if (p2) openFiles(p1, p2);
});

// --- Drag & drop (native Tauri event: gives the file paths) ----------------------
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
      // A project (.hxr): opened as a project.
      if (files.length === 1 && /\.hxr$/i.test(files[0])) {
        openProject(files[0]);
        return;
      }
      if (files.length > 2) {
        setStatus('Drop one file to analyze it, or two files to compare them', 'error');
        return;
      }
      if (files.length) openFiles(files[0], files[1] || null);
    }
  })
  .catch((err) => console.warn('Drag & drop unavailable:', err));

renderRecent();
