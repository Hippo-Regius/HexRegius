// Map table: the zone shown in the 3D pane as an editable grid of values.
//
// - "3D / Table" switch in the 3D toolbar (remembered);
// - same zone, format (8 / 16-bit, LoHi / HiLo) and column count as the 3D;
// - axes read from the map header when the engine found one;
// - selection with the mouse (click, drag, Shift+click, row / column headers)
//   or the keyboard (arrows, Shift+arrows, Ctrl+A), shared both ways with the
//   hex, 2D and 3D selection (a table rectangle selects exactly its cells);
// - CSV export of the table (axes + values as shown, for Excel);
// - operations on the selection: + %, + value, = value, × factor, smoothing,
//   +/- keys to step by 1. Each operation is a single undo step (Ctrl+Z);
// - reference map (right-click): another map of the same size shows the
//   reference values or the Δ % against it, from any file;
// - copy / paste of cells (Ctrl+C / Ctrl+V) as real values, into the same
//   map, another map or another file; one copied cell fills the selection.
// Values are shown and edited as real values when the zone has a definition
// (factor / offset / unit, see map-defs.js), raw values otherwise. Maps of an
// XDF are read only here (copy, reference and CSV export still work).

import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { currentFormat, deltaAxis, escapeHtml, fmtHex, isTextInput, parseFormat, pctChange, setStatus, toSigned } from './utils.js';
import { a2lEntryAt } from './a2l.js';
import { xdfEntryAt } from './xdf.js';
import { renderHexViewport, selRange, setCursorOffset, setRectSelection } from './hex-view.js';
import { isEditedAt, writeBytesAt } from './edits.js';
import { readSampleValue, render2DView } from './view2d.js';
import { render3DMap, start3DLoop, stop3DLoop } from './view3d.js';
import { showContextMenu } from './context-menu.js';
import { FLOAT_DISPLAY, axisLabel, defTitle, fmtAxis, fmtPhys, getMapDef, toPhys, toRaw } from './map-defs.js';

const VIEW_KEY = 'hexregius.mapView';
const MAX_ROWS = 256;

let mapView = '3d';
try {
  mapView = localStorage.getItem(VIEW_KEY) === 'table' ? 'table' : '3d';
} catch {
  /* storage unavailable */
}

const scrollEl = document.getElementById('map-table-scroll');
const tableEl = document.getElementById('map-table');
const statusEl = document.getElementById('map-table-status');
const signedEl = document.getElementById('tbl-signed');
const showEl = document.getElementById('tbl-show');
const opEl = document.getElementById('tbl-op');
const valEl = document.getElementById('tbl-val');
const applyBtn = document.getElementById('btn-tbl-apply');
const smoothBtn = document.getElementById('btn-tbl-smooth');
const VAL_TITLE = valEl?.title || '';

/** Current grid (null = nothing to show). */
let grid = null;
/** Selection: anchor and focus cells ({ r, c }) of a rectangle... */
let anchor = null;
let focus = null;
/** ...or a run of cells [first, last] selected in the hex, 2D or 3D. */
let lin = null;
/** The table itself is updating the shared selection. */
let sharing = false;
let dragging = false;
/** Cell elements, index = r * cols + c. */
let cellEls = [];
/** Key of the last zone: a new zone resets the selection and the "Signed" box. */
let lastZoneKey = '';

export function isTableMode() {
  return mapView === 'table';
}

