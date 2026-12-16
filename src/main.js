// Entry point of the HexRegius UI.
//
// Each module registers its own event handlers when imported.
// The order below follows the order of the old monolithic main.js.
//
//   state.js        global state          hex-view.js   hex editor (display, cursor, selection)
//   utils.js        formatting            edits.js      byte edits, undo / redo
//   session.js      Rust sync, closing    clipboard.js  copy / paste
//   layout.js       panels, tabs          hex-tools.js  go to, find, replace, fill
//   shortcuts.js    global shortcuts      view2d.js     2D view, minimap, diff navigation
//   files.js        load / save           view3d.js     3D map view
//   ecu.js          ECU identification    explorer.js   blocks and maps (sidebar)
//   bookmarks.js    bookmarks             home.js       home screen, recent files, drag & drop
//   file-data.js    what is kept per file (bookmarks, definitions, A2L, XDF) in local storage
//   map-table.js    map values as an editable table ("Table" mode of the 3D pane)
//   map-defs.js     map names, factor / offset / unit (saved per file)
//   apply-diff.js   "Apply to…": File 1 -> File 2 changes applied to another file
//   context-menu.js right-click menu
//   project.js      projects (.hxr): files, definitions, bookmarks, unsaved edits
//   a2l.js          A2L (ASAP2 / DAMOS) import: map names, scalings, axes
//   xdf.js          XDF (TunerPro) import: map names, scalings, axes, shown read only
//   extensions.js   Extensions panel: install, run, proposed changes, apply;
//                   creation of a patch extension from ORI / MOD
//   inspector.js    Hex: panel "Map at the cursor"
//   overview.js     Overview page: ECU, what changed, where, map gallery (opened with each file)
//   theme.js        light / dark theme (button in the top bar; public/theme-boot.js
//                   applies the saved theme before the first paint)
//   about.js        About: version and credits (home screen footer, rail)
//   updater.js      updates: check at start-up and from About, download, install,
//                   "What's new" window (update found, update installed)

import './modules/icons.js';
import './modules/theme.js';
import './modules/session.js';
import './modules/window-controls.js';
import { rebuildFluidSplit } from './modules/layout.js';
import './modules/shortcuts.js';
import './modules/files.js';
import './modules/ecu.js';
import './modules/explorer.js';
import './modules/overview.js';
import './modules/bookmarks.js';
import './modules/hex-view.js';
import './modules/inspector.js';
import './modules/edits.js';
import './modules/clipboard.js';
import './modules/hex-tools.js';
import './modules/view2d.js';
import './modules/view3d.js';
import './modules/map-table.js';
import './modules/map-defs.js';
import './modules/apply-diff.js';
import './modules/project.js';
import './modules/a2l.js';
import './modules/xdf.js';
import './modules/extensions.js';
import './modules/home.js';
import './modules/about.js';
import './modules/updater.js';

rebuildFluidSplit();
