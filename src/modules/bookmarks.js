// Bookmarks, saved per file in local storage.

import { state } from './state.js';
import { escapeHtml, fmtHex, setStatus } from './utils.js';
import { setCursorOffset } from './hex-view.js';
import { viewLength } from './edits.js';

// --- Bookmarks saved per file (app local storage) ----------------------------
// Each list is saved under two keys: the File 1 path (keeps the bookmarks
// after saving the edits to the same place) and a fingerprint of the loaded
// content (keeps the bookmarks if the file is moved / renamed). On load,
// the first key found wins.
const BOOKMARK_PREFIX = 'hexregius.bookmarks.';
const BOOKMARK_MAX_FILES = 300;

export function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Storage keys of a file: by path, then by content fingerprint (also used by map-defs.js). */
export function fileStorageKeys(prefix, path, bytes) {
  return [`${prefix}path:${String(path || '').toLowerCase()}`, `${prefix}hash:${bytes.length}:${fnv1a32(bytes)}`];
}

function bookmarkKeysFor(path, bytes) {
  return fileStorageKeys(BOOKMARK_PREFIX, path, bytes);
}

/**
 * Bookmarks inside what the cursor can reach (viewLength: the longer file
 * when comparing), the same limit when they are loaded, imported or added:
 * a bookmark placed past the end of File 2 must not vanish on reload.
 */
function validBookmarks(list) {
  const size = viewLength();
  return list
    .filter((b) => Number.isInteger(b?.offset) && b.offset >= 0 && b.offset < size)
    .map((b) => ({ offset: b.offset, label: String(b.label ?? '').slice(0, 200) }))
    .sort((a, b) => a.offset - b.offset);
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
        state.bookmarks = validBookmarks(list);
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

/** Keeps at most BOOKMARK_MAX_FILES lists (the oldest are forgotten). */
function pruneOldBookmarks() {
  const entries = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(BOOKMARK_PREFIX)) continue;
    let updated = 0;
    try {
      updated = JSON.parse(localStorage.getItem(key))?.updated || 0;
    } catch {
      /* unreadable entry: removed first */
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

/** Replaces the bookmarks of the loaded file (project opened, see project.js). */
export function importBookmarks(list) {
  if (!Array.isArray(list)) return;
  state.bookmarks = validBookmarks(list);
  saveBookmarks();
  renderBookmarks();
}
