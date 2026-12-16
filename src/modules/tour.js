// Getting-started guide: help bubbles on the first file opened (files,
// overview, panels, list, views, edit / save, project, report, apply to, theme).
// Shown once per guide version; the rail's Guide button replays it.

import { state } from './state.js';
import { isOverviewShown, setOverview } from './layout.js';

const TOUR_KEY = 'hexregius.tourDone';
// Raised when steps are added, so that the new guide is shown once more.
const TOUR_VERSION = '2';

const STEPS = [
  {
    target: () => document.querySelector('.file-controls'),
    title: 'Files',
    text: () =>
      '<strong>F1</strong> (green) is the reference, usually the original (ORI). <strong>F2</strong> (red) is optional: load it to compare, it is the file you edit.<br>' +
      '<strong>⇄</strong> swaps them, <strong>×</strong> unloads F2, <strong>Open / Analyze</strong> runs the analysis again.',
  },
  {
    target: () => document.querySelector('#overview:not(.hidden)') || document.getElementById('tab-overview'),
    title: 'Overview',
    text: () =>
      (state.isSingleMode
        ? 'The file at a glance: the <strong>ECU</strong>, the <strong>maps found</strong> and where they are.'
        : 'The comparison at a glance: the <strong>ECU</strong> of both files, how much changed, where, and the <strong>changed maps</strong> (▲ raised, ▼ lowered).') +
      '<br>Click a map or a place in the strip to open it; the <strong>Overview</strong> tab brings you back here.',
  },
  {
    // The Overview hides the rail and the side panel: back to the views.
    before: () => isOverviewShown() && setOverview(false),
    target: () => document.querySelector('.rail'),
    title: 'Panels',
    text: () =>
      'Each icon opens a panel; click it again to close it.<ul class="tour-list">' +
      '<li><strong>Diffs</strong> — differences between File 1 and File 2</li>' +
      '<li><strong>Maps</strong> — maps found automatically</li>' +
      '<li><strong>A2L</strong> — import the A2L of the ECU: map names, scalings, axes</li>' +
      '<li><strong>XDF</strong> — import a TunerPro XDF: map names, scalings, axes (read only)</li>' +
      '<li><strong>Ext.</strong> — extensions: they propose changes, you choose which ones to apply. In a comparison, Create… turns ORI → MOD into one; Scan folder… tells which extensions of a folder fit the open file</li>' +
      '<li><strong>ECU</strong> — ECU type, hardware and software numbers</li>' +
      '<li><strong>Marks</strong> — your bookmarks</li>' +
      '<li><strong>Find</strong> — search, replace, fill (Ctrl+F)</li>' +
      '<li><strong>Guide</strong> — replay this tour</li></ul>',
  },
  {
    target: () => document.querySelector('#pane-sidebar.open') || document.querySelector('.rail'),
    title: 'Maps & differences',
    text: () =>
      state.isSingleMode
        ? 'This list shows the <strong>maps found in your file</strong>. Click one: the Hex and 2D views jump to it and the 3D shows it in relief.'
        : 'This list shows what changed between <strong>File 1</strong> and <strong>File 2</strong>: modified maps, or the raw differences. Click one to jump to it in every view.',
  },
  {
    target: () => document.querySelector('.view-tabs'),
    title: 'Views',
    text: () =>
      '<strong>Hex</strong> on top, the <strong>2D curve</strong> below: they always show the same place. Scroll the curve with the mouse wheel.<br>Open the <strong>3D</strong> tab to see a map in relief; the buttons on the right change the layout.',
  },
  {
    target: () => document.getElementById('btn-hex-save'),
    title: 'Edit & save',
    text: () =>
      'Click a byte in Hex and type to change it (<strong>Ctrl+Z</strong> to undo). Unsaved bytes are amber.<br>' +
      '<strong>Save</strong> (Ctrl+S) writes the edited file; a <strong>.bak</strong> copy of its first version is kept next to it.<br>' +
      'Checksums are <strong>not</strong> corrected: your flashing tool does it.',
  },
  {
    target: () => document.getElementById('btn-project'),
    title: 'Save your work',
    text: () =>
      '<strong>Project</strong> → <strong>Save project…</strong> keeps your session in a <strong>.hxr</strong> file: the files used, map names and scalings, bookmarks, the A2L / XDF and your <strong>unsaved edits</strong>.<br>' +
      '<strong>Open project…</strong> takes you back exactly where you stopped.',
  },
  {
    target: () => document.getElementById('btn-export'),
    title: 'Export a report',
    text: () =>
      '<strong>Report</strong> saves a text file listing every difference between <strong>File 1</strong> and <strong>File 2</strong>: zones, offsets, modified maps and ECU info. Your unsaved edits are included.' +
      (state.isSingleMode ? '<br>Available once a <strong>File 2</strong> is loaded for comparison.' : ''),
  },
  {
    target: () => document.getElementById('btn-apply-diff'),
    title: 'Apply to…',
    text: () =>
      'Copies the changes from <strong>F1 → F2</strong> into <strong>another file</strong> of the same ECU / software.<br>' +
      'A zone is written only where that file still holds the F1 bytes. You confirm the counts first, and the result is saved as a <strong>new file</strong>: the original is not changed.' +
      (state.isSingleMode ? '<br>Available once a <strong>File 2</strong> is loaded for comparison.' : ''),
  },
  {
    target: () => document.getElementById('btn-theme'),
    title: 'Light or dark',
    text: () => 'This button switches between the <strong>light</strong> and the <strong>dark</strong> theme. Your choice is kept.',
  },
];

