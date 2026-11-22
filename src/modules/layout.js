// Disposition de l'espace de travail :
// - rail d'icones a gauche : chaque bouton ouvre / ferme son volet (un seul a la fois) ;
// - 4 dispositions au choix (selecteur a droite des onglets) :
//     tabs   : une vue a la fois (onglets Hex / 2D / 3D) ;
//     side   : Hex + 2D ou Hex + 3D cote a cote ;
//     bottom : Hex ou 3D en haut, 2D en bas sur toute la largeur de la fenetre ;
//     full   : Hex + 3D en haut, 2D en bas sur toute la largeur ;
//   les bordures entre zones se deplacent a la souris (Split.js) ;
// - petits menus ⚙ (popovers) des barres d'outils 2D / 3D.
// La disposition choisie est memorisee d'une session a l'autre.

import Split from 'split.js';
import { state } from './state.js';
import { renderHexViewport } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { render3DMap, start3DLoop, stop3DLoop } from './view3d.js';

const VIEW_IDS = ['pane-hex', 'pane-2d', 'pane-3d'];
const MODES = ['tabs', 'side', 'bottom', 'full'];
const LAYOUT_KEY = 'hexregius.layout';

// Version de la disposition par defaut : quand elle change, les dispositions
// memorisees reprennent une fois la nouvelle disposition par defaut.
const LAYOUT_VERSION = 2;

const layout = {
  v: LAYOUT_VERSION,
  // Par defaut : Hex en haut, courbe 2D en bas, liste a gauche (la 3D s'ouvre
  // quand on choisit une carto).
  mode: 'bottom',
  view: 'pane-hex', // onglet actif (dispositions tabs / side)
  secondary: 'pane-2d', // vue a cote du Hex (disposition side)
  topView: 'pane-hex', // vue du haut (disposition bottom) : Hex ou 3D
  drawerOpen: true,
  side: 'side-maps', // contenu du volet lateral
  sizesSide: [55, 45], // largeurs Hex | 2D-3D (side)
  sizesFull: [55, 45], // largeurs Hex | 3D (full)
  sizesDock: [66, 34], // hauteurs haut | 2D en bas (bottom / full)
  drawerWidth: 330, // largeur du volet lateral (bord deplacable)
};

const DRAWER_MIN = 260;
const DRAWER_MAX = 560;

try {
  const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
  // Ancien format : { split: true, splitSizes } -> disposition "side".
  if (saved.split && !saved.mode) saved.mode = 'side';
  if (Array.isArray(saved.splitSizes) && !saved.sizesSide) saved.sizesSide = saved.splitSizes;
  delete saved.split;
  delete saved.splitSizes;
  if (saved.v !== LAYOUT_VERSION) {
    // Ancienne disposition par defaut : on garde les tailles, pas la disposition.
    for (const k of ['mode', 'view', 'topView', 'drawerOpen', 'side']) delete saved[k];
    saved.v = LAYOUT_VERSION;
  }
  Object.assign(layout, saved);
} catch {
  /* disposition par defaut */
}
if (!MODES.includes(layout.mode)) layout.mode = 'bottom';
if (!VIEW_IDS.includes(layout.view)) layout.view = 'pane-hex';
if (!['pane-2d', 'pane-3d'].includes(layout.secondary)) layout.secondary = 'pane-2d';
if (!['pane-hex', 'pane-3d'].includes(layout.topView)) layout.topView = 'pane-hex';

function saveLayout() {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* stockage indisponible : la disposition ne sera simplement pas memorisee */
  }
}

let hSplit = null; // bordure entre les deux vues du haut
let vSplit = null; // bordure entre le haut et la 2D en bas
let resizeRaf = null;

function notifyCanvasResize() {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
    renderHexViewport();
    render2DView();
    render2DMinimap();
  });
}

const is2DDocked = () => layout.mode === 'bottom' || layout.mode === 'full';

/** Vues visibles selon la disposition. */
function visibleViews() {
  switch (layout.mode) {
    case 'side':
      return ['pane-hex', layout.secondary];
    case 'bottom':
      return [layout.topView, 'pane-2d'];
    case 'full':
      return ['pane-hex', 'pane-3d', 'pane-2d'];
    default:
      return [layout.view];
  }
}

