// Copier / coller dans l'editeur hex.

import { state } from './state.js';
import { fmtBytes, fmtHex, latin1Bytes, setStatus } from './utils.js';
import { hexScroller, renderHexViewport, selRange, setCursorOffset, updateSelectionInfo } from './hex-view.js';
import { writeBytesBatch } from './edits.js';
import { render2DView } from './view2d.js';

// ============================================================================
// COPIER / COLLER (Ctrl+C / Ctrl+V dans l'editeur hex)
// - colonne HEX   : copie "AA BB CC", colle des octets hex ("AABB", "AA BB", "0xAA,0xBB")
// - colonne ASCII : copie le texte (non imprimables -> '.'), colle du texte Latin-1
// Le collage ecrase les octets a partir du debut de la selection (ou du curseur) :
// la taille du fichier ne change jamais. Un seul pas d'annulation.
// ============================================================================
const MAX_COPY_BYTES = 4 * 1024 * 1024;

function bytesForCopy() {
  const sel = selRange() || [state.cursorOffset, state.cursorOffset];
  const src = !state.isSingleMode && state.copySource === 'f1' ? state.baseBytes : state.activeBytes;
  const end = Math.min(sel[1], src.length - 1, sel[0] + MAX_COPY_BYTES - 1);
  return { bytes: src.subarray(sel[0], end + 1), start: sel[0], truncated: end < sel[1] };
}

function clipboardTextForCopy() {
  const { bytes, start, truncated } = bytesForCopy();
  if (!bytes.length) return null;
  const parts = new Array(bytes.length);
  if (state.cursorPane === 'ascii') {
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      parts[i] = b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
    }
  } else {
    for (let i = 0; i < bytes.length; i++) parts[i] = bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  const text = parts.join(state.cursorPane === 'ascii' ? '' : ' ');
  const from = !state.isSingleMode && state.copySource === 'f1' ? 'File 1' : state.isSingleMode ? '' : 'File 2';
  setStatus(
    `Copied ${bytes.length} byte(s) ${from ? `from ${from} ` : ''}at ${fmtHex(start)} as ${state.cursorPane.toUpperCase()}` +
      (truncated ? ` (limited to ${fmtBytes(MAX_COPY_BYTES)})` : ''),
    'ready'
  );
  return text;
}

function parseClipboardBytes(text) {
  if (state.cursorPane === 'ascii') {
    const bytes = latin1Bytes(text);
    return bytes ? { bytes } : { error: 'Paste: text contains characters that are not single-byte (Latin-1)' };
  }
  const cleaned = text.replace(/0x/gi, '').replace(/[\s,;:\-]/g, '');
  if (!cleaned.length) return { error: 'Paste: clipboard is empty' };
  if (/[^0-9a-fA-F]/.test(cleaned)) return { error: 'Paste: clipboard is not hex (switch to the ASCII column to paste text)' };
  if (cleaned.length % 2 !== 0) return { error: 'Paste: odd number of hex digits' };
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(cleaned.substr(i * 2, 2), 16);
  return { bytes };
}

function pasteText(text) {
  if (!state.activeBytes.length) return;
  const { bytes, error } = parseClipboardBytes(text || '');
  if (error) {
    setStatus(error, 'error');
    return;
  }
  const sel = selRange();
  const start = sel ? sel[0] : state.cursorOffset;
  const room = state.activeBytes.length - start;
  const written = Math.min(bytes.length, room);
  const batch = writeBytesBatch(start, bytes.subarray ? bytes.subarray(0, written) : bytes.slice(0, written));

  setCursorOffset(Math.min(start + written - 1, state.activeBytes.length - 1), true);
  state.selAnchor = written > 1 ? start : null;
  updateSelectionInfo();
  renderHexViewport();
  render2DView();
  setStatus(
    `Pasted ${written} byte(s) at ${fmtHex(start)} (${batch.length} changed)` +
      (written < bytes.length ? ` — ${bytes.length - written} byte(s) beyond end of file ignored` : ''),
    written < bytes.length ? 'error' : 'ready'
  );
}

let pendingClipboardOp = null;

export function armClipboardFallback(op) {
  pendingClipboardOp = op;
  setTimeout(async () => {
    if (pendingClipboardOp !== op) return; // l'evenement natif a ete traite
    pendingClipboardOp = null;
    try {
      if (op === 'copy') {
        const text = clipboardTextForCopy();
        if (text !== null) await navigator.clipboard.writeText(text);
      } else {
        pasteText(await navigator.clipboard.readText());
      }
    } catch (err) {
      setStatus(`Clipboard error: ${err}`, 'error');
    }
  }, 60);
}

document.addEventListener('copy', (e) => {
  if (document.activeElement !== hexScroller || !state.activeBytes.length) return;
  pendingClipboardOp = null;
  const text = clipboardTextForCopy();
  if (text === null) return;
  e.preventDefault();
  e.clipboardData.setData('text/plain', text);
});

document.addEventListener('paste', (e) => {
  if (document.activeElement !== hexScroller || !state.activeBytes.length) return;
  pendingClipboardOp = null;
  e.preventDefault();
  pasteText(e.clipboardData?.getData('text/plain') || '');
});
