// ECU identification (type, HW, SW) and warning if File 1 / File 2 differ.

import { message } from '@tauri-apps/plugin-dialog';
import { state } from './state.js';
import { escapeHtml, fmtHex } from './utils.js';
import { ensurePaneVisible, openSidePanel } from './layout.js';
import { setCursorOffset } from './hex-view.js';

const ECU_KIND_CLASS = { type: '', hw: 'cyan', sw: 'amber', info: '' };

function ecuSummaryCard(info, title, dotClass) {
  const row = (lbl, val, cls) =>
    `<dt>${lbl}</dt><dd class="${cls}">${val ? escapeHtml(val) : '<span class="ecu-chip-sep">not found</span>'}</dd>`;
  return `<div class="ecu-file-title"><span class="dot ${dotClass}"></span>${escapeHtml(title)}</div>
    <div class="map-card" style="cursor: default">
      <dl class="ecu-summary">
        ${row('ECU', info.ecu_type, '')}
        ${row('HW', info.hw, 'cyan')}
        ${row('SW', info.sw, 'amber')}
      </dl>
    </div>`;
}

function ecuFieldCards(info) {
  return (info.fields || [])
    .map((f) => {
      // No offset: read from the file name, not from the bytes.
      const inFile = f.offset !== null && f.offset !== undefined;
      const attrs = inFile
        ? `data-ecu-off="${f.offset}" title="Go to ${fmtHex(f.offset)} in the hex editor"`
        : 'style="cursor: default" title="The bytes do not name the ECU model: read from the file name"';
      return `<div class="map-card ecu-field" ${attrs}>
        <div class="map-card-top">
          <span class="${ECU_KIND_CLASS[f.kind] || ''}">${escapeHtml(f.value)}</span>
          <span class="cyan">${inFile ? fmtHex(f.offset) : 'file name'}</span>
        </div>
        <div class="map-card-sub"><span>${escapeHtml(f.label)}</span></div>
      </div>`;
    })
    .join('');
}

const ECU_COMPARE_FIELDS = [
  ['ecu_type', 'ECU'],
  ['hw', 'HW'],
  ['sw', 'SW'],
];