function applyViewClasses() {
  document.getElementById('pane-3d')?.classList.toggle('table-mode', isTableMode());
  document.querySelectorAll('#map-view-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mapview === mapView));
}

export function setMapView(view) {
  mapView = view === 'table' ? 'table' : '3d';
  try {
    localStorage.setItem(VIEW_KEY, mapView);
  } catch {
    /* storage unavailable */
  }
  applyViewClasses();
  if (isTableMode()) {
    stop3DLoop();
    renderMapTable();
    scrollEl?.focus();
  } else {
    // The 3D canvas was hidden: let the layout settle before rebuilding the scene.
    requestAnimationFrame(() => {
      start3DLoop();
      render3DMap();
    });
  }
}

// ---------------------------------------------------------------------------
// Reading / writing values
// ---------------------------------------------------------------------------

/** Map from the engine matching the zone shown (axes, signedness). */
function zoneMap() {
  const v = state.view3d;
  return state.maps.find((m) => m.offset === v.offset && m.length === v.length) || null;
}

/** Zone geometry: same computation as the 3D view. */
function computeGrid() {
  if (!state.activeBytes.length) return null;
  const { step, endian, width, bits, float } = currentFormat();
  const base = state.view3d.offset;
  const avail = Math.max(0, Math.floor((state.activeBytes.length - base) / step));
  const total = Math.min(Math.floor(state.view3d.length / step), avail);
  // A2L (else XDF) map shown exactly: its own size (curves have a single
  // row), even when short (a 3-point curve). `item`: the imported map.
  for (const e of [a2lEntryAt(base), xdfEntryAt(base)]) {
    if (e && total > 0 && e.cols * e.rows === total && parseFormat(e.format).step === step) {
      return { base, step, endian, width, bits, float, cols: e.cols, rows: Math.min(MAX_ROWS, e.rows), map: zoneMap(), item: e };
    }
  }
  if (total < 4) return null;
  const requestedCols = Math.max(2, Math.min(128, Number(document.getElementById('cols-input')?.value) || 16));
  const cols = Math.max(2, Math.min(requestedCols, Math.floor(total / 2)));
  const rows = Math.max(2, Math.min(MAX_ROWS, Math.floor(total / cols)));
  return { base, step, endian, width, bits, float, cols, rows, map: zoneMap() };
}

function valueAt(buf, g, i, signed) {
  const raw = readSampleValue(buf, g.base + i * g.step, g.width, g.endian);
  if (raw === null) return null;
  return signed && !g.float ? toSigned(raw, g.bits) : raw;
}

function valueRange(g, signed) {
  if (g.float) return [-3.4028234663852886e38, 3.4028234663852886e38];
  const full = 2 ** g.bits;
  return signed ? [-full / 2, full / 2 - 1] : [0, full - 1];
}

/** Bytes of a value at the cell's offset, in the zone's byte order. */
function encodeValue(g, i, val) {
  const off = g.base + i * g.step;
  const bytes = new Uint8Array(g.step);
  const dv = new DataView(bytes.buffer);
  const le = g.endian === 'LoHi';
  if (g.float) dv.setFloat32(0, val, le);
  else {
    const raw = val < 0 ? val + 2 ** g.bits : val;
    if (g.step === 4) dv.setUint32(0, raw, le);
    else if (g.step === 2) dv.setUint16(0, raw, le);
    else bytes[0] = raw & 0xff;
  }
  return Array.from(bytes, (b, k) => ({ off: off + k, val: b }));
}

/** New value of a cell: whole numbers, except for float zones. */
function cellValue(g, v) {
  return g.float ? v : Math.round(v);
}

/** Axis breakpoints from the map header, or null. */
function readAxis(g, axisOff, count) {
  if (axisOff == null || g.step > 2) return null;
  // Map of bytes: its axes are steps.
  if (g.step === 1) {
    const steps = state.activeBytes.subarray(axisOff, axisOff + count);
    return steps.length === count ? deltaAxis(steps) : null;
  }
  const endian = g.map?.big_endian ? 'HiLo' : 'LoHi';
  const raw = [];
  for (let k = 0; k < count; k++) {
    const v = readSampleValue(state.activeBytes, axisOff + k * 2, '16-bit', endian);
    if (v === null) return null;
    raw.push(v);
  }
  // Increasing as unsigned, or else as signed (temperatures below zero).
  const increasing = (a) => a.every((v, k) => k === 0 || v >= a[k - 1]);
  if (increasing(raw)) return raw;
  const signed = raw.map((v) => toSigned(v, 16));
  return increasing(signed) ? signed : raw;
}

/**
 * Breakpoints of an XDF axis read again from the edited buffer (they are
 * read once at import: an edit in the hex must show here). null when one of
 * them is not a number any more.
 */
function liveAxis(ax, n) {
  const fmt = parseFormat(ax.format === '8-bit' ? '8-bit' : `${ax.format} ${ax.big_endian ? 'HiLo' : 'LoHi'}`);
  const out = [];
  for (let k = 0; k < n; k++) {
    const v = readSampleValue(state.activeBytes, ax.offset + k * ax.stride, fmt.width, fmt.endian);
    if (v === null) return null;
    out.push(ax.signed && !fmt.float ? toSigned(v, fmt.bits) : v);
  }
  return out;
}

/** Raw axes { col, row } of a grid (null: no axis). Only with the map's own shape. */
function axesOf(g) {
  if (g.item) {
    const ok = (ax, n) => {
      if (!ax || ax.raw.length !== n) return null;
      return Number.isInteger(ax.offset) && ax.stride > 0 && ax.format ? liveAxis(ax, n) : ax.raw;
    };
    return { col: ok(g.item.col_axis, g.cols), row: ok(g.item.row_axis, g.rows) };
  }
  const mapShape = g.map && g.map.cols === g.cols && g.map.rows === g.rows;
  return {
    col: mapShape ? readAxis(g, g.map.col_axis, g.cols) : null,
    row: mapShape ? readAxis(g, g.map.row_axis, g.rows) : null,
  };
}

/** Raw axes of the zone shown in the 3D pane / table (see axesOf), or null. */
export function zoneAxes() {
  const g = computeGrid();
  return g ? axesOf(g) : null;
}

/** Key of a grid's zone: a new zone resets the selection and the "Signed" box. */
const zoneKeyOf = (g) => `${g.base}:${state.view3d.length}:${g.cols}:${g.rows}:${g.step}`;

/** Signedness the A2L / XDF or the engine gives for a grid's zone. */
const defaultSigned = (g) => !!(g.item ? g.item.signed : g.map?.signed);

/**
 * XDF maps are read only in this version: the XDF may not fit the BIN, and
 * a conversion that is not linear cannot be inverted. A zone starting where
 * an XDF item starts is protected, whatever its shape (the A2L's maps stay
 * editable); the hex editor still edits any byte.
 */
const isReadOnly = (g) => !!g && !!xdfEntryAt(g.base) && !a2lEntryAt(g.base);
const READ_ONLY_MSG = 'Table: XDF maps are read only — remove the XDF (XDF panel) to edit this zone here, or edit the bytes in the hex';

/**
 * Values of the zone shown read as signed? The "Signed" box once the table
 * has shown this zone (the user may have changed it), else what the A2L or
 * the engine says. Shared with the 3D, so both show the same values.
 */
export function zoneSigned() {
  const g = computeGrid();
  if (!g || g.float) return false;
  if (signedEl && zoneKeyOf(g) === lastZoneKey) return signedEl.checked;
  return defaultSigned(g);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Blue (low) -> red (high) background. */
function heatColor(t) {
  const hue = Math.round(230 * (1 - Math.max(0, Math.min(1, t))));
  return `hsla(${hue}, 80%, 52%, 0.34)`;
}

const isPctShow = (show) => show === 'pct' || show === 'refpct';
const isRefShow = (show) => show === 'refv' || show === 'refpct';

function fmtPct(p) {
  if (!Number.isFinite(p)) return '—';
  const s = p.toFixed(1);
  return p > 0 ? `+${s}` : s;
}

/**
 * "Show" choices: the values, and depending on the context the File 1
 * values / Δ % vs File 1 (compare mode) and the reference values / Δ % vs
 * reference (a reference map of the same size, see setReference).
 */
function refreshShowOptions(g, compare) {
  if (!showEl) return;
  const refOk = !!(g && reference && reference.rows === g.rows && reference.cols === g.cols);
  const opts = [['f2', compare ? 'F2 values' : 'Values']];
  if (compare) opts.push(['f1', 'F1 values'], ['pct', 'Δ % vs F1']);
  if (refOk) opts.push(['refv', 'Reference values'], ['refpct', 'Δ % vs reference']);
  const prev = showEl.value;
  showEl.innerHTML = opts.map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
  showEl.value = opts.some(([v]) => v === prev) ? prev : 'f2';
  showEl.classList.toggle('hidden', opts.length < 2);
}

export function renderMapTable() {
  if (!tableEl) return;
  const compare = !state.isSingleMode && state.baseBytes.length > 0;

  grid = computeGrid();
  refreshShowOptions(grid, compare);
  if (!grid) {
    cellEls = [];
    tableEl.innerHTML = `<div class="empty-state compact"><span class="empty-sub">Pick a map in the Maps panel, or click "Cursor" to show the values at the hex cursor.</span></div>`;
    if (statusEl) statusEl.textContent = '';
    syncButtons();
    return;
  }
  const g = grid;

  const zoneKey = zoneKeyOf(g);
  if (zoneKey !== lastZoneKey) {
    lastZoneKey = zoneKey;
    anchor = focus = lin = null;
    if (signedEl) signedEl.checked = defaultSigned(g);
  }
  if (signedEl) signedEl.disabled = !!g.float;
  const signed = !!signedEl?.checked && !g.float;
  const show = showEl?.value || 'f2';
  const realDef = getMapDef(g.base);
  const def = realDef || (g.float ? FLOAT_DISPLAY : null);

  const n = g.rows * g.cols;
  const cur = new Array(n); // raw values (what is written)
  const orig = new Array(n);
  const shown = new Array(n); // real values (or Δ %)
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n; i++) {
    cur[i] = valueAt(state.activeBytes, g, i, signed);
    orig[i] = compare ? valueAt(state.baseBytes, g, i, signed) : cur[i];
    const pCur = cur[i] === null ? null : toPhys(cur[i], def);
    const pOrig = orig[i] === null ? null : toPhys(orig[i], def);
    const pRef = reference?.values[i] ?? null;
    if (show === 'f1') shown[i] = pOrig;
    // No percentage from 0: shown as "—" (see pctChange).
    else if (show === 'pct') shown[i] = pctChange(pOrig, pCur);
    else if (show === 'refv') shown[i] = pRef;
    else if (show === 'refpct') shown[i] = pctChange(pRef, pCur);
    else shown[i] = pCur;
    if (shown[i] !== null && Number.isFinite(shown[i])) {
      if (shown[i] < min) min = shown[i];
      if (shown[i] > max) max = shown[i];
    }
  }
  const span = max - min || 1;

  // Axes only apply when the grid has the map's own shape; real values when
  // the definition gives them a scaling (raw value in the tooltip). Labels
  // written in an XDF are shown as they are (plain text: escaped below).
  const { col: colAxis, row: rowAxis } = axesOf(g);
  const colText = colAxis ? colAxis.map((v, c) => fmtAxis(v, def?.x, c)) : null;
  const rowText = rowAxis ? rowAxis.map((v, r) => fmtAxis(v, def?.y, r)) : null;
  const axisTip = (raw, axisDef) => (axisDef && !axisDef.labels ? ` title="raw ${raw}"` : '');

  const parts = [];
  const readOnly = isReadOnly(g);
  if (realDef || readOnly) {
    const tag = readOnly
      ? ' <span class="src-tag xdf" title="Map of the XDF: read only (remove the XDF to edit it here)">XDF · read only</span>'
      : realDef?.fromA2l
        ? ' <span class="src-tag a2l" title="Map of the A2L">A2L</span>'
        : '';
    parts.push(`<div class="mt-title">${escapeHtml(realDef ? defTitle(realDef) : fmtHex(g.base))}${tag}</div>`);
  }
  const corner = colAxis || rowAxis ? `${escapeHtml(axisLabel(def?.y, 'Y'))} \\ ${escapeHtml(axisLabel(def?.x, 'X'))}` : '#';
  const cornerTip = [def?.y?.name && `Y: ${def.y.name}`, def?.x?.name && `X: ${def.x.name}`, 'Select all (Ctrl+A)'].filter(Boolean).join(' · ');
  parts.push(`<table class="mt"><thead><tr><th class="mt-corner" title="${escapeHtml(cornerTip)}">${corner}</th>`);
  for (let c = 0; c < g.cols; c++) {
    parts.push(`<th class="mt-col${colAxis ? ' axis' : ''}" data-col="${c}"${colAxis ? axisTip(colAxis[c], def?.x) : ''}>${colText ? escapeHtml(colText[c]) : c}</th>`);
  }
  parts.push('</tr></thead><tbody>');
  for (let r = 0; r < g.rows; r++) {
    parts.push(`<tr><th class="mt-row${rowAxis ? ' axis' : ''}" data-row="${r}"${rowAxis ? axisTip(rowAxis[r], def?.y) : ''}>${rowText ? escapeHtml(rowText[r]) : r}</th>`);
    for (let c = 0; c < g.cols; c++) {
      const i = r * g.cols + c;
      const off = g.base + i * g.step;
      let cls = '';
      let edited = false;
      for (let k = 0; k < g.step; k++) if (isEditedAt(off + k)) edited = true;
      if (edited) cls += ' ed';
      if (isRefShow(show)) {
        const pRef = reference.values[i];
        if (pRef !== null && cur[i] !== null && Math.abs(toPhys(cur[i], def) - pRef) > 1e-9) cls += ' df';
      } else if (compare && cur[i] !== orig[i]) cls += ' df';
      const v = shown[i];
      const text = v === null ? '—' : isPctShow(show) ? fmtPct(v) : fmtPhys(v, def);
      // background-color only: the selection layer (background-image, see CSS) stays visible.
      const bg = v === null ? '' : ` style="background-color:${heatColor((v - min) / span)}"`;
      parts.push(`<td class="${cls.trim()}" data-i="${i}"${bg}>${text}</td>`);
    }
    parts.push('</tr>');
  }
  parts.push('</tbody></table>');
  tableEl.innerHTML = parts.join('');
  cellEls = Array.from(tableEl.querySelectorAll('td[data-i]'));
  grid.cur = cur;
  grid.orig = orig;
  grid.signed = signed;
  grid.def = def;
  grid.shown = shown;
  grid.show = show;
  grid.colText = colText;
  grid.rowText = rowText;
  grid.readOnly = readOnly;
  pullSelection();
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function selRect() {
  if (!anchor || !focus) return null;
  return {
    r0: Math.min(anchor.r, focus.r),
    r1: Math.max(anchor.r, focus.r),
    c0: Math.min(anchor.c, focus.c),
    c1: Math.max(anchor.c, focus.c),
  };
}

function selectedIndexes() {
  if (!grid) return [];
  const out = [];
  if (lin) {
    for (let i = lin[0]; i <= lin[1]; i++) out.push(i);
    return out;
  }
  const s = selRect();
  if (!s) return [];
  for (let r = s.r0; r <= s.r1; r++) for (let c = s.c0; c <= s.c1; c++) out.push(r * grid.cols + c);
  return out;
}

function paintSelection() {
  const g = grid;
  if (!g) return;
  const selected = new Set(selectedIndexes());
  for (const el of cellEls) {
    const i = Number(el.dataset.i);
    el.classList.toggle('sel', selected.has(i));
    el.classList.toggle('focus', !!focus && i === focus.r * g.cols + focus.c);
  }
  updateStatus();
  syncButtons();
}

function syncButtons() {
  const n = selectedIndexes().length;
  const ro = !!grid?.readOnly;
  if (applyBtn) applyBtn.disabled = n === 0 || ro;
  if (smoothBtn) smoothBtn.disabled = n < 2 || ro;
  if (opEl) opEl.disabled = ro;
  if (valEl) {
    valEl.disabled = ro;
    valEl.title = ro ? 'XDF maps are read only' : VAL_TITLE;
  }
  const csvBtn = document.getElementById('btn-tbl-csv');
  if (csvBtn) csvBtn.disabled = !grid;
}

function updateStatus() {
  if (!statusEl || !grid) return;
  const g = grid;
  let head = `${fmtHex(g.base)} · ${g.rows}×${g.cols} · ${g.float ? 'float' : `${g.bits}-bit`}${g.step > 1 ? ` ${g.endian}` : ''}${grid.signed ? ' signed' : ''}`;
  if (g.readOnly) head += ' · <span class="amber" title="Maps of an XDF are read only in this version">read only (XDF)</span>';
  if (reference) {
    const fits = reference.rows === g.rows && reference.cols === g.cols;
    head += ` · <span class="${fits ? 'cyan' : 'muted'}" title="Reference map (right-click to change)">Ref ${escapeHtml(reference.label)}${fits ? '' : ` (${reference.rows}×${reference.cols}: other size)`}</span>`;
  }
  const idx = selectedIndexes();
  if (!idx.length) {
    const hint = g.readOnly
      ? 'Click or drag to select · Ctrl+C to copy cells'
      : 'Click or drag to select · Shift+click to extend · +/− steps by 1 · type a number to edit · Ctrl+C / Ctrl+V to copy cells';
    statusEl.innerHTML = `<span>${head}</span><span class="muted">${hint}</span>`;
    return;
  }
  let mn = Infinity;
  let mx = -Infinity;
  let sum = 0;
  for (const i of idx) {
    const v = toPhys(g.cur[i] ?? 0, g.def);
    mn = Math.min(mn, v);
    mx = Math.max(mx, v);
    sum += v;
  }
  const s = selRect();
  const dims = lin || !s ? `${idx.length} cell${idx.length > 1 ? 's' : ''}` : `<strong>${s.r1 - s.r0 + 1}×${s.c1 - s.c0 + 1}</strong> (${idx.length})`;
  const unit = g.def?.unit ? ` ${escapeHtml(g.def.unit)}` : '';
  const avgDef = { ...(g.def || {}), decimals: (g.def?.decimals ?? 0) + 1 };
  statusEl.innerHTML = `<span>${head}</span><span>Selection ${dims}</span><span>min <strong>${fmtPhys(mn, g.def)}</strong> · max <strong>${fmtPhys(mx, g.def)}</strong> · avg <strong>${fmtPhys(sum / idx.length, avgDef)}</strong>${unit}</span>`;
}

/** Table selection (rectangle anchor -> focus), shared with the hex / 2D / 3D. */
function setSelection(a, f) {
  lin = null;
  anchor = a;
  focus = f;
  paintSelection();
  if (!focus || !grid) return;
  cellEls[focus.r * grid.cols + focus.c]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  shareSelection();
}

/**
 * Sends the rectangle to the shared selection: one cell = the cursor only;
 * several = the range from the first to the last cell, limited to the
 * rectangle's cells (state.selRect, see isOffsetSelected).
 */
function shareSelection() {
  const g = grid;
  const s = selRect();
  if (!g || !s) return;
  const cellOff = (r, c) => g.base + (r * g.cols + c) * g.step;
  sharing = true;
  try {
    if (s.r0 === s.r1 && s.c0 === s.c1) setCursorOffset(cellOff(s.r0, s.c0), true);
    else setRectSelection(cellOff(s.r0, s.c0), cellOff(s.r1, s.c1) + g.step - 1, { base: g.base, step: g.step, cols: g.cols, ...s });
  } finally {
    sharing = false;
  }
}

/**
 * Shows the shared selection (made in the hex, 2D or 3D, or by the table
 * itself) in the table: a table rectangle, a run of cells, or the cursor cell.
 */
function pullSelection() {
  const g = grid;
  if (!g) return;
  const n = g.rows * g.cols;
  const sel = selRange();
  const cellOf = (off) => Math.floor((off - g.base) / g.step);
  const cursorI = cellOf(state.cursorOffset);
  const cursorPos = state.cursorOffset >= g.base && cursorI < n ? { r: Math.floor(cursorI / g.cols), c: cursorI % g.cols } : null;
  const r = state.selRect;

  if (sel && r && r.anchor === state.selAnchor && r.cursor === state.cursorOffset && r.base === g.base && r.step === g.step && r.cols === g.cols) {
    // Table rectangle: keep the anchor / focus order if it is the same one.
    const cur = selRect();
    const same = !lin && cur && cur.r0 === r.r0 && cur.r1 === r.r1 && cur.c0 === r.c0 && cur.c1 === r.c1;
    if (!same) {
      lin = null;
      anchor = { r: r.r0, c: r.c0 };
      focus = { r: r.r1, c: r.c1 };
    }
  } else if (sel) {
    const i0 = Math.max(0, cellOf(Math.max(sel[0], g.base)));
    const i1 = Math.min(n - 1, cellOf(sel[1]));
    if (sel[1] < g.base || i0 > i1) {
      lin = null;
      anchor = focus = null;
    } else {
      lin = [i0, i1];
      anchor = null;
      focus = cursorPos;
    }
  } else {
    lin = null;
    anchor = focus = cursorPos;
  }
  paintSelection();
}

function cellPos(el) {
  const i = Number(el.dataset.i);
  return { r: Math.floor(i / grid.cols), c: i % grid.cols };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Applies `compute(current value, index)` to the selected cells as one undo step. */
function applyToSelection(compute, label) {
  const g = grid;
  const idx = selectedIndexes();
  if (!g || !idx.length) return;
  if (g.readOnly) {
    setStatus(READ_ONLY_MSG, 'idle');
    return;
  }
  const [lo, hi] = valueRange(g, g.signed);
  const writes = [];
  let clamped = 0;
  for (const i of idx) {
    const v = g.cur[i];
    if (v === null) continue;
    let nv = cellValue(g, compute(v, i));
    if (!Number.isFinite(nv)) continue;
    if (nv < lo || nv > hi) {
      clamped++;
      nv = Math.max(lo, Math.min(hi, nv));
    }
    writes.push(...encodeValue(g, i, nv));
  }
  const changed = writeBytesAt(writes);
  renderMapTable();
  renderHexViewport();
  render2DView();
  const cells = idx.length;
  if (!changed) setStatus(`Table: no value changed (${cells} cell${cells > 1 ? 's' : ''})`, 'idle');
  else
    setStatus(
      `Table: ${label} on ${cells} cell${cells > 1 ? 's' : ''}${clamped ? ` — ${clamped} clamped to ${fmtPhys(toPhys(lo, g.def), g.def)}…${fmtPhys(toPhys(hi, g.def), g.def)}` : ''}`,
      'ready'
    );
}

function parseNumber(text) {
  const t = String(text).trim().replace(',', '.');
  if (!t) return NaN;
  return Number(t);
}

function applyOperation() {
  const p = parseNumber(valEl?.value);
  if (!Number.isFinite(p)) {
    setStatus('Table: type a number first', 'idle');
    valEl?.focus();
    return;
  }
  const op = opEl?.value || 'pct';
  const onReal = {
    pct: (v) => v * (1 + p / 100),
    add: (v) => v + p,
    set: () => p,
    mul: (v) => v * p,
  }[op];
  // The operation works on real values (what the user reads), then back to raw.
  const def = grid?.def;
  const compute = (raw) => toRaw(onReal(toPhys(raw, def)), def);
  const signedP = p > 0 ? `+${p}` : String(p);
  const label = { pct: `${signedP} %`, add: signedP, set: `= ${p}`, mul: `× ${p}` }[op];
  applyToSelection(compute, label);
}

/** Each selected cell becomes the average of itself and its 4 neighbours. */
function smoothSelection() {
  const g = grid;
  if (!g) return;
  applyToSelection((v, i) => {
    const r = Math.floor(i / g.cols);
    const c = i % g.cols;
    let sum = v;
    let n = 1;
    for (const [dr, dc] of [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ]) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= g.rows || cc >= g.cols) continue;
      const nv = g.cur[rr * g.cols + cc];
      if (nv === null) continue;
      sum += nv;
      n++;
    }
    return sum / n;
  }, 'smoothing');
}

// ---------------------------------------------------------------------------
// Copy / paste of cells (Ctrl+C / Ctrl+V in the table)
// ---------------------------------------------------------------------------

/**
 * Copied block: real values (factor / offset applied), so pasting into a map
 * with another definition keeps the same real values. Kept in memory for the
 * session: it can be pasted into another map or another file.
 */
let clip = null;

/** Selected cells as a rectangle { r0, r1, c0, c1 } (a run of cells = its rows). */
function selBlock() {
  const g = grid;
  if (!g) return null;
  if (lin) {
    const r0 = Math.floor(lin[0] / g.cols);
    const r1 = Math.floor(lin[1] / g.cols);
    if (r0 === r1) return { r0, r1, c0: lin[0] % g.cols, c1: lin[1] % g.cols };
    return null; // run over several rows: not a rectangle
  }
  return selRect();
}

function copyCells() {
  const g = grid;
  const s = selBlock();
  if (!g || !s) {
    setStatus('Table: select a rectangle of cells to copy', 'idle');
    return;
  }
  // "F1" shown: copies the original values (handy to restore a part of a map).
  const src = g.show === 'f1' ? g.orig : g.cur;
  const fromRef = g.show === 'refv';
  const rows = s.r1 - s.r0 + 1;
  const cols = s.c1 - s.c0 + 1;
  const values = [];
  for (let r = s.r0; r <= s.r1; r++) {
    for (let c = s.c0; c <= s.c1; c++) {
      const i = r * g.cols + c;
      if (fromRef) {
        values.push(reference.values[i]);
        continue;
      }
      const v = src[i];
      values.push(v === null ? null : toPhys(v, g.def));
    }
  }
  clip = { rows, cols, values };
  const from = g.show === 'f1' ? ' from File 1' : fromRef ? ' from the reference' : '';
  setStatus(`Table: copied ${rows}×${cols} cell${rows * cols > 1 ? 's' : ''}${from} — Ctrl+V to paste`, 'ready');
}

function pasteCells() {
  const g = grid;
  if (!g) return;
  if (g.readOnly) {
    setStatus(READ_ONLY_MSG, 'idle');
    return;
  }
  if (!clip) {
    setStatus('Table: nothing to paste — copy cells first (Ctrl+C)', 'idle');
    return;
  }
  const s = selBlock() || (focus ? { r0: focus.r, r1: focus.r, c0: focus.c, c1: focus.c } : null);
  if (!s) {
    setStatus('Table: click the cell where to paste', 'idle');
    return;
  }
  // One copied cell on several selected cells: fills them all.
  const fill = clip.rows === 1 && clip.cols === 1;
  const rows = fill ? s.r1 - s.r0 + 1 : clip.rows;
  const cols = fill ? s.c1 - s.c0 + 1 : clip.cols;
  const r1 = Math.min(g.rows - 1, s.r0 + rows - 1);
  const c1 = Math.min(g.cols - 1, s.c0 + cols - 1);
  const cut = r1 < s.r0 + rows - 1 || c1 < s.c0 + cols - 1;

  const [lo, hi] = valueRange(g, g.signed);
  const writes = [];
  let clamped = 0;
  for (let r = s.r0; r <= r1; r++) {
    for (let c = s.c0; c <= c1; c++) {
      const v = fill ? clip.values[0] : clip.values[(r - s.r0) * clip.cols + (c - s.c0)];
      if (v === null) continue;
      let nv = cellValue(g, toRaw(v, g.def));
      if (!Number.isFinite(nv)) continue;
      if (nv < lo || nv > hi) {
        clamped++;
        nv = Math.max(lo, Math.min(hi, nv));
      }
      writes.push(...encodeValue(g, r * g.cols + c, nv));
    }
  }
  const changed = writeBytesAt(writes);
  renderHexViewport();
  render2DView();
  renderMapTable();
  // Selects the pasted block (shared with the hex, 2D and 3D).
  setSelection({ r: s.r0, c: s.c0 }, { r: r1, c: c1 });

  const n = (r1 - s.r0 + 1) * (c1 - s.c0 + 1);
  const notes = [];
  if (cut) notes.push('cut at the edge of the map');
  if (clamped) notes.push(`${clamped} clamped to ${fmtPhys(toPhys(lo, g.def), g.def)}…${fmtPhys(toPhys(hi, g.def), g.def)}`);
  setStatus(
    changed
      ? `Table: pasted ${n} cell${n > 1 ? 's' : ''}${notes.length ? ` — ${notes.join(', ')}` : ''}`
      : `Table: pasted ${n} cell${n > 1 ? 's' : ''}, no value changed`,
    cut || clamped ? 'idle' : 'ready'
  );
}

// ---------------------------------------------------------------------------
// Reference map (comparison of two maps)
// ---------------------------------------------------------------------------

/**
 * Map kept as a reference: real values of the map shown when it was set
 * (any file). Another map of the same size can then show the reference
 * values or the Δ % against it ("Show" list), and copy cells from it.
 */
let reference = null;

function setReference() {
  const g = grid;
  if (!g) return;
  const src = g.show === 'f1' ? g.orig : g.cur;
  const file = g.show === 'f1' ? state.file1Name : state.isSingleMode ? state.file1Name : state.file2Name;
  const name = g.def?.name || fmtHex(g.base);
  reference = {
    rows: g.rows,
    cols: g.cols,
    values: src.map((v) => (v === null ? null : toPhys(v, g.def))),
    label: `${name} · ${file}`,
  };
  renderMapTable();
  setStatus(`Reference set: ${reference.label} (${g.rows}×${g.cols}) — open another map of the same size, then Show → Δ % vs reference`, 'ready');
}

function clearReference() {
  reference = null;
  renderMapTable();
  setStatus('Reference cleared', 'idle');
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

document.querySelectorAll('#map-view-group .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => setMapView(btn.dataset.mapview));
});

signedEl?.addEventListener('change', renderMapTable);
showEl?.addEventListener('change', renderMapTable);
applyBtn?.addEventListener('click', applyOperation);
smoothBtn?.addEventListener('click', smoothSelection);

valEl?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    applyOperation();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    scrollEl?.focus();
  }
});

