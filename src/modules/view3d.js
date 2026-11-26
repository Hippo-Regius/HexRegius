// 3D map view: which zone is shown, following the cursor / diffs, toolbar.
// The Three.js scene (view3d-scene.js) is loaded on demand, the first time the
// 3D is drawn while its pane is visible: Three.js stays out of the main bundle.

import { state } from './state.js';
import { currentFormat, fmtHex, setStatus } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { isTableMode, renderMapTable } from './map-table.js';
import { refreshDefineButton } from './map-defs.js';

/** The loaded scene module (null until the first 3D drawing). */
let scene = null;
let sceneLoading = null;

function loadScene() {
  sceneLoading ||= import('./view3d-scene.js').then((m) => {
    scene = m;
    return m;
  });
  return sceneLoading;
}

export function start3DLoop() {
  scene?.start3DLoop();
}

export function stop3DLoop() {
  scene?.stop3DLoop();
}

export function clear3DGroup() {
  scene?.clear3DGroup();
}

export function render3DMap() {
  refreshDefineButton();
  // Table mode: same zone, shown as an editable grid (map-table.js).
  if (isTableMode()) {
    state.has3d = true;
    renderMapTable();
    return;
  }
  if (scene) {
    scene.draw3DMap();
    return;
  }
  // 3D pane hidden: nothing to load yet, the layout redraws it when shown.
  if (document.getElementById('pane-3d')?.classList.contains('hidden-pane')) {
    state.has3d = true;
    return;
  }
  loadScene()
    .then(() => {
      if (!isTableMode()) scene.draw3DMap();
    })
    .catch((err) => {
      sceneLoading = null;
      setStatus(`3D view failed to load: ${err}`, 'error');
    });
}

// Sync: the 3D follows the cursor (see follow3DToCursor) and shows the shared
// selection on every cursor move, wherever it comes from.
window.addEventListener('hexregius:cursor', () => {
  scene?.updateSelection3D();
  follow3DToCursor();
});

/**
 * Format of a map found by the engine (detected map or difference block):
 * 8-bit when it holds one byte per cell, else 16-bit in its byte order.
 */
function engineMapFormat(m) {
  if (m.length === m.rows * m.cols) return '8-bit';
  return `16-bit ${m.big_endian ? 'HiLo' : 'LoHi'}`;
}

/**
 * Shows an engine map in its own format: the 3D / table "Format" and the 2D
 * byte order. Read in another format (the 8-bit or float of an A2L map shown
 * before, the other byte order), its values were wrong, and the table wrote
 * them in that format.
 */
