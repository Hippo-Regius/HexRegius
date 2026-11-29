// Workspace layout:
// - icon rail on the left: each button opens / closes its panel (one at a time);
// - 4 layouts to choose from (selector to the right of the tabs):
//     tabs   : one view at a time (Hex / 2D / 3D tabs);
//     side   : Hex + 2D or Hex + 3D side by side;
//     bottom : Hex or 3D on top, 2D at the bottom across the full window width;
//     full   : Hex + 3D on top, 2D at the bottom across the full width;
//   the borders between zones can be dragged with the mouse (Split.js);
// - small ⚙ menus (popovers) in the 2D / 3D toolbars;
// - the Overview page (overview.js) takes the whole work area (views, rail
//   and side panel) while it is shown: opened with each new file and by its
//   tab, left by any view tab, map or difference picked.
// The chosen layout is remembered from one session to the next (not the
// Overview, which is per file).

import Split from 'split.js';
import { state } from './state.js';
import { renderHexViewport } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { render3DMap, start3DLoop, stop3DLoop } from './view3d.js';

const VIEW_IDS = ['pane-hex', 'pane-2d', 'pane-3d'];
const MODES = ['tabs', 'side', 'bottom', 'full'];
const LAYOUT_KEY = 'hexregius.layout';

// Default layout version: when it changes, saved layouts switch once to the
// new default layout.
const LAYOUT_VERSION = 2;

const layout = {
  v: LAYOUT_VERSION,
  // Default: Hex on top, 2D curve at the bottom, list on the left (the 3D opens
  // when a map is chosen).
  mode: 'bottom',
  view: 'pane-hex', // active tab (tabs / side layouts)
  secondary: 'pane-2d', // view next to Hex (side layout)
  topView: 'pane-hex', // top view (bottom layout): Hex or 3D
  drawerOpen: true,
  side: 'side-maps', // side panel content
  sizesSide: [55, 45], // widths Hex | 2D-3D (side)
  sizesFull: [55, 45], // widths Hex | 3D (full)
  sizesDock: [66, 34], // heights top | 2D at the bottom (bottom / full)
  drawerWidth: 330, // side panel width (draggable edge)
};

const DRAWER_MIN = 260;
const DRAWER_MAX = 560;

try {
  const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
  // Old format: { split: true, splitSizes } -> "side" layout.
  if (saved.split && !saved.mode) saved.mode = 'side';
  if (Array.isArray(saved.splitSizes) && !saved.sizesSide) saved.sizesSide = saved.splitSizes;
  delete saved.split;
  delete saved.splitSizes;
  if (saved.v !== LAYOUT_VERSION) {
    // Old default layout: keep the sizes, not the layout.
    for (const k of ['mode', 'view', 'topView', 'drawerOpen', 'side']) delete saved[k];
    saved.v = LAYOUT_VERSION;
  }
  Object.assign(layout, saved);
} catch {
  /* default layout */
}
if (!MODES.includes(layout.mode)) layout.mode = 'bottom';
if (!VIEW_IDS.includes(layout.view)) layout.view = 'pane-hex';
if (!['pane-2d', 'pane-3d'].includes(layout.secondary)) layout.secondary = 'pane-2d';
if (!['pane-hex', 'pane-3d'].includes(layout.topView)) layout.topView = 'pane-hex';

function saveLayout() {
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
  } catch {
    /* storage unavailable: the layout simply won't be remembered */
  }
}

let overviewOn = false; // Overview page shown instead of the views
let hSplit = null; // border between the two top views
let vSplit = null; // border between the top and the 2D at the bottom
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

/** Views visible for the current layout. */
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
      // flex-basis instead of width / height: the zones are flex items.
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