tableEl?.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !grid) return;
  const td = e.target.closest('td[data-i]');
  const th = e.target.closest('th');
  scrollEl?.focus();
  e.preventDefault();
  if (td) {
    const pos = cellPos(td);
    if (e.shiftKey && anchor) setSelection(anchor, pos);
    else setSelection(pos, pos);
    dragging = true;
    return;
  }
  if (!th) return;
  const last = { r: grid.rows - 1, c: grid.cols - 1 };
  if (th.classList.contains('mt-corner')) setSelection({ r: 0, c: 0 }, last);
  else if (th.dataset.col !== undefined) {
    const c = Number(th.dataset.col);
    const c0 = e.shiftKey && anchor ? anchor.c : c;
    setSelection({ r: 0, c: c0 }, { r: last.r, c });
  } else if (th.dataset.row !== undefined) {
    const r = Number(th.dataset.row);
    const r0 = e.shiftKey && anchor ? anchor.r : r;
    setSelection({ r: r0, c: 0 }, { r, c: last.c });
  }
});

// Right-click: menu with the table operations (on the selection; a click
// outside the selection first selects that cell).
tableEl?.addEventListener('contextmenu', (e) => {
  if (!grid) return;
  e.preventDefault();
  const td = e.target.closest('td[data-i]');
  if (td) {
    const pos = cellPos(td);
    if (!selectedIndexes().includes(pos.r * grid.cols + pos.c)) setSelection(pos, pos);
  }
  scrollEl?.focus();
  const n = selectedIndexes().length;
  // XDF map: the operations that write are greyed out.
  const ro = !!grid.readOnly;
  // Operation with a typed value: picks it in the toolbar and focuses the field.
  const askValue = (op) => () => {
    if (opEl) opEl.value = op;
    if (valEl) {
      valEl.focus();
      valEl.select();
    }
    setStatus('Table: type the value, then Enter', 'idle');
  };
  showContextMenu(e.clientX, e.clientY, [
    { label: 'Copy', hint: 'Ctrl+C', action: copyCells, disabled: !selBlock() },
    { label: clip ? `Paste (${clip.rows}×${clip.cols})` : 'Paste', hint: 'Ctrl+V', action: pasteCells, disabled: ro || !clip || (!n && !focus) },
    '-',
    { label: '+1', hint: '+', action: () => applyToSelection((v) => v + 1, '+1'), disabled: ro || !n },
    { label: '−1', hint: '−', action: () => applyToSelection((v) => v - 1, '−1'), disabled: ro || !n },
    { label: 'Increase by %…', action: askValue('pct'), disabled: ro || !n },
    { label: 'Add a value…', action: askValue('add'), disabled: ro || !n },
    { label: 'Set to a value…', action: askValue('set'), disabled: ro || !n },
    { label: 'Multiply by…', action: askValue('mul'), disabled: ro || !n },
    { label: 'Smooth', action: smoothSelection, disabled: ro || n < 2 },
    '-',
    { label: 'Set as reference', action: setReference },
    ...(reference ? [{ label: 'Clear reference', action: clearReference }] : []),
    '-',
    { label: 'Select all', hint: 'Ctrl+A', action: () => setSelection({ r: 0, c: 0 }, { r: grid.rows - 1, c: grid.cols - 1 }) },
    { label: 'Define map…', action: () => document.getElementById('btn-map-define')?.click() },
    { label: 'Export CSV…', action: exportCsv },
  ]);
});

