// Point d'entree de l'interface HexRegius.
//
// Chaque module enregistre ses propres gestionnaires d'evenements a l'import.
// L'ordre ci-dessous reprend l'ordre de l'ancien main.js monolithique.
//
//   state.js        etat global          hex-view.js   editeur hex (affichage, curseur, selection)
//   utils.js        formatage            edits.js      modification des octets, annuler / retablir
//   session.js      sync Rust, fermeture clipboard.js  copier / coller
//   layout.js       panneaux, onglets    hex-tools.js  aller a, rechercher, remplacer, remplir
//   shortcuts.js    raccourcis globaux   view2d.js     vue 2D, minimap, navigation des diffs
//   files.js        charger / enregistrer view3d.js    vue 3D des cartographies
//   ecu.js          identification ECU   explorer.js   blocs et cartographies (barre laterale)
//   bookmarks.js    signets              home.js       accueil, fichiers recents, glisser-deposer

import './modules/icons.js';
import './modules/session.js';
import './modules/window-controls.js';
import { rebuildFluidSplit } from './modules/layout.js';
import './modules/shortcuts.js';
import './modules/files.js';
import './modules/ecu.js';
import './modules/explorer.js';
import './modules/bookmarks.js';
import './modules/hex-view.js';
import './modules/edits.js';
import './modules/clipboard.js';
import './modules/hex-tools.js';
import './modules/view2d.js';
import './modules/view3d.js';
import './modules/home.js';

rebuildFluidSplit();
