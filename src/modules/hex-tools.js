// Hex editor tools: go to, find / replace, fill.

import { state } from './state.js';
import { toggleSidePanel } from './layout.js';
import { fmtHex, latin1Bytes, setStatus } from './utils.js';
import { hexScroller, refreshOffsetRadix, renderHexViewport, setCursorOffset } from './hex-view.js';
import { editZone, writeByte, writeBytesBatch } from './edits.js';
import { render2DView } from './view2d.js';

function jumpToInputOffset() {
  const raw = (document.getElementById('hex-goto-input')?.value || '').trim();
  if (!raw || !state.activeBytes.length) return;
  const val = parseOffset(raw, state.offsetRadix);
  if (!Number.isNaN(val)) {
    setCursorOffset(val, true);
    hexScroller?.focus();
  }
}

/** Reads an offset typed in the chosen base; the 0x prefix always forces hexadecimal. */
function parseOffset(raw, radix) {
  const t = String(raw).trim();
  if (/^0x/i.test(t)) return parseInt(t.slice(2), 16);
  return radix === 'dec' ? parseInt(t, 10) : parseInt(t, 16);
}

// Hex / Dec selector: offset display base (address column, indicator,
// "Go to offset" field). The choice is remembered.
const RADIX_KEY = 'hexregius.offsetRadix';
const radixSelect = document.getElementById('hex-goto-radix');
const gotoInput = document.getElementById('hex-goto-input');

function applyOffsetRadix(radix, convertInput) {
  const prev = state.offsetRadix;
  state.offsetRadix = radix === 'dec' ? 'dec' : 'hex';
  if (radixSelect) radixSelect.value = state.offsetRadix;
  if (gotoInput) {
    gotoInput.placeholder = state.offsetRadix === 'dec' ? 'Go to offset (dec)...' : 'Go to offset (hex)...';
    // A value already typed is converted to the new base.
    const typed = gotoInput.value.trim();
    if (convertInput && typed && prev !== state.offsetRadix) {
      const v = parseOffset(typed, prev);
      if (!Number.isNaN(v)) gotoInput.value = state.offsetRadix === 'dec' ? String(v) : v.toString(16).toUpperCase();
    }
  }
  try {
    localStorage.setItem(RADIX_KEY, state.offsetRadix);
  } catch {
    /* storage unavailable */
  }
  refreshOffsetRadix();
}

radixSelect?.addEventListener('change', () => {
  applyOffsetRadix(radixSelect.value, true);
  setStatus(state.offsetRadix === 'dec' ? 'Offsets shown in decimal' : 'Offsets shown in hexadecimal', 'ready');
});

try {
  applyOffsetRadix(localStorage.getItem(RADIX_KEY) || 'hex', false);
} catch {
  applyOffsetRadix('hex', false);
}

document.getElementById('btn-hex-goto')?.addEventListener('click', jumpToInputOffset);
document.getElementById('hex-goto-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') jumpToInputOffset();
});

document.getElementById('btn-hex-tools-toggle')?.addEventListener('click', () => {
  toggleSidePanel('side-search');
});

function parseSearchPattern() {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  const raw = document.getElementById('hex-find-input')?.value || '';
  if (!raw.trim()) return null;

  if (mode === 'ascii') {
    return latin1Bytes(raw);
  }
  const clean = raw.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length < 2 || clean.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

function parseReplacePattern(findPat) {
  const mode = document.getElementById('hex-find-mode')?.value || 'hex';
  const raw = document.getElementById('hex-replace-input')?.value || '';
  if (!raw.length) return null;

  if (mode === 'ascii') {
    const arr = latin1Bytes(raw);
    if (!arr) return null;
    return findPat && arr.length !== findPat.length ? null : arr;
  }
  const clean = raw.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length === 0 || clean.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  if (findPat && out.length !== findPat.length) return null;
  return out;
}

function runFind() {
  const pat = parseSearchPattern();
  const status = document.getElementById('hex-find-status');
  const prevBtn = document.getElementById('btn-hex-find-prev');
  const nextBtn = document.getElementById('btn-hex-find-next');
  const repBtn = document.getElementById('btn-hex-replace');
  const repAllBtn = document.getElementById('btn-hex-replace-all');

  state.findMatches = [];
  state.findMatchIdx = -1;

  if (!pat || !state.activeBytes.length) {
    const raw = document.getElementById('hex-find-input')?.value || '';
    const mode = document.getElementById('hex-find-mode')?.value || 'hex';
    const nonLatin1 = mode === 'ascii' && raw.trim() && latin1Bytes(raw) === null;
    if (status) status.textContent = nonLatin1 ? 'Characters must be single-byte (Latin-1)' : '';
    [prevBtn, nextBtn, repBtn, repAllBtn].forEach((b) => b && (b.disabled = true));
    return;
  }

  const buf = state.activeBytes;
  const max = buf.length - pat.length;
  for (let i = 0; i <= max; i++) {
    let ok = true;
    for (let j = 0; j < pat.length; j++) {
      if (buf[i + j] !== pat[j]) {
        ok = false;
        break;
      }
    }
    if (ok) state.findMatches.push(i);
  }

  const has = state.findMatches.length > 0;
  [prevBtn, nextBtn, repBtn, repAllBtn].forEach((b) => b && (b.disabled = !has));
  if (has) {
    state.findMatchIdx = 0;
    setCursorOffset(state.findMatches[0], true);
    if (status) status.textContent = `1 / ${state.findMatches.length}`;
  } else if (status) {
    status.textContent = '0 matches';
  }
}

// The search scans the whole file: wait for a short pause in typing
// instead of running a full scan on every character.
let findDebounceTimer = null;
document.getElementById('hex-find-input')?.addEventListener('input', () => {
  clearTimeout(findDebounceTimer);
  findDebounceTimer = setTimeout(runFind, 180);
});
document.getElementById('hex-find-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    clearTimeout(findDebounceTimer);
    runFind();
  }
});
document.getElementById('hex-find-mode')?.addEventListener('change', runFind);