function normEcu(v) {
  return String(v || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Comparison key of an ECU type (same rule as family_key in ecu_id.rs):
 * "Bosch EDC17_C46" and "EDC17C46" both give "EDC.17.C.46".
 */
function familyKey(v) {
  const makers = new Set(['BOSCH', 'SIEMENS', 'CONTINENTAL', 'DELPHI', 'MARELLI', 'TEMIC', 'DENSO', 'VALEO', 'VISTEON']);
  return (String(v || '').toUpperCase().match(/[A-Z]+|[0-9]+/g) || []).filter((p) => !makers.has(p)).join('.');
}

/** Same family, or one is a less precise reading of the other (same_family in ecu_id.rs). */
function sameFamily(a, b) {
  const x = a.split('.');
  const y = b.split('.');
  const n = Math.min(x.length, y.length);
  return n > 0 && x.slice(0, n).every((p, k) => p === y[k]);
}

/**
 * Compares the identification of both files. A row is "different" only
 * if the value is found on both sides and doesn't match (a reference
 * missing on one side is no proof of a difference). The ECU type is
 * compared by family, not by the text shown (which depends on how it was found).
 */
function compareEcu(f1, f2) {
  if (!f1 || !f2) return { rows: [], mismatch: false };
  const rows = ECU_COMPARE_FIELDS.map(([key, label]) => {
    const v1 = f1[key] || null;
    const v2 = f2[key] || null;
    const same =
      key === 'ecu_type'
        ? sameFamily(f1.ecu_family || familyKey(v1), f2.ecu_family || familyKey(v2))
        : normEcu(v1) === normEcu(v2);
    const differs = !!v1 && !!v2 && !same;
    return { label, v1, v2, differs };
  });
  return { rows, mismatch: rows.some((r) => r.differs) };
}

function ecuMismatchBanner(cmp) {
  const cell = (v, cls) => (v ? `<td class="${cls}">${escapeHtml(v)}</td>` : '<td class="ecu-missing">not found</td>');
  const rows = cmp.rows
    .map(
      (r) => `<tr class="${r.differs ? 'ecu-diff-row' : ''}">
        <th>${r.differs ? '⚠ ' : ''}${r.label}</th>${cell(r.v1, 'f1-text')}${cell(r.v2, 'f2-text')}
      </tr>`
    )
    .join('');
  return `<div class="ecu-warning">
    <div class="ecu-warning-title">⚠ ECU mismatch between File 1 and File 2</div>
    <div class="ecu-warning-sub">The two dumps do not come from the same ECU / software version. Check before copying maps or flashing.</div>
    <table class="ecu-compare-table">
      <thead><tr><th></th><th class="f1-text">File 1</th><th class="f2-text">File 2</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

export function showEcuMismatchDialog(cmp) {
  const lines = cmp.rows
    .filter((r) => r.differs)
    .map((r) => `${r.label}\n   File 1: ${r.v1}\n   File 2: ${r.v2}`)
    .join('\n\n');
  message(
    `The two files do not have the same ECU identification:\n\n${lines}\n\nCheck that the files match before copying maps or flashing.`,
    { title: 'ECU mismatch', kind: 'warning' }
  ).catch((err) => console.error('ECU mismatch dialog failed:', err));
}

export function renderEcuInfo(summary) {
  const container = document.getElementById('ecu-info');
  const chip = document.getElementById('kpi-ecu-chip');
  const f1 = summary?.file1_ecu;
  const f2 = summary?.file2_ecu;
  if (!container) return;

  if (!f1) {
    container.innerHTML = `<div class="empty-state compact"><span class="empty-sub">Load a dump to read the ECU type and HW / SW references.</span></div>`;
    chip?.classList.add('hidden');
    return;
  }

  const cmp = compareEcu(f1, f2);
  let html = cmp.mismatch ? ecuMismatchBanner(cmp) : '';
  html += ecuSummaryCard(f1, state.isSingleMode ? state.file1Name : `File 1 — ${state.file1Name}`, 'dot-f1');
  html += ecuFieldCards(f1);
  if (f2) {
    html += ecuSummaryCard(f2, `File 2 — ${state.file2Name}`, 'dot-f2');
    html += ecuFieldCards(f2);
  }
  html += `<div class="ecu-note">Read from the ASCII strings of the dump (Bosch, VAG, PSA, Renault, Ford formats).
    Click a reference to check it in the hex editor.</div>`;
  container.innerHTML = html;

  container.querySelectorAll('.ecu-field[data-ecu-off]').forEach((card) => {
    card.addEventListener('click', () => {
      ensurePaneVisible('pane-hex');
      state.cursorPane = 'ascii';
      setCursorOffset(Number(card.dataset.ecuOff), true);
    });
  });

  // Summary in the top bar: File 1 (reference), otherwise File 2.
  const main = f1.ecu_type || f1.hw || f1.sw ? f1 : f2 || f1;
  const found = main.ecu_type || main.hw || main.sw;
  chip?.classList.toggle('hidden', !found);
  chip?.classList.toggle('ecu-chip-warn', cmp.mismatch);
  if (found) {
    document.getElementById('kpi-ecu-type').textContent = (cmp.mismatch ? '⚠ ' : '') + (main.ecu_type || 'ECU ?');
    document.getElementById('kpi-ecu-hw').textContent = main.hw || '—';
    document.getElementById('kpi-ecu-sw').textContent = main.sw || '—';
    if (chip) {
      chip.title = cmp.mismatch
        ? `ECU MISMATCH\n${cmp.rows
            .map((r) => `${r.differs ? '⚠ ' : ''}${r.label}: F1 ${r.v1 || '?'}  |  F2 ${r.v2 || '?'}`)
            .join('\n')}\n(see the ECU panel)`
        : `ECU: ${main.ecu_type || '?'}\nHW: ${main.hw || '?'}\nSW: ${main.sw || '?'}\n(see the ECU panel)`;
    }
  }
  return cmp;
}

document.getElementById('kpi-ecu-chip')?.addEventListener('click', () => {
  openSidePanel('side-ecu');
});
