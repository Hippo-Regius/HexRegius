// Raccourcis clavier globaux (Ctrl+F, Ctrl+G, Ctrl+S, Ctrl+Z, Ctrl+Y).

import { state } from './state.js';
import { isTextInput } from './utils.js';
import { ensurePaneVisible } from './layout.js';
import { redoEdit, undoEdit } from './edits.js';

window.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const key = e.key.toLowerCase();

  if (key === 'z' || key === 'y') {
    // Dans un champ texte, on laisse l'annulation native du champ.
    if (isTextInput(e.target) || !state.activeBytes.length) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redoEdit();
    else undoEdit();
  } else if (key === 'f') {
    e.preventDefault();
    ensurePaneVisible('pane-hex');
    const drawer = document.getElementById('hex-tools-drawer');
    drawer?.classList.remove('hidden');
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
