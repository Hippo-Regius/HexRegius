// Hex: panel "Map at the cursor", right of the hex editor: the map that
// contains the cursor, with its thumbnail, its change and the cell of the
// cursor. Updated on every cursor move ('hexregius:cursor'); shown / hidden
// by the button of the hex toolbar (remembered).

import { state } from './state.js';
import { escapeHtml, fmtHex, mapValueBytes } from './utils.js';
import { selectMap } from './explorer.js';
import { defTitle, getMapDef } from './map-defs.js';
import { drawThumb, fmtPct } from './overview.js';

const SHOW_KEY = 'hexregius.inspector';

let lastMap = null;

function renderMap(off) {
  const box = document.getElementById('insp-map');
  if (!box) return;
  const idx = state.maps.findIndex((m) => off >= m.offset && off < m.offset + m.length);
  const m = idx >= 0 ? state.maps[idx] : null;
  if (!m) {
    lastMap = null;
    box.innerHTML = '<span class="ov-lbl">Map at the cursor</span><span class="insp-map-sub">No map here.</span>';
    return;
  }
  const cols = Math.max(1, m.cols || 1);
  const cell = Math.floor((off - m.offset) / mapValueBytes(m));
  const where = `row ${Math.floor(cell / cols) + 1}, column ${(cell % cols) + 1}`;
  if (lastMap !== m) {
    lastMap = m;
    const name = defTitle(getMapDef(m.offset));
    const delta = state.isSingleMode ? '' : Number.isFinite(m.mean_diff_pct) ? fmtPct(m.mean_diff_pct) : '';
    box.innerHTML = `<div class="insp-map-top"><span class="ov-lbl">Map at the cursor</span>
        <button type="button" class="btn btn-soft" id="insp-open" title="Open this map (3D / table)">Open</button></div>
      <div class="insp-map-top"><span class="mono ov-addr">${fmtHex(m.offset)}</span><span class="mono ov-delta">${delta}</span></div>
      ${name ? `<span class="insp-map-name">${escapeHtml(name)}</span>` : ''}
      <canvas class="ov-thumb"></canvas>
      <span class="insp-map-sub"><span>${m.rows}×${m.cols} · ${m.data_width}</span> · <span id="insp-cell"></span></span>`;
    drawThumb(box.querySelector('canvas'), m);
    box.querySelector('#insp-open').addEventListener('click', () => selectMap(idx, true));
  }
  const cellEl = document.getElementById('insp-cell');
  if (cellEl) cellEl.textContent = where;
}

function render() {
  const panel = document.getElementById('hex-inspector');
  if (!panel || panel.classList.contains('hidden-insp') || !state.activeBytes.length) return;
  renderMap(state.cursorOffset);
}

function applyShown(shown) {
  document.getElementById('hex-inspector')?.classList.toggle('hidden-insp', !shown);
  document.getElementById('btn-hex-inspector')?.classList.toggle('active', shown);
  // The hex editor gets the width back: let it measure again.
  window.dispatchEvent(new Event('resize'));
  if (shown) {
    lastMap = null;
    render();
  }
}

let shown = true;
try {
  shown = localStorage.getItem(SHOW_KEY) !== '0';
} catch {
  /* shown by default */
}
applyShown(shown);

document.getElementById('btn-hex-inspector')?.addEventListener('click', () => {
  shown = !shown;
  try {
    localStorage.setItem(SHOW_KEY, shown ? '1' : '0');
  } catch {
    /* not remembered */
  }
  applyShown(shown);
});

window.addEventListener('hexregius:cursor', render);
// An edit, undo or redo: the thumbnail of the map is drawn again.
window.addEventListener('hexregius:edited', () => {
  lastMap = null;
  render();
});
