// Barre de titre integree : la fenetre n'a plus de cadre Windows (decorations: false
// dans tauri.conf.json). Le bandeau du haut sert de poignee (data-tauri-drag-region :
// glisser = deplacer, double-clic = agrandir) et porte les boutons reduire /
// agrandir / fermer. Fermer passe par onCloseRequested (confirmation des
// modifications non enregistrees, voir session.js).

import { getCurrentWindow } from '@tauri-apps/api/window';

const win = getCurrentWindow();
const maxBtn = document.getElementById('win-maximize');

async function syncMaximized() {
  try {
    const maximized = await win.isMaximized();
    document.body.classList.toggle('win-maximized', maximized);
    maxBtn?.setAttribute('title', maximized ? 'Restore' : 'Maximize');
  } catch {
    /* hors Tauri */
  }
}

document.getElementById('win-minimize')?.addEventListener('click', () => win.minimize());
maxBtn?.addEventListener('click', () => win.toggleMaximize());
document.getElementById('win-close')?.addEventListener('click', () => win.close());

win.onResized(syncMaximized).catch(() => {});
syncMaximized();