function makeSplit(selectors, sizes, direction, minSize, onSizes) {
  try {
    return Split(selectors, {
      sizes,
      minSize,
      direction,
      gutterSize: 8,
      snapOffset: 0,
      // flex-basis au lieu de width / height : les zones sont des elements flex.
      elementStyle: (dim, size, gutterSize) => ({ 'flex-basis': `calc(${size}% - ${gutterSize}px)` }),
      gutterStyle: (dim, gutterSize) => ({ 'flex-basis': `${gutterSize}px` }),
      onDrag: notifyCanvasResize,
      onDragEnd: (newSizes) => {
        onSizes(newSizes);
        saveLayout();
        notifyCanvasResize();
      },
    });
  } catch (err) {
    console.error('Split.js error:', err);
    return null;
  }
}

/** Applique la disposition courante (vues, volet, onglets, bordures, boucle 3D). */
export function rebuildFluidSplit() {
  hSplit?.destroy();
  vSplit?.destroy();
  hSplit = vSplit = null;

  const shown = visibleViews();
  VIEW_IDS.forEach((id) => document.getElementById(id)?.classList.toggle('hidden-pane', !shown.includes(id)));

  // La vue 2D change de place : dans la rangee du haut, ou en bas sur toute la largeur.
  const views = document.getElementById('split-root');
  const dock = document.getElementById('dock-bottom');
  const pane2d = document.getElementById('pane-2d');
  const pane3d = document.getElementById('pane-3d');
  const docked = is2DDocked();
  if (pane2d && dock && views) {
    if (docked && pane2d.parentElement !== dock) dock.appendChild(pane2d);
    if (!docked && pane2d.parentElement !== views) views.insertBefore(pane2d, pane3d);
  }
  dock?.classList.toggle('hidden', !docked);
  document.getElementById('stage-column')?.classList.toggle('is-docked', docked);

  // Bordure entre les deux vues du haut (side / full).
  const top = shown.filter((id) => !(docked && id === 'pane-2d'));
  views?.classList.toggle('is-split', top.length === 2);
  if (top.length === 2) {
    const key = layout.mode === 'full' ? 'sizesFull' : 'sizesSide';
    hSplit = makeSplit(top.map((id) => `#${id}`), layout[key], 'horizontal', 280, (sz) => (layout[key] = sz));
  }
  // Bordure entre le haut et la 2D en bas (bottom / full). La 2D occupe toute la
  // largeur de la zone de travail ; la barre laterale garde toute la hauteur.
  if (docked) {
    vSplit = makeSplit(['#stage', '#dock-bottom'], layout.sizesDock, 'vertical', [220, 230], (sz) => (layout.sizesDock = sz));
  }

  // Onglets et selecteur de disposition
  document.querySelector('.view-tab-group')?.classList.toggle('hidden', layout.mode === 'full');
  const activeTab = layout.mode === 'bottom' ? layout.topView : layout.view;
  document.querySelectorAll('.view-tab').forEach((tab) => {
    const id = tab.dataset.view;
    tab.classList.toggle('hidden', layout.mode === 'bottom' && id === 'pane-2d');
    tab.classList.toggle('active', id === activeTab);
    tab.classList.toggle('also-shown', layout.mode === 'side' && id !== activeTab && shown.includes(id));
  });
  document.querySelectorAll('.layout-btn').forEach((b) => b.classList.toggle('active', b.dataset.layout === layout.mode));

  // Volet lateral (largeur memorisee, bord deplacable visible quand il est ouvert)
  applyDrawerWidth();
  document.getElementById('pane-sidebar')?.classList.toggle('open', layout.drawerOpen);
  document.getElementById('drawer-resizer')?.classList.toggle('hidden', !layout.drawerOpen);
  document.querySelectorAll('.side-pane').forEach((p) => p.classList.toggle('active', p.id === layout.side));
  document.querySelectorAll('.side-tab-btn').forEach((b) => {
    b.classList.toggle('active', layout.drawerOpen && b.dataset.side === layout.side);
  });

  // Boucle de rendu 3D : uniquement quand la vue 3D est affichee.
  if (shown.includes('pane-3d')) {
    start3DLoop();
    if (state.has3d) setTimeout(render3DMap, 60);
  } else {
    stop3DLoop();
  }

  saveLayout();
  notifyCanvasResize();
}

/** Change de disposition ('tabs' | 'side' | 'bottom' | 'full'). */
export function setLayoutMode(mode) {
  if (!MODES.includes(mode)) return;
  layout.mode = mode;
  if (mode === 'side' && layout.view !== 'pane-hex') layout.secondary = layout.view;
  if (mode === 'bottom') layout.topView = layout.view === 'pane-3d' ? 'pane-3d' : 'pane-hex';
  rebuildFluidSplit();
}

