// Lucide icons (replaces <i data-lucide> with SVGs). Imported first.

import { createIcons, icons } from 'lucide';

try {
  createIcons({ icons });
} catch (iconErr) {
  console.warn('Lucide icons init warning:', iconErr);
}