tableEl?.addEventListener('mouseover', (e) => {
  if (!dragging || !grid) return;
  const td = e.target.closest('td[data-i]');
  if (!td) return;
  const pos = cellPos(td);
  if (focus && pos.r === focus.r && pos.c === focus.c) return;
  setSelection(anchor, pos);
});

window.addEventListener('mouseup', () => {
  dragging = false;
});

scrollEl?.addEventListener('keydown', (e) => {
  if (!grid || isTextInput(e.target)) return;
  const g = grid;

  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    setSelection({ r: 0, c: 0 }, { r: g.rows - 1, c: g.cols - 1 });
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key.toLowerCase() === 'c' || e.key.toLowerCase() === 'v')) {
    e.preventDefault();
    if (e.key.toLowerCase() === 'c') copyCells();
    else pasteCells();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  if (moves[e.key]) {
    e.preventDefault();
    const from = focus || { r: 0, c: 0 };
    const [dr, dc] = focus ? moves[e.key] : [0, 0];
    const pos = {
      r: Math.max(0, Math.min(g.rows - 1, from.r + dr)),
      c: Math.max(0, Math.min(g.cols - 1, from.c + dc)),
    };
    setSelection(e.shiftKey && anchor ? anchor : pos, pos);
    return;
  }
  if (e.key === '+' || e.key === '-') {
    e.preventDefault();
    const d = e.key === '+' ? 1 : -1;
    applyToSelection((v) => v + d, `${d > 0 ? '+' : '−'}1`);
    return;
  }
  // Typing a number: goes to the value field (the chosen operation is kept).
  if (/^[0-9.,]$/.test(e.key) && selectedIndexes().length) {
    e.preventDefault();
    if (g.readOnly) {
      setStatus(READ_ONLY_MSG, 'idle');
      return;
    }
    if (valEl) {
      valEl.value = e.key;
      valEl.focus();
      valEl.setSelectionRange(1, 1);
    }
  }
});