/** Affiche une vue (onglet), selon la disposition courante. */
export function showView(viewId) {
  if (!VIEW_IDS.includes(viewId)) return;
  if (layout.mode === 'full') return; // tout est deja visible
  if (layout.mode === 'bottom') {
    if (viewId === 'pane-2d') return; // la 2D est toujours en bas
    layout.topView = viewId;
  } else {
    layout.view = viewId;
    if (viewId !== 'pane-hex') layout.secondary = viewId;
  }
  rebuildFluidSplit();
}

/**
 * Compatibilite avec le reste du code :
 * - 'pane-sidebar' ouvre le volet lateral ;
 * - 'pane-hex' / 'pane-2d' / 'pane-3d' affichent la vue si elle n'est pas deja visible.
 */
export function ensurePaneVisible(paneId) {
  if (paneId === 'pane-sidebar') {
    if (!layout.drawerOpen) {
      layout.drawerOpen = true;
      rebuildFluidSplit();
    }
    return;
  }
  if (visibleViews().includes(paneId)) return;
  showView(paneId);
}

/** Ouvre le volet lateral sur un contenu precis (ex. 'side-ecu'). */
export function openSidePanel(sideId) {
  layout.side = sideId;
  layout.drawerOpen = true;
  rebuildFluidSplit();
}

/** Bouton du rail : ouvre ce contenu, ou referme le volet s'il est deja affiche. */
export function toggleSidePanel(sideId) {
  if (layout.drawerOpen && layout.side === sideId) layout.drawerOpen = false;
  else {
    layout.side = sideId;
    layout.drawerOpen = true;
  }
  rebuildFluidSplit();
}

document.querySelectorAll('.side-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => toggleSidePanel(btn.dataset.side));
});

document.querySelectorAll('.view-tab').forEach((tab) => {
  tab.addEventListener('click', () => showView(tab.dataset.view));
});

document.querySelectorAll('.layout-btn').forEach((btn) => {
  btn.addEventListener('click', () => setLayoutMode(btn.dataset.layout));
});

// --- Largeur du volet lateral (bord deplacable, comme dans VS Code) -------------
function applyDrawerWidth() {
  layout.drawerWidth = Math.max(DRAWER_MIN, Math.min(DRAWER_MAX, Number(layout.drawerWidth) || 330));
  document.getElementById('workspace')?.style.setProperty('--drawer-w', `${layout.drawerWidth}px`);
}

const resizer = document.getElementById('drawer-resizer');
resizer?.addEventListener('mousedown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  const drawer = document.getElementById('pane-sidebar');
  const workspace = document.getElementById('workspace');
  const startX = e.clientX;
  const startW = drawer?.getBoundingClientRect().width || layout.drawerWidth;
  workspace?.classList.add('resizing');

  const onMove = (ev) => {
    layout.drawerWidth = startW + (ev.clientX - startX);
    applyDrawerWidth();
    notifyCanvasResize();
  };
  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    workspace?.classList.remove('resizing');
    saveLayout();
    notifyCanvasResize();
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
});

// Double-clic sur le bord : largeur par defaut.
resizer?.addEventListener('dblclick', () => {
  layout.drawerWidth = 330;
  applyDrawerWidth();
  saveLayout();
  notifyCanvasResize();
});

// Le volet qui s'ouvre / se ferme ou la fenetre qui change de taille : on redessine.
if (typeof ResizeObserver !== 'undefined') {
  const observer = new ResizeObserver(() => notifyCanvasResize());
  ['split-root', 'dock-bottom'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) observer.observe(el);
  });
}

// Compteurs du rail : caches quand ils valent 0 (moins de bruit visuel).
document.querySelectorAll('.rail-btn .badge').forEach((badge) => {
  const sync = () => badge.toggleAttribute('data-zero', badge.textContent.trim() === '0');
  sync();
  new MutationObserver(sync).observe(badge, { childList: true, characterData: true, subtree: true });
});

// --- Popovers (menus ⚙) -------------------------------------------------------
function closePopovers(except = null) {
  document.querySelectorAll('.popover').forEach((p) => {
    if (p !== except) p.classList.add('hidden');
  });
  document.querySelectorAll('[data-popover-toggle]').forEach((b) => {
    const pop = document.getElementById(b.dataset.popoverToggle);
    b.classList.toggle('active', !!pop && pop === except && !pop.classList.contains('hidden'));
  });
}

document.querySelectorAll('[data-popover-toggle]').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = document.getElementById(btn.dataset.popoverToggle);
    if (!pop) return;
    pop.classList.toggle('hidden');
    closePopovers(pop);
  });
});

document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('.popover-anchor')) closePopovers();
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closePopovers();
});
