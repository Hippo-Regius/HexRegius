// Panneaux redimensionnables (Split.js), agrandissement, onglets de la barre laterale.

import Split from 'split.js';
import { state } from './state.js';
import { renderHexViewport } from './hex-view.js';
import { render2DMinimap, render2DView } from './view2d.js';
import { render3DMap, start3DLoop, stop3DLoop } from './view3d.js';

const PANE_ORDER = ['pane-sidebar', 'pane-hex', 'pane-2d', 'pane-3d'];
const DEFAULT_WEIGHTS = {
  'pane-sidebar': 20,
  'pane-hex': 44,
  'pane-2d': 36,
  'pane-3d': 30,
};

let splitInstance = null;
let maximizedPaneId = null;
let preMaximizeVisiblePanes = null;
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

export function rebuildFluidSplit(customSizes = null) {
  if (splitInstance) {
    splitInstance.destroy();
    splitInstance = null;
  }

  const visibleIds = PANE_ORDER.filter((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden-pane');
  });

  document.querySelectorAll('.pane-toggle-btn').forEach((btn) => {
    const target = btn.dataset.pane;
    btn.classList.toggle('active', visibleIds.includes(target));
  });

  if (visibleIds.length === 0) {
    document.getElementById('pane-hex')?.classList.remove('hidden-pane');
    rebuildFluidSplit();
    return;
  }

  if (visibleIds.length === 1) {
    const singleEl = document.getElementById(visibleIds[0]);
    if (singleEl) singleEl.style.width = '100%';
    notifyCanvasResize();
    return;
  }

  const rawWeights = customSizes || visibleIds.map((id) => DEFAULT_WEIGHTS[id] || 25);
  const sum = rawWeights.reduce((a, b) => a + b, 0);
  const normalizedSizes = rawWeights.map((w) => (w / sum) * 100);

  try {
    splitInstance = Split(
      visibleIds.map((id) => `#${id}`),
      {
        sizes: normalizedSizes,
        minSize: visibleIds.map((id) => (id === 'pane-sidebar' ? 200 : 260)),
        gutterSize: 10,
        snapOffset: 0,
        dragInterval: 1,
        onDrag: () => notifyCanvasResize(),
        onDragEnd: () => notifyCanvasResize(),
      }
    );
  } catch (splitErr) {
    console.error('Split.js error:', splitErr);
    visibleIds.forEach((id, idx) => {
      const el = document.getElementById(id);
      if (el) el.style.width = `${normalizedSizes[idx]}%`;
    });
  }

  notifyCanvasResize();
}

export function ensurePaneVisible(paneId) {
  const el = document.getElementById(paneId);
  if (!el) return;
  if (maximizedPaneId && maximizedPaneId !== paneId) {
    maximizedPaneId = null;
    preMaximizeVisiblePanes = null;
    document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
  }
  if (el.classList.contains('hidden-pane')) {
    el.classList.remove('hidden-pane');
    rebuildFluidSplit();
    if (paneId === 'pane-3d') {
      start3DLoop();
      if (state.has3d) setTimeout(render3DMap, 60);
    }
  }
}

document.querySelectorAll('.pane-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    maximizedPaneId = null;
    preMaximizeVisiblePanes = null;
    document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));

    const paneId = btn.dataset.pane;
    const paneEl = document.getElementById(paneId);
    if (!paneEl) return;

    const currentlyVisible = PANE_ORDER.filter(
      (id) => !document.getElementById(id)?.classList.contains('hidden-pane')
    );

    if (!paneEl.classList.contains('hidden-pane') && currentlyVisible.length === 1) {
      return;
    }

    paneEl.classList.toggle('hidden-pane');
    rebuildFluidSplit();
    if (paneId === 'pane-3d') {
      if (!paneEl.classList.contains('hidden-pane')) {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    }
  });
});

document.querySelectorAll('.pane-expand-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const targetId = btn.dataset.expand;
    if (maximizedPaneId === targetId) {
      maximizedPaneId = null;
      btn.classList.remove('active');
      const restoreIds = preMaximizeVisiblePanes || ['pane-sidebar', 'pane-hex', 'pane-2d'];
      preMaximizeVisiblePanes = null;
      PANE_ORDER.forEach((id) => {
        document.getElementById(id)?.classList.toggle('hidden-pane', !restoreIds.includes(id));
      });
      rebuildFluidSplit();
      if (restoreIds.includes('pane-3d')) {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    } else {
      if (!maximizedPaneId) {
        preMaximizeVisiblePanes = PANE_ORDER.filter(
          (id) => !document.getElementById(id)?.classList.contains('hidden-pane')
        );
      }
      maximizedPaneId = targetId;
      document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      PANE_ORDER.forEach((id) => {
        document.getElementById(id)?.classList.toggle('hidden-pane', id !== targetId);
      });
      rebuildFluidSplit();
      if (targetId === 'pane-3d') {
        start3DLoop();
        if (state.has3d) setTimeout(render3DMap, 60);
      } else {
        stop3DLoop();
      }
    }
  });
});

document.getElementById('btn-reset-layout')?.addEventListener('click', () => {
  maximizedPaneId = null;
  preMaximizeVisiblePanes = null;
  document.querySelectorAll('.pane-expand-btn').forEach((b) => b.classList.remove('active'));
  ['pane-sidebar', 'pane-hex', 'pane-2d'].forEach((id) =>
    document.getElementById(id)?.classList.remove('hidden-pane')
  );
  document.getElementById('pane-3d')?.classList.add('hidden-pane');
  stop3DLoop();
  rebuildFluidSplit();
});

document.querySelectorAll('.side-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.side-tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.side-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    const pane = document.getElementById(btn.dataset.side);
    if (pane) pane.classList.add('active');
  });
});
