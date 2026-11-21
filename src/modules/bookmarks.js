// Signets, enregistres par fichier dans le stockage local.

import { state } from './state.js';
import { escapeHtml, fmtHex, setStatus } from './utils.js';
import { setCursorOffset } from './hex-view.js';

// --- Signets enregistres par fichier (stockage local de l'app) ---------------
// Chaque liste est enregistree sous deux cles : le chemin du Fichier 1 (garde
// les signets apres enregistrement des modifications au meme endroit) et une
// empreinte du contenu charge (garde les signets si le fichier est deplace /
// renomme). Au chargement, on prend la premiere cle trouvee.
const BOOKMARK_PREFIX = 'hexregius.bookmarks.';
const BOOKMARK_MAX_FILES = 300;

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

function bookmarkKeysFor(path, bytes) {
  return [`${BOOKMARK_PREFIX}path:${String(path || '').toLowerCase()}`, `${BOOKMARK_PREFIX}hash:${bytes.length}:${fnv1a32(bytes)}`];
}

export function loadBookmarksForFile(path, bytes) {
  state.bookmarkKeys = bookmarkKeysFor(path, bytes);
  state.bookmarks = [];
  try {
    for (const key of state.bookmarkKeys) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const list = JSON.parse(raw)?.bookmarks;
      if (Array.isArray(list)) {
        state.bookmarks = list
          .filter((b) => Number.isInteger(b?.offset) && b.offset >= 0 && b.offset < bytes.length)
          .map((b) => ({ offset: b.offset, label: String(b.label ?? '').slice(0, 200) }));
        break;
      }
    }
  } catch (err) {
    console.warn('Bookmarks could not be loaded:', err);
  }
  renderBookmarks();
}

function saveBookmarks() {
  if (!state.bookmarkKeys) return;
  try {
    const value = JSON.stringify({ updated: Date.now(), bookmarks: state.bookmarks });
    for (const key of state.bookmarkKeys) {
      if (state.bookmarks.length) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
    pruneOldBookmarks();
  } catch (err) {
    setStatus(`Bookmarks could not be saved: ${err}`, 'error');
  }
}

/** Garde au plus BOOKMARK_MAX_FILES listes (les plus anciennes sont oubliees). */
function pruneOldBookmarks() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(BOOKMARK_PREFIX)) continue;
    let updated = 0;
    try {
      updated = JSON.parse(localStorage.getItem(key))?.updated || 0;
    } catch {
      /* entree illisible : supprimee en premier */
    }
    entries.push({ key, updated });
  }
  if (entries.length <= BOOKMARK_MAX_FILES * 2) return;
  entries.sort((a, b) => a.updated - b.updated);
  entries.slice(0, entries.length - BOOKMARK_MAX_FILES * 2).forEach((e) => localStorage.removeItem(e.key));
}

function renderBookmarks() {
  const list = document.getElementById('bookmark-list');
  document.getElementById('bookmark-count').textContent = String(state.bookmarks.length);
  if (state.bookmarks.length === 0) {
    list.innerHTML = `<div class="empty-state compact"><span class="empty-sub">Place the Hex cursor on an offset and click + Add.</span></div>`;
    return;
  }
  list.innerHTML = state.bookmarks
    .map(
      (bm, i) => `<div class="map-card" data-bm="${i}">
        <div class="map-card-top">
          <span class="cyan">${fmtHex(bm.offset)}</span>
          <button type="button" class="bm-del-btn" data-del="${i}" title="Remove">×</button>
        </div>
        <div class="map-card-sub"><span>${escapeHtml(bm.label)}</span></div>
      </div>`
    )
    .join('');

  list.querySelectorAll('.map-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.bm-del-btn')) return;
      const bm = state.bookmarks[Number(card.dataset.bm)];
      if (bm) setCursorOffset(bm.offset, true);
    });
  });

  list.querySelectorAll('.bm-del-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.bookmarks.splice(Number(btn.dataset.del), 1);
      saveBookmarks();
      renderBookmarks();
    });
  });
}

document.getElementById('btn-add-bookmark')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  const inp = document.getElementById('bookmark-label-input');
  const label = (inp.value || '').trim() || `Offset ${fmtHex(state.cursorOffset)}`;
  state.bookmarks.push({ offset: state.cursorOffset, label });
  state.bookmarks.sort((a, b) => a.offset - b.offset);
  inp.value = '';
  saveBookmarks();
  renderBookmarks();
});

document.getElementById('bookmark-label-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('btn-add-bookmark')?.click();
});
