// Right-click menu (one at a time), used by the map table.
//
// showContextMenu(x, y, items): items are { label, hint?, action, disabled? }
// or '-' for a separator. Closes on click outside, Escape, scroll, resize or
// when the window loses the focus.

import { escapeHtml } from './utils.js';

let menuEl = null;

export function closeContextMenu() {
  menuEl?.remove();
  menuEl = null;
}

export function showContextMenu(x, y, items) {
  closeContextMenu();
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.setAttribute('role', 'menu');
  el.innerHTML = items
    .map((it, k) =>
      it === '-'
        ? '<div class="ctx-sep"></div>'
        : `<button type="button" class="ctx-item" role="menuitem" data-k="${k}"${it.disabled ? ' disabled' : ''}>` +
          `<span>${escapeHtml(it.label)}</span>${it.hint ? `<span class="ctx-hint">${escapeHtml(it.hint)}</span>` : ''}</button>`
    )
    .join('');
  el.addEventListener('mousedown', (e) => e.stopPropagation());
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('.ctx-item');
    if (!btn || btn.disabled) return;
    const item = items[Number(btn.dataset.k)];
    closeContextMenu();
    item.action();
  });
  document.body.appendChild(el);
  menuEl = el;

  // Kept inside the window.
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
  el.querySelector('.ctx-item:not([disabled])')?.focus();
}

window.addEventListener('mousedown', closeContextMenu);
window.addEventListener('resize', closeContextMenu);
window.addEventListener('blur', closeContextMenu);
document.addEventListener('scroll', closeContextMenu, true);
document.addEventListener('keydown', (e) => {
  if (!menuEl) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeContextMenu();
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const btns = [...menuEl.querySelectorAll('.ctx-item:not([disabled])')];
    const k = btns.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (k + 1) % btns.length : (k - 1 + btns.length) % btns.length;
    btns[next]?.focus();
  }
});