document.getElementById('btn-hex-find-next')?.addEventListener('click', () => {
  if (!state.findMatches.length) return;
  state.findMatchIdx = (state.findMatchIdx + 1) % state.findMatches.length;
  setCursorOffset(state.findMatches[state.findMatchIdx], true);
  document.getElementById('hex-find-status').textContent = `${state.findMatchIdx + 1} / ${state.findMatches.length}`;
});

document.getElementById('btn-hex-find-prev')?.addEventListener('click', () => {
  if (!state.findMatches.length) return;
  state.findMatchIdx = (state.findMatchIdx - 1 + state.findMatches.length) % state.findMatches.length;
  setCursorOffset(state.findMatches[state.findMatchIdx], true);
  document.getElementById('hex-find-status').textContent = `${state.findMatchIdx + 1} / ${state.findMatches.length}`;
});

document.getElementById('btn-hex-replace')?.addEventListener('click', () => {
  if (!state.activeBytes.length || !state.findMatches.length) return;
  const findPat = parseSearchPattern();
  const repPat = parseReplacePattern(findPat);
  const status = document.getElementById('hex-find-status');
  if (!findPat || !repPat) {
    if (status) status.textContent = 'Same byte length required';
    return;
  }

  const idx = state.findMatchIdx >= 0 ? state.findMatchIdx : 0;
  const startOff = state.findMatches[idx];

  // Results may be stale (byte modified, undo/redo since the search):
  // check that the pattern is still there before replacing.
  const stillMatches =
    startOff + findPat.length <= state.activeBytes.length &&
    findPat.every((b, j) => state.activeBytes[startOff + j] === b);
  if (!stillMatches) {
    runFind();
    if (status) status.textContent = state.findMatches.length ? 'Results refreshed — click Replace again' : '0 matches';
    return;
  }

  writeBytesBatch(startOff, repPat);

  runFind();
  if (state.findMatches.length > 0) {
    const nextIdx = idx % state.findMatches.length;
    state.findMatchIdx = nextIdx;
    setCursorOffset(state.findMatches[nextIdx], true);
    if (status) status.textContent = `${nextIdx + 1} / ${state.findMatches.length}`;
  }
  render2DView();
});

document.getElementById('btn-hex-replace-all')?.addEventListener('click', () => {
  if (!state.activeBytes.length || !state.findMatches.length) return;
  const findPat = parseSearchPattern();
  const repPat = parseReplacePattern(findPat);
  const status = document.getElementById('hex-find-status');
  if (!findPat || !repPat) {
    if (status) status.textContent = 'Same byte length required';
    return;
  }

  // Occurrences (not overlapping) first, then a single undo step over the
  // zone they span.
  const buf = state.activeBytes;
  const patLen = findPat.length;
  const matches = [];
  for (let i = 0; i <= buf.length - patLen; ) {
    let match = true;
    for (let j = 0; j < patLen; j++) {
      if (buf[i + j] !== findPat[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      matches.push(i);
      i += patLen;
    } else {
      i++;
    }
  }
  if (matches.length) {
    editZone(matches[0], matches[matches.length - 1] + patLen, () => {
      for (const at of matches) for (let j = 0; j < patLen; j++) writeByte(at + j, repPat[j]);
    });
  }
  const replacedCount = matches.length;
  runFind();
  render2DView();
  if (status) status.textContent = `${replacedCount} replaced`;
  setStatus(`Replaced ${replacedCount} occurrence(s)`, 'ready');
});

document.getElementById('btn-hex-fill')?.addEventListener('click', () => {
  if (!state.activeBytes.length) return;
  // Offsets in the chosen base (Hex / Dec, as "Go to"; 0x forces hex), the
  // byte always in hex. They used to be read in hex even in Dec mode:
  // "1000" filled from 0x1000.
  const fromVal = parseOffset(document.getElementById('hex-fill-from')?.value || '', state.offsetRadix);
  const toVal = parseOffset(document.getElementById('hex-fill-to')?.value || '', state.offsetRadix);
  const byteVal = parseInt((document.getElementById('hex-fill-byte')?.value || '00').trim(), 16);

  if (Number.isNaN(fromVal) || Number.isNaN(toVal) || Number.isNaN(byteVal)) {
    const base = state.offsetRadix === 'dec' ? 'decimal' : 'hex';
    setStatus(`Fill: invalid offset (${base}) or byte value (hex)`, 'error');
    return;
  }
  // A value > 0xFF used to be truncated on screen but rejected by Rust:
  // the screen and the saved file no longer matched.
  if (byteVal < 0 || byteVal > 0xff) {
    setStatus('Fill: byte value must be between 00 and FF', 'error');
    return;
  }
  const start = Math.max(0, Math.min(fromVal, toVal));
  const end = Math.min(state.activeBytes.length - 1, Math.max(fromVal, toVal));
  if (start > end) {
    setStatus(`Fill: range is beyond the end of the file (${fmtHex(state.activeBytes.length)})`, 'error');
    return;
  }

  const changed = writeBytesBatch(start, new Uint8Array(end - start + 1).fill(byteVal));
  if (changed) {
    renderHexViewport();
    render2DView();
    setStatus(`Filled ${changed} bytes with 0x${byteVal.toString(16).toUpperCase().padStart(2, '0')}`, 'ready');
  }
});
