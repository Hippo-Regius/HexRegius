// Loading bar shown while a file is being opened / analyzed.
//
// Loading goes through known stages: reading and analysis (Rust side,
// reported by the "load-progress" event), then buffer transfer and drawing
// the views (UI side). Each stage takes a slice of the bar; inside a slice
// the bar moves slowly towards its end, so it never looks frozen during
// a long analysis.

import { listen } from '@tauri-apps/api/event';

const STAGES = {
  read: { from: 0, to: 25, label: 'Reading file(s)…' },
  analyze: { from: 25, to: 70, label: 'Detecting maps and ECU…', compareLabel: 'Comparing files and detecting maps…' },
  transfer: { from: 70, to: 85, label: 'Loading data…' },
  render: { from: 85, to: 98, label: 'Rendering views…' },
};

// Small files load in the blink of an eye: the bar is only shown if loading
// takes longer, to avoid a flicker.
const SHOW_DELAY_MS = 150;

const overlay = document.getElementById('load-overlay');
const fill = document.getElementById('load-bar-fill');
const pctEl = document.getElementById('load-pct');
const stageEl = document.getElementById('load-stage');
const titleEl = document.getElementById('load-title');
const filesEl = document.getElementById('load-files');

let active = false;
let compare = false;
let pct = 0;
let cap = 0;
let timer = null;
let showTimer = null;

function paint() {
  if (fill) fill.style.width = `${pct}%`;
  if (pctEl) pctEl.textContent = `${Math.floor(pct)}%`;
}

function tick() {
  // Move 6 % of the remaining distance: fast at first, then slower.
  pct += (cap - pct) * 0.06;
  paint();
}

/** Switches to a stage (read, analyze, transfer, render). */
export function setLoadStage(name) {
  const st = STAGES[name];
  if (!active || !st) return;
  pct = Math.max(pct, st.from);
  cap = st.to;
  if (stageEl) stageEl.textContent = compare && st.compareLabel ? st.compareLabel : st.label;
  paint();
}

/** Start of a load: file1 alone (analysis) or file1 + file2 (comparison). */
export function startLoadProgress(file1Name, file2Name = '') {
  active = true;
  compare = !!file2Name;
  pct = 0;
  cap = 0;
  if (titleEl) titleEl.textContent = compare ? 'Comparing files' : 'Opening file';
  if (filesEl) filesEl.textContent = compare ? `${file1Name}  ↔  ${file2Name}` : file1Name;
  setLoadStage('read');
  clearInterval(timer);
  timer = setInterval(tick, 100);
  clearTimeout(showTimer);
  showTimer = setTimeout(() => overlay?.classList.remove('hidden'), SHOW_DELAY_MS);
}

/** End of the load (successful or not): the bar fills up then disappears. */
export function finishLoadProgress() {
  if (!active) return;
  active = false;
  clearInterval(timer);
  clearTimeout(showTimer);
  if (!overlay || overlay.classList.contains('hidden')) return;
  pct = 100;
  paint();
  setTimeout(() => {
    if (!active) overlay.classList.add('hidden');
  }, 250);
}

/** Lets the browser repaint the bar before synchronous work. */
export function nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

listen('load-progress', (e) => setLoadStage(e.payload)).catch((err) => console.error(err));
