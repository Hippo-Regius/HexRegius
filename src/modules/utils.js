// Fonctions utilitaires sans etat : formatage, echappement HTML, conversions.

function hexPreviewToBytes(str) {
  return String(str || '')
    .split(/\s+/)
    .filter((t) => /^[0-9A-Fa-f]{2}$/.test(t))
    .map((t) => parseInt(t, 16));
}

export function normalizeBlock(b) {
  return {
    ...b,
    rows: b.rows ?? b.suggested_rows,
    cols: b.cols ?? b.suggested_cols,
    file1_preview: b.file1_preview ?? hexPreviewToBytes(b.file1_hex),
    file2_preview: b.file2_preview ?? hexPreviewToBytes(b.file2_hex),
  };
}

function normalizeMap(m) {
  return {
    ...m,
    rows: m.rows ?? m.suggested_rows,
    cols: m.cols ?? m.suggested_cols,
    data_width: m.data_width || '16U',
  };
}

export function normalizeMaps(list) {
  return (list || []).map(normalizeMap);
}

export function setStatus(text, stateType = 'idle') {
  const pill = document.getElementById('status-pill');
  const lbl = document.getElementById('status-text');
  if (pill) pill.dataset.state = stateType;
  if (lbl) lbl.textContent = text;
}

export function fmtHex(val, pad = 6) {
  return '0x' + (val >>> 0).toString(16).toUpperCase().padStart(pad, '0');
}

export function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

export function isTextInput(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

// Convertit un texte en octets Latin-1. Renvoie null si un caractere ne tient
// pas sur un octet (ex. '€'), au lieu de chercher un octet tronque.
export function latin1Bytes(text) {
  const out = [];
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code > 0xff) return null;
    out.push(code);
  }
  return out;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
