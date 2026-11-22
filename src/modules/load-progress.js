// Barre de chargement affichee pendant l'ouverture / l'analyse d'un fichier.
//
// Le chargement passe par des etapes connues : lecture et analyse (cote Rust,
// signalees par l'evenement "load-progress"), puis transfert des buffers et
// dessin des vues (cote interface). Chaque etape occupe une tranche de la barre ;
// a l'interieur d'une tranche la barre avance doucement vers sa fin, pour ne
// jamais paraitre figee pendant une longue analyse.

import { listen } from '@tauri-apps/api/event';

const STAGES = {
  read: { from: 0, to: 25, label: 'Reading file(s)…' },
  analyze: { from: 25, to: 70, label: 'Detecting maps and ECU…', compareLabel: 'Comparing files and detecting maps…' },
  transfer: { from: 70, to: 85, label: 'Loading data…' },
  render: { from: 85, to: 98, label: 'Rendering views…' },
};

// Les petits fichiers se chargent en un clin d'oeil : on n'affiche la barre
// que si le chargement dure plus longtemps, pour eviter un clignotement.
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
  // Avance de 6 % de la distance restante : rapide au debut, puis ralentit.
  pct += (cap - pct) * 0.06;
  paint();
}

/** Passe a une etape (read, analyze, transfer, render). */
export function setLoadStage(name) {
  const st = STAGES[name];
  if (!active || !st) return;
  pct = Math.max(pct, st.from);
  cap = st.to;
  if (stageEl) stageEl.textContent = compare && st.compareLabel ? st.compareLabel : st.label;
  paint();
}

/** Debut d'un chargement : file1 seul (analyse) ou file1 + file2 (comparaison). */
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

/** Fin du chargement (reussi ou non) : la barre se remplit puis disparait. */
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

/** Laisse le navigateur redessiner la barre avant un travail synchrone. */
export function nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

listen('load-progress', (e) => setLoadStage(e.payload)).catch((err) => console.error(err));