/** Applies the current layout (views, panel, tabs, borders, 3D loop). */
export function rebuildFluidSplit() {
  hSplit?.destroy();
  vSplit?.destroy();
  hSplit = vSplit = null;

  // Overview: replaces the views (and the 2D at the bottom) while it is shown.
  document.getElementById('overview')?.classList.toggle('hidden', !overviewOn);
  document.getElementById('split-root')?.classList.toggle('hidden', overviewOn);
  document.getElementById('stage-column')?.classList.toggle('overview-on', overviewOn);
  // Full width: the rail and the side panel are hidden while it is shown
  // (their state is kept and comes back with the views).
  document.getElementById('workspace')?.classList.toggle('overview-on', overviewOn);
  document.getElementById('tab-overview')?.classList.toggle('active', overviewOn);

  const shown = overviewOn ? [] : visibleViews();
  VIEW_IDS.forEach((id) => document.getElementById(id)?.classList.toggle('hidden-pane', !shown.includes(id)));

  // The 2D view moves: into the top row, or at the bottom across the full width.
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

  // Border between the two top views (side / full).
  const top = shown.filter((id) => !(docked && id === 'pane-2d'));
  views?.classList.toggle('is-split', top.length === 2);
  if (top.length === 2) {
    const key = layout.mode === 'full' ? 'sizesFull' : 'sizesSide';
    hSplit = makeSplit(top.map((id) => `#${id}`), layout[key], 'horizontal', 280, (sz) => (layout[key] = sz));
  }
  // Border between the top and the 2D at the bottom (bottom / full). The 2D spans
  // the full width of the work area; the sidebar keeps the full height.
  if (docked && !overviewOn) {
    vSplit = makeSplit(['#stage', '#dock-bottom'], layout.sizesDock, 'vertical', [220, 230], (sz) => (layout.sizesDock = sz));
  }

  // Tabs and layout selector. "Full" shows every view at once: only the
  // Overview tab stays, plus the view tabs to leave the Overview.
  const activeTab = overviewOn ? null : layout.mode === 'bottom' ? layout.topView : layout.view;
  document.querySelectorAll('.view-tab[data-view]').forEach((tab) => {
    const id = tab.dataset.view;
    const full = layout.mode === 'full' && !overviewOn;
    tab.classList.toggle('hidden', full || (layout.mode === 'bottom' && id === 'pane-2d' && !overviewOn));
    tab.classList.toggle('active', id === activeTab);
    tab.classList.toggle('also-shown', layout.mode === 'side' && id !== activeTab && shown.includes(id));
  });
  document.querySelectorAll('.layout-btn').forEach((b) => b.classList.toggle('active', b.dataset.layout === layout.mode));

  // Side panel (remembered width, draggable edge visible when it is open)
  applyDrawerWidth();
  document.getElementById('pane-sidebar')?.classList.toggle('open', layout.drawerOpen);
  document.getElementById('drawer-resizer')?.classList.toggle('hidden', !layout.drawerOpen);
  document.querySelectorAll('.side-pane').forEach((p) => p.classList.toggle('active', p.id === layout.side));
  document.querySelectorAll('.side-tab-btn').forEach((b) => {
    b.classList.toggle('active', layout.drawerOpen && b.dataset.side === layout.side);
  });

  // 3D render loop: only while the 3D view is visible.
  if (shown.includes('pane-3d')) {
    start3DLoop();
    if (state.has3d) setTimeout(render3DMap, 60);
  } else {
    stop3DLoop();
  }

  saveLayout();
  notifyCanvasResize();
}

/** Switches layout ('tabs' | 'side' | 'bottom' | 'full'). */
export function setLayoutMode(mode) {
  if (!MODES.includes(mode)) return;
  layout.mode = mode;
  if (mode === 'side' && layout.view !== 'pane-hex') layout.secondary = layout.view;
  if (mode === 'bottom') layout.topView = layout.view === 'pane-3d' ? 'pane-3d' : 'pane-hex';
  rebuildFluidSplit();
}

/** Shows or hides the Overview page (in place of the views). */
export function setOverview(on) {
  overviewOn = !!on;
  rebuildFluidSplit();
}

export function isOverviewShown() {
  return overviewOn;
}

/** Shows a view (tab), according to the current layout. Leaves the Overview. */
export function showView(viewId) {
  if (!VIEW_IDS.includes(viewId)) return;
  const leaving = overviewOn;
  overviewOn = false;
  // Full: every view is already visible; 2D at the bottom: always visible.
  if (layout.mode === 'full' || (layout.mode === 'bottom' && viewId === 'pane-2d')) {
    if (leaving) rebuildFluidSplit();
    return;
  }
  if (layout.mode === 'bottom') {
    layout.topView = viewId;
  } else {
    layout.view = viewId;
    if (viewId !== 'pane-hex') layout.secondary = viewId;
  }
  rebuildFluidSplit();
}

/**
 * Compatibility with the rest of the code:
 * - 'pane-sidebar' opens the side panel;
 * - 'pane-hex' / 'pane-2d' / 'pane-3d' show the view if it is not already visible.
 */
export function ensurePaneVisible(paneId) {
  if (paneId === 'pane-sidebar') {
    if (!layout.drawerOpen) {
      layout.drawerOpen = true;
      rebuildFluidSplit();
    }
    return;
  }
  if (!overviewOn && visibleViews().includes(paneId)) return;
  showView(paneId);
}

/** Opens the side panel on a given content (e.g. 'side-ecu'). */
export function openSidePanel(sideId) {
  layout.side = sideId;
  layout.drawerOpen = true;
  rebuildFluidSplit();
}

/** Rail button: opens this content, or closes the panel if it is already shown. */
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

document.querySelectorAll('.view-tab[data-view]').forEach((tab) => {
  tab.addEventListener('click', () => showView(tab.dataset.view));
});
document.getElementById('tab-overview')?.addEventListener('click', () => setOverview(true));

document.querySelectorAll('.layout-btn').forEach((btn) => {
  btn.addEventListener('click', () => setLayoutMode(btn.dataset.layout));
});

// --- Side panel width (draggable edge, as in VS Code) ---------------------------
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

// Double-click on the edge: default width.
resizer?.addEventListener('dblclick', () => {
  layout.drawerWidth = 330;
  applyDrawerWidth();
  saveLayout();
  notifyCanvasResize();
});

// The panel opening / closing or the window being resized: redraw.
if (typeof ResizeObserver !== 'undefined') {
  const observer = new ResizeObserver(() => notifyCanvasResize());
  ['split-root', 'dock-bottom'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) observer.observe(el);
  });
}

// Rail counters: hidden when they are 0 (less visual noise).
document.querySelectorAll('.rail-btn .badge').forEach((badge) => {
  const sync = () => badge.toggleAttribute('data-zero', badge.textContent.trim() === '0');
  sync();
  new MutationObserver(sync).observe(badge, { childList: true, characterData: true, subtree: true });
});

// --- Popovers (⚙ menus) -------------------------------------------------------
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
