<p align="center">
  <img src="src/assets/logo-full.png" alt="HexRegius" width="420">
</p>

<p align="center">
  Hex editor and comparison tool for ECU files.<br>
  Open a dump, find the maps, compare against the original and edit in place.
</p>

---

## Overview

HexRegius is a desktop application built for engine ECU work. It brings together in one window what usually takes several tools: hex viewing, map finding, ORI / MOD comparison, and 2D and 3D data visualization.

The analysis engine is written in Rust: a multi-megabyte dump opens in moments.

## Features

**Single-file analysis**
- Detection of maps with a header (Bosch Kennfeld format, 16-bit LoHi or HiLo)
- Search for maps without a header, ranked as *detected* or *potential* depending on how regular the surface is
- ECU identification: ECU type, hardware and software references (Bosch EDC17 / MED17 / MD1 / MG1, VAG, PSA, Renault), with the offset of each value so you can check it in the editor

**Comparing two files**
- List of modified zones, with the number of differing bytes and the similarity rate
- Jump from one difference to the next
- Modified maps shown as F1, F2, F1 + F2 overlay, absolute difference or difference in %
- Warning when the two files don't come from the same ECU
- Comparison report export as a text file

**Editing**
- Hex and ASCII editor, built for large files
- Find, replace, fill a range
- Unlimited undo / redo during the session
- Bookmarks saved per file
- Value inspector at the cursor (8, 16 and 32 bits, LoHi and HiLo, binary, ASCII)
- Re-analysis of the file after editing

**Visualization**
- 2D view of the whole file, with a minimap to move around
- 3D map view: vertical scale, mesh grid, value shown on every point
- Several layouts: tabs, side by side, 2D at the bottom, full view

> HexRegius does not recalculate checksums. Edited files must go through your flashing tool, which takes care of it before writing.

## Installation

Download the Windows installer of the latest version from the [Releases](../../releases) tab, then run it.

## Getting started

1. **File 1**: open the file to analyze, or the original file if you are comparing.
2. **File 2** (optional): open the modified file, then click **Compare Files**.
3. Pick a map or a difference in the left panel: the hex editor, the 2D view and the 3D view all jump to it.

You can also drag and drop one or two files into the window. A quick guide shows up the first time you open a file; you can replay it from the Guide button.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl + F` | Find, replace, fill |
| `Ctrl + G` | Go to an offset |
| `Ctrl + Z` | Undo |
| `Ctrl + Y` | Redo |
| `Ctrl + S` | Save the edited file |

## Building from source

Requirements: [Node.js](https://nodejs.org/) (LTS), [Rust](https://www.rust-lang.org/tools/install) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your system.

```bash
npm install
npm run tauri dev     # run in development mode
npm run installer     # build the installer
```

The installer is created in `src-tauri/target/release/bundle/`.

## Built with

[Tauri 2](https://tauri.app/) · Rust · JavaScript · [Three.js](https://threejs.org/) · [Vite](https://vite.dev/)
