// Global keyboard shortcuts (Ctrl+F, Ctrl+G, Ctrl+S, Ctrl+Z, Ctrl+Y).

import { state } from './state.js';
import { isTextInput } from './utils.js';
import { ensurePaneVisible, openSidePanel } from './layout.js';
import { redoEdit, undoEdit } from './edits.js';

window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  // Home screen shown (files possibly still loaded behind it): these act on
  // the hidden workspace, e.g. Ctrl+Z would undo an edit out of sight.
  if (document.body.classList.contains('no-file')) return;
  const key = e.key.toLowerCase();

  if (key === 'z' || key === 'y') {
    // In a text field, leave the field's native undo.
    if (isTextInput(e.target) || !state.activeBytes.length) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redoEdit();
    else undoEdit();
  } else if (key === 'f') {
    e.preventDefault();
    openSidePanel('side-search');
    const findInp = document.getElementById('hex-find-input');
    findInp?.focus();
    findInp?.select();
  } else if (key === 'g') {
    e.preventDefault();
    ensurePaneVisible('pane-hex');
    const gotoInp = document.getElementById('hex-goto-input');
    gotoInp?.focus();
    gotoInp?.select();
  } else if (key === 's') {
    e.preventDefault();
    const saveBtn = document.getElementById('btn-hex-save');
    if (saveBtn && !saveBtn.disabled) {
      saveBtn.click();
    }
  }
});
