// Sync with the Rust buffer and protection of unsaved edits.

import { invoke } from '@tauri-apps/api/core';
import { ask } from '@tauri-apps/plugin-dialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { state } from './state.js';

// ----------------------------------------------------------------------------
// Sync with the Rust buffer.
// The UI (state.activeBytes) is the single source of truth: edit, undo/redo,
// replace and fill only happen here. The full buffer is sent to Rust right
// before the operations that read it (re-analysis, export, apply, A2L).
// Save sends its own snapshot with the path (cmd_save_edited_file).
// ----------------------------------------------------------------------------
export async function pushBufferToRust() {
  if (!state.activeBytes.length) return;
  await invoke('cmd_sync_target_buffer', state.activeBytes);
}

export async function confirmDiscardEdits() {
  if (state.editedCount === 0) return true;
  const question = `${state.editedCount} edited byte(s) are not saved and will be lost. Continue?`;
  try {
    return await ask(question, { title: 'Unsaved changes', kind: 'warning' });
  } catch {
    // Dialog unavailable: the webview's own confirm box. Never discard the
    // edits without an answer (they can still be saved, then the window closed).
    try {
      return window.confirm(question);
    } catch {
      return false;
    }
  }
}

// Closing the window: same confirmation as when switching files.
getCurrentWindow()
  .onCloseRequested(async (event) => {
    if (!(await confirmDiscardEdits())) event.preventDefault();
  })
  .catch((err) => console.error('Close handler registration failed:', err));
