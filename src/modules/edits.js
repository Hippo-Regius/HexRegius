// Byte edits (single entry point), undo / redo.

import { state } from './state.js';
import { setCursorOffset } from './hex-view.js';
import { render2DView } from './view2d.js';
import { schedule3DRefresh } from './view3d.js';

/** Byte modified compared to the loaded / saved version? */
export function isEditedAt(off) {
  return off < state.activeBytes.length && state.activeBytes[off] !== state.originalActiveBytes[off];
}

/**
 * Bytes the views can show and the cursor can reach: when comparing, the
 * longer of File 1 / File 2 (the end of a longer File 1 is shown and counted
 * as differences, so it must be reachable). Edits stay within File 2: they
 * all go through editZone, which stops at its end.
 */
export function viewLength() {
  const len2 = state.activeBytes.length;
  return state.isSingleMode ? len2 : Math.max(state.baseBytes.length, len2);
}

/** Byte that differs between File 1 and File 2 (compare mode)? */
export function isDiffAt(off) {
  const len1 = state.baseBytes.length;
  const len2 = state.activeBytes.length;
  if (state.isSingleMode || off < 0 || off >= Math.max(len1, len2)) return false;
  return off >= len1 || off >= len2 || state.activeBytes[off] !== state.baseBytes[off];
}

/** Number of bytes of the edited buffer that differ from `reference`. */
export function countEdits(reference) {
  const cur = state.activeBytes;
  let n = 0;
  for (let i = 0; i < cur.length; i++) if (cur[i] !== reference[i]) n++;
  return n;
}

/**
 * Single entry point to modify a byte (edit, undo, redo, replace, fill,
 * paste). Keeps state.editedCount up to date.
 * Returns true if the byte changed.
 */
export function writeByte(off, val) {
  const old = state.activeBytes[off];
  if (old === val) return false;
  const orig = state.originalActiveBytes[off];
  state.editedCount += (val !== orig ? 1 : 0) - (old !== orig ? 1 : 0);
  state.activeBytes[off] = val;
  return true;
}

/**
 * Runs `write` (which changes bytes of [start, end) through writeByte) as a
 * single undo step. The step is a copy of the zone before and after, cut to
 * the bytes that changed: 2 bytes per byte whatever the operation (fill,
 * paste, replace all, project...), instead of one object per byte, which
 * took hundreds of MB on large zones.
 * Undo / redo restore the whole zone: the steps are undone in reverse order,
 * so the bytes of the zone that the step did not change hold the same value
 * before and after it. Returns the number of bytes changed.
 */
export function editZone(start, end, write) {
  const buf = state.activeBytes;
  const lo = Math.max(0, start);
  const hi = Math.min(buf.length, end);
  if (lo >= hi) return 0;
  const before = buf.slice(lo, hi);
  write();
  let first = -1;
  let last = -1;
  let changed = 0;
  for (let k = 0; k < before.length; k++) {
    if (buf[lo + k] !== before[k]) {
      if (first < 0) first = k;
      last = k;
      changed++;
    }
  }
  if (!changed) return 0;
  state.undoStack.push({
    off: lo + first,
    before: before.slice(first, last + 1),
    after: buf.slice(lo + first, lo + last + 1),
  });
  state.redoStack = [];
  updateEditBadges();
  return changed;
}

/** Writes a run of bytes as a single undo step. Returns the number of bytes changed. */
export function writeBytesBatch(startOff, values) {
  const end = Math.min(state.activeBytes.length, startOff + values.length);
  return editZone(startOff, end, () => {
    for (let off = Math.max(0, startOff); off < end; off++) writeByte(off, values[off - startOff]);
  });
}

/**
 * Writes scattered bytes ([{ off, val }]) as a single undo step (map table:
 * a selection of cells). Returns the number of bytes changed.
 */
export function writeBytesAt(writes) {
  const len = state.activeBytes.length;
  let lo = Infinity;
  let hi = -Infinity;
  for (const { off } of writes) {
    if (off < 0 || off >= len) continue;
    if (off < lo) lo = off;
    if (off > hi) hi = off;
  }
  if (lo > hi) return 0;
  return editZone(lo, hi + 1, () => {
    for (const { off, val } of writes) {
      if (off >= 0 && off < len) writeByte(off, val);
    }
  });
}

/** Edits one byte (hex editor typing) as an undo step. */
export function applyByteEdit(off, newVal) {
  writeBytesBatch(off, [newVal]);
}

export function updateEditBadges() {
  schedule3DRefresh();
  const count = state.editedCount;
  const dirty = document.getElementById('hex-dirty-badge');
  const edited = document.getElementById('hex-edited-badge');
  const saveBtn = document.getElementById('btn-hex-save');
  const undoBtn = document.getElementById('btn-hex-undo');
  const redoBtn = document.getElementById('btn-hex-redo');

  if (dirty) dirty.classList.toggle('hidden', count === 0);
  if (edited) {
    edited.classList.toggle('hidden', count === 0);
    edited.textContent = `${count} edited`;
  }
  if (saveBtn) saveBtn.disabled = count === 0;
  if (undoBtn) undoBtn.disabled = state.undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = state.redoStack.length === 0;
  // Shared signal: the bytes changed (map thumbnails: inspector.js, overview.js).
  window.dispatchEvent(new CustomEvent('hexregius:edited'));
}

export function undoEdit() {
  const step = state.undoStack.pop();
  if (!step) return;
  const { off, before } = step;
  for (let k = 0; k < before.length; k++) writeByte(off + k, before[k]);
  state.redoStack.push(step);
  updateEditBadges();
  setCursorOffset(off, true);
  render2DView();
}

export function redoEdit() {
  const step = state.redoStack.pop();
  if (!step) return;
  const { off, after } = step;
  for (let k = 0; k < after.length; k++) writeByte(off + k, after[k]);
  state.undoStack.push(step);
  updateEditBadges();
  setCursorOffset(off + after.length - 1, true);
  render2DView();
}

document.getElementById('btn-hex-undo')?.addEventListener('click', undoEdit);
document.getElementById('btn-hex-redo')?.addEventListener('click', redoEdit);
