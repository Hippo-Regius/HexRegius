// Built-in title bar: the window no longer has a Windows frame (decorations: false
// in tauri.conf.json). The top strip is the drag handle (data-tauri-drag-region:
// drag = move, double-click = maximize) and holds the minimize / maximize /
// close buttons. Close goes through onCloseRequested (confirmation of unsaved
// edits, see session.js).

import { getCurrentWindow } from '@tauri-apps/api/window';

const win = getCurrentWindow();
const maxBtn = document.getElementById('win-maximize');

async function syncMaximized() {
  try {
    const maximized = await win.isMaximized();
    document.body.classList.toggle('win-maximized', maximized);
    maxBtn?.setAttribute('title', maximized ? 'Restore' : 'Maximize');
  } catch {
    /* outside Tauri */
  }
}

document.getElementById('win-minimize')?.addEventListener('click', () => win.minimize());
maxBtn?.addEventListener('click', () => win.toggleMaximize());
document.getElementById('win-close')?.addEventListener('click', () => win.close());

win.onResized(syncMaximized).catch(() => {});
syncMaximized();