let stepIdx = -1;
let root = null;

function isDone() {
  try {
    return localStorage.getItem(TOUR_KEY) === TOUR_VERSION;
  } catch {
    return true;
  }
}

function markDone() {
  try {
    localStorage.setItem(TOUR_KEY, TOUR_VERSION);
  } catch {
    /* storage unavailable */
  }
}

/** Starts the guide if it has never been seen. */
export function maybeStartTour() {
  if (isDone()) return;
  // Let the layout settle before measuring the elements.
  setTimeout(startTour, 450);
}

export function startTour() {
  if (!state.activeBytes.length) return;
  stepIdx = 0;
  if (!root) buildRoot();
  root.classList.remove('hidden');
  renderStep();
}

function endTour() {
  stepIdx = -1;
  root?.classList.add('hidden');
  markDone();
}

function buildRoot() {
  root = document.createElement('div');
  root.className = 'tour hidden';
  root.innerHTML = `
    <div class="tour-spot"></div>
    <div class="tour-bubble" role="dialog" aria-live="polite">
      <div class="tour-step"></div>
      <h4 class="tour-title"></h4>
      <p class="tour-text"></p>
      <div class="tour-actions">
        <button type="button" class="btn btn-ghost tour-skip">Skip</button>
        <button type="button" class="btn btn-gradient tour-next">Next</button>
      </div>
    </div>`;
  document.body.appendChild(root);
  root.querySelector('.tour-skip').addEventListener('click', endTour);
  root.querySelector('.tour-next').addEventListener('click', () => {
    stepIdx += 1;
    if (stepIdx >= STEPS.length) endTour();
    else renderStep();
  });
}

function renderStep() {
  const step = STEPS[stepIdx];
  step?.before?.();
  const target = step?.target();
  if (!step || !target) {
    endTour();
    return;
  }
  root.querySelector('.tour-step').textContent = `${stepIdx + 1} / ${STEPS.length}`;
  root.querySelector('.tour-title').textContent = step.title;
  root.querySelector('.tour-text').innerHTML = step.text();
  root.querySelector('.tour-next').textContent = stepIdx === STEPS.length - 1 ? 'Got it' : 'Next';
  place(target);
  // The side panel may still be animating: measure again once it settles.
  const shown = stepIdx;
  setTimeout(() => {
    if (stepIdx === shown) place(target);
  }, 350);
  root.querySelector('.tour-next').focus();
}

/** Frames the target and places the bubble next to it (right, below, left or above). */
function place(target) {
  const pad = 6;
  const r = target.getBoundingClientRect();
  const spot = root.querySelector('.tour-spot');
  Object.assign(spot.style, {
    left: `${r.left - pad}px`,
    top: `${r.top - pad}px`,
    width: `${r.width + pad * 2}px`,
    height: `${r.height + pad * 2}px`,
  });

  const bubble = root.querySelector('.tour-bubble');
  const bw = bubble.offsetWidth;
  const bh = bubble.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 16;
  const candidates = [
    { x: r.right + gap, y: r.top, ok: r.right + gap + bw <= vw },
    { x: r.left, y: r.bottom + gap, ok: r.bottom + gap + bh <= vh },
    { x: r.left - gap - bw, y: r.top, ok: r.left - gap - bw >= 0 },
    { x: r.left, y: r.top - gap - bh, ok: r.top - gap - bh >= 0 },
  ];
  const c = candidates.find((p) => p.ok) || { x: (vw - bw) / 2, y: (vh - bh) / 2 };
  bubble.style.left = `${Math.max(12, Math.min(vw - bw - 12, c.x))}px`;
  bubble.style.top = `${Math.max(12, Math.min(vh - bh - 12, c.y))}px`;
}

window.addEventListener('resize', () => {
  if (stepIdx >= 0) renderStep();
});
window.addEventListener('keydown', (e) => {
  if (stepIdx >= 0 && e.key === 'Escape') endTour();
});

document.getElementById('btn-tour')?.addEventListener('click', () => {
  if (state.activeBytes.length) startTour();
});