export function applyMapFormat(m) {
  const endian = m.big_endian ? 'HiLo' : 'LoHi';
  state.view2d.endian = endian;
  document.querySelectorAll('#endian-2d-group .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.endian === endian));
  const bitMode = document.getElementById('bit-mode');
  if (bitMode) bitMode.value = engineMapFormat(m);
}

export function schedule3DRefresh() {
  if (!state.has3d) return;
  const pane = document.getElementById('pane-3d');
  if (!pane || pane.classList.contains('hidden-pane')) return;
  clearTimeout(state.refresh3dTimer);
  state.refresh3dTimer = setTimeout(render3DMap, 120);
}

/**
 * Shows in 3D a window of about 256 values starting at `offset`
 * (same layout as the "Cursor" button). `prefix` is used for the badge label.
 */
function show3DWindowAt(offset, prefix) {
  const { step } = currentFormat();
  const targetCols = Math.max(2, Math.min(128, Number(document.getElementById('cols-input')?.value) || 16));
  const availSamples = Math.max(0, Math.floor((state.activeBytes.length - offset) / step));
  const desiredSamples = Math.min(256, availSamples);
  const effCols = Math.max(2, Math.min(targetCols, Math.floor((desiredSamples || 4) / 2)));
  const effRows = Math.max(2, Math.min(16, Math.floor((desiredSamples || 4) / effCols)));

  state.view3d = {
    offset,
    length: Math.max(4, desiredSamples) * step,
    cols: effCols,
    rows: effRows,
    label: `${prefix} ${fmtHex(offset)} • ${effRows}×${effCols}`,
  };
  document.getElementById('cols-input').value = String(effCols);
  render3DMap();
}

function inspectCursorIn3D() {
  if (!state.activeBytes.length) return;
  ensurePaneVisible('pane-3d');
  show3DWindowAt(state.cursorOffset, 'Cursor');
}

let follow3DTimer = null;

/**
 * The 3D follows the hex editor cursor (click, arrows, Page Up / Down):
 * 1. cursor already inside the zone shown in 3D: nothing moves;
 * 2. inside a detected map: its full grid;
 * 3. inside a difference block: like a click in the Diffs panel;
 * 4. otherwise: the zone around the cursor.
 * Short delay: holding an arrow key doesn't recompute the 3D on every key press.
 */
export function follow3DToCursor() {
  clearTimeout(follow3DTimer);
  follow3DTimer = setTimeout(() => {
    if (!state.activeBytes.length) return;
    const off = state.cursorOffset;
    const v = state.view3d;
    if (state.has3d && off >= v.offset && off < v.offset + v.length) return;

    const map = state.maps.find((m) => off >= m.offset && off < m.offset + m.length);
    if (map) {
      const cols = map.cols || 16;
      const rows = map.rows || Math.max(1, Math.floor(map.length / 32));
      state.view3d = { offset: map.offset, length: map.length, cols, rows, label: `${fmtHex(map.offset)} • ${rows}×${cols}` };
      const colsInput = document.getElementById('cols-input');
      if (colsInput) colsInput.value = String(cols);
      applyMapFormat(map);
      render3DMap();
      return;
    }

    const block = state.blocks.find((b) => off >= b.offset && off < b.offset + b.length);
    if (block) {
      follow3DToDiff(off, block);
      return;
    }
    show3DWindowAt(Math.max(0, off - 32) & ~1, 'Cursor');
  }, 150);
}

/**
 * The 3D follows a clicked difference (differences table, ◀ Diff / Diff ▶):
 * - block recognized as a map: its full grid;
 * - otherwise: the zone around the difference (a little before, for context).
 * The visible view doesn't change: if the 3D is visible, it updates.
 */
export function follow3DToDiff(offset, block = null) {
  if (!state.activeBytes.length) return;
  if (block?.is_map_candidate && block.cols >= 2 && block.rows >= 2) {
    state.view3d = {
      offset: block.offset,
      length: block.length,
      cols: block.cols,
      rows: block.rows,
      label: `Diff ${fmtHex(block.offset)} • ${block.rows}×${block.cols}`,
    };
    document.getElementById('cols-input').value = String(block.cols);
    applyMapFormat(block);
    render3DMap();
    return;
  }
  // Start aligned on 2 bytes so 16-bit values are not shifted.
  const start = Math.max(0, offset - 32) & ~1;
  show3DWindowAt(start, 'Diff');
}

document.getElementById('btn-sync-cursor-to-3d')?.addEventListener('click', inspectCursorIn3D);
document.getElementById('btn-inspect-cursor-3d')?.addEventListener('click', inspectCursorIn3D);
document.getElementById('z-mode')?.addEventListener('change', () => {
  state.userPicked3DZMode = true;
  render3DMap();
});
['bit-mode', 'cols-input'].forEach((id) =>
  document.getElementById(id)?.addEventListener('change', render3DMap)
);
['opt-wire', 'opt-diffpts', 'opt-values'].forEach((id) =>
  document.getElementById(id)?.addEventListener('change', render3DMap)
);
document.getElementById('z-scale')?.addEventListener('input', () => {
  clearTimeout(state.zScaleTimer);
  state.zScaleTimer = setTimeout(render3DMap, 40);
});
document.getElementById('btn-reset-3d')?.addEventListener('click', () => scene?.fitCamera3D());
