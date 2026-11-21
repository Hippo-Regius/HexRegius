// Synchronisation avec le buffer Rust et protection des modifications non enregistrees.

import { invoke } from '@tauri-apps/api/core';
import { ask } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { state } from './state.js';

// ----------------------------------------------------------------------------
// Synchronisation avec le buffer Rust.
// L'interface (state.activeBytes) est la seule source de verite : edition,
// annuler/retablir, remplacer et remplir se font uniquement ici. Le buffer
// complet est envoye au Rust juste avant les operations qui le lisent
// (sauvegarde, re-analyse, export).
// ----------------------------------------------------------------------------
export async function pushBufferToRust() {
  if (!state.activeBytes.length) return;
  await invoke('cmd_sync_target_buffer', state.activeBytes);
}

export async function confirmDiscardEdits() {
  if (state.editedCount === 0) return true;
  try {
    return await ask(`${state.editedCount} edited byte(s) are not saved and will be lost. Continue?`, {
      title: 'Unsaved changes',
      kind: 'warning',
    });
  } catch {
    return true;
  }
}

// Fermeture de la fenetre : meme confirmation que lors d'un changement de fichier.
getCurrentWindow()
  .onCloseRequested(async (event) => {
    if (!(await confirmDiscardEdits())) event.preventDefault();
  })
  .catch((err) => console.error('Close handler registration failed:', err));
