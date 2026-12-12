// Bookmarks, saved per file in local storage.

import { state } from './state.js';
import { escapeHtml, fmtHex, setStatus } from './utils.js';
import { setCursorOffset } from './hex-view.js';
import { viewLength } from './edits.js';
import { FILE_DATA, readFileData, writeFileData } from './file-data.js';

// Saved per file (see file-data.js).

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

/** Bookmarks of the file just opened (openFileData). */
export function loadBookmarksForFile() {
  const list = readFileData(FILE_DATA.bookmarks)?.bookmarks;
  state.bookmarks = Array.isArray(list) ? validBookmarks(list) : [];
  renderBookmarks();
}

function saveBookmarks() {
  try {
    writeFileData(FILE_DATA.bookmarks, state.bookmarks.length ? { bookmarks: state.bookmarks } : null);
  } catch (err) {
    setStatus(`Bookmarks could not be saved: ${err}`, 'error');
  }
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