// Selection / cursor changed in the hex, 2D or 3D: show it in the table.
window.addEventListener('hexregius:cursor', () => {
  if (sharing || dragging || !isTableMode() || !grid) return;
  pullSelection();
});

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

/**
 * Table as CSV, as Excel expects it for the user's language: "," decimal
 * -> ";" separator (French...), "." decimal -> "," separator (English).
 * Corner cell: name, unit and offset; first row / column: the axes.
 */
function buildCsv() {
  const g = grid;
  const commaDecimal = (1.5).toLocaleString().includes(',');
  const sep = commaDecimal ? ';' : ',';
  const num = (text) => (commaDecimal ? text.replace('.', ',') : text);
  // Text cell. A text starting with = + - @ would be run as a formula by Excel
  // (the map name may come from a shared project): a ' makes it plain text.
  const cell = (text) => {
    const t = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[";,\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };

  // Axis breakpoint: a number (with the user's decimal mark), or a label
  // written in an XDF (text: protected like the corner cell).
  const axisCell = (text) => (/^[+-]?\d+(\.\d+)?$/.test(text) ? num(text) : cell(text));

  const what = { pct: 'Δ % vs F1', f1: 'F1', refv: `Reference: ${reference?.label}`, refpct: `Δ % vs ${reference?.label}` }[g.show] || '';
  const corner = [g.def && g.def !== FLOAT_DISPLAY ? defTitle(g.def) : 'Raw values', what, fmtHex(g.base)].filter(Boolean).join(' · ');
  const lines = [];
  const head = [cell(corner)];
  for (let c = 0; c < g.cols; c++) head.push(axisCell(g.colText ? g.colText[c] : String(c)));
  lines.push(head.join(sep));
  for (let r = 0; r < g.rows; r++) {
    const row = [axisCell(g.rowText ? g.rowText[r] : String(r))];
    for (let c = 0; c < g.cols; c++) {
      const v = g.shown[r * g.cols + c];
      if (v === null || !Number.isFinite(v)) row.push('');
      else row.push(num(isPctShow(g.show) ? v.toFixed(1) : fmtPhys(v, g.def)));
    }
    lines.push(row.join(sep));
  }
  return lines.join('\r\n') + '\r\n';
}

async function exportCsv() {
  if (!grid) return;
  const name = (grid.def?.name || 'map').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') || 'map';
  const defaultPath = `${name}_${fmtHex(grid.base).slice(2)}_${grid.rows}x${grid.cols}.csv`;
  let outPath;
  try {
    outPath = await save({ defaultPath, filters: [{ name: 'CSV (Excel)', extensions: ['csv'] }] });
  } catch (err) {
    setStatus(`Export failed: ${err}`, 'error');
    return;
  }
  if (!outPath) return;
  if (!/\.csv$/i.test(outPath)) outPath += '.csv';
  try {
    await invoke('cmd_export_map_csv', { outputPath: outPath, contents: buildCsv() });
    setStatus(`Map exported to ${outPath.split(/[\\/]/).pop()}`, 'ready');
  } catch (err) {
    setStatus(`Export failed: ${err}`, 'error');
  }
}

document.getElementById('btn-tbl-csv')?.addEventListener('click', exportCsv);

applyViewClasses();
