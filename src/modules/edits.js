// Byte edits (single entry point), undo / redo.

import { state } from './state.js';
import { setCursorOffset } from './hex-view.js';
import { render2DView } from './view2d.js';
import { schedule3DRefresh } from './view3d.js';

/** Byte modified compared to the loaded / saved version? */
export function isEditedAt(off) {
  return off < state.activeBytes.length && state.activeBytes[off] !== state.originalActiveBytes[off];
}

/** Byte that differs between File 1 and File 2 (compare mode)? */
export function isDiffAt(off) {
  const len1 = state.baseBytes.length;
  const len2 = state.activeBytes.length;
  if (state.isSingleMode || off < 0 || off >= Math.max(len1, len2)) return false;
  return off >= len1 || off >= len2 || state.activeBytes[off] !== state.baseBytes[off];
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

/** Writes a run of bytes as a single undo step. Returns the batch. */
export function writeBytesBatch(startOff, values) {
  const batch = [];
  for (let j = 0; j < values.length; j++) {
    const off = startOff + j;
    if (off >= state.activeBytes.length) break;
    const oldVal = state.activeBytes[off];
    if (writeByte(off, values[j])) batch.push({ off, oldVal, newVal: values[j] });
  }
  if (batch.length) {
    state.undoStack.push(batch);
    state.redoStack = [];
    updateEditBadges();
  }
  return batch;
}

/**
 * Writes scattered bytes ([{ off, val }]) as a single undo step
 * (map table: a selection of cells). Returns the batch.
 */
export function writeBytesAt(writes) {
  const batch = [];
  for (const { off, val } of writes) {
    if (off < 0 || off >= state.activeBytes.length) continue;
    const oldVal = state.activeBytes[off];
    if (writeByte(off, val)) batch.push({ off, oldVal, newVal: val });
  }
  if (batch.length) {
    state.undoStack.push(batch);
    state.redoStack = [];
    updateEditBadges();
  }
  return batch;
}

export function applyByteEdit(off, newVal, recordUndo = true) {
  const oldVal = state.activeBytes[off];
  if (!writeByte(off, newVal)) return;
  if (recordUndo) {
    state.undoStack.push([{ off, oldVal, newVal }]);
    state.redoStack = [];
  }
  updateEditBadges();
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
}

export function undoEdit() {
  const batch = state.undoStack.pop();
  if (!batch) return;
  for (let i = batch.length - 1; i >= 0; i--) {
    writeByte(batch[i].off, batch[i].oldVal);
  }
  state.redoStack.push(batch);
  updateEditBadges();
  setCursorOffset(batch[0].off, true);
  render2DView();
}

export function redoEdit() {
  const batch = state.redoStack.pop();
  if (!batch) return;
  for (const { off, newVal } of batch) {
    writeByte(off, newVal);
  }
  state.undoStack.push(batch);
  updateEditBadges();
  setCursorOffset(batch[batch.length - 1].off, true);
  render2DView();
}

document.getElementById('btn-hex-undo')?.addEventListener('click', undoEdit);
document.getElementById('btn-hex-redo')?.addEventListener('click', redoEdit);
