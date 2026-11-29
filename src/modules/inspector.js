// Hex: panel "At the cursor", right of the hex editor.
// - the bytes at the cursor read every way (8 / 16 / 32-bit, signed,
//   float, both byte orders), File 1 and File 2 side by side; a File 2
//   value that differs is marked ▲ (higher) or ▼ (lower);
// - the map that contains the cursor, with its thumbnail and its change.
// Updated on every cursor move ('hexregius:cursor'); shown / hidden by the
// button of the hex toolbar (remembered).

import { state } from './state.js';
import { escapeHtml, fmtHex } from './utils.js';
import { selectMap } from './explorer.js';
import { defTitle, getMapDef } from './map-defs.js';
import { drawThumb, fmtPct } from './overview.js';

const SHOW_KEY = 'hexregius.inspector';

// [label, bytes needed, read(DataView)]
const ROWS = [
  ['u8', 1, (dv) => dv.getUint8(0)],
  ['s8', 1, (dv) => dv.getInt8(0)],
  ['u16 LoHi', 2, (dv) => dv.getUint16(0, true)],
  ['u16 HiLo', 2, (dv) => dv.getUint16(0, false)],
  ['s16 LoHi', 2, (dv) => dv.getInt16(0, true)],
  ['s16 HiLo', 2, (dv) => dv.getInt16(0, false)],
  ['u32 LoHi', 4, (dv) => dv.getUint32(0, true)],
  ['u32 HiLo', 4, (dv) => dv.getUint32(0, false)],
  ['f32 LoHi', 4, (dv) => dv.getFloat32(0, true)],
  ['f32 HiLo', 4, (dv) => dv.getFloat32(0, false)],
  ['bin', 1, (dv) => dv.getUint8(0).toString(2).padStart(8, '0')],
  ['ascii', 1, (dv) => {
    const b = dv.getUint8(0);
    return b >= 32 && b <= 126 ? `'${String.fromCharCode(b)}'` : '.';
  }],
];

/** Values of every row at `off`, or null where the file is too short. */
function readRows(buf, off) {
  const rem = buf.length - off;
  return ROWS.map(([, need, read]) => {
    if (!buf.length || rem < need) return null;
    return read(new DataView(buf.buffer, buf.byteOffset + off, need));
  });
}

function fmtValue(v) {
  if (v === null) return '—';
  if (typeof v === 'number' && !Number.isInteger(v)) return Number.isFinite(v) ? String(Number(v.toPrecision(6))) : 'NaN';
  return String(v);
}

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
  const cell = Math.floor((off - m.offset) / 2);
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
  const off = state.cursorOffset;
  const compare = !state.isSingleMode;
  panel.classList.toggle('single', !compare);
  const col2 = document.getElementById('insp-col2');
  if (col2) {
    col2.textContent = compare ? 'F2' : 'Value';
    col2.classList.toggle('f2-text', compare);
  }
  document.getElementById('insp-off').textContent = fmtHex(off);

  const v2 = readRows(state.activeBytes, off);
  const v1 = compare ? readRows(state.baseBytes, off) : null;
  document.getElementById('insp-rows').innerHTML = ROWS.map(([label], i) => {
    const a = v1 ? v1[i] : null;
    const b = v2[i];
    let mark = '';
    let cls = '';
    if (compare && a !== null && b !== null && a !== b && !(Number.isNaN(a) && Number.isNaN(b))) {
      cls = ' class="insp-diff"';
      if (Number.isFinite(a) && Number.isFinite(b)) mark = b > a ? '▲ ' : '▼ ';
    }
    const f1 = compare ? `<td class="insp-f1">${fmtValue(a)}</td>` : '';
    return `<tr><td>${label}</td>${f1}<td${cls}>${mark}${fmtValue(b)}</td></tr>`;
  }).join('');

  renderMap(off);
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
