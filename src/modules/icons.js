// Icones Lucide (remplace les <i data-lucide> par des SVG). Importe en premier.

import { createIcons, icons } from 'lucide';

try {
  createIcons({ icons });
} catch (iconErr) {
  console.warn('Lucide icons init warning:', iconErr);
}
