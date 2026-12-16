<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <img src="docs/logo-light.png" alt="HexRegius" width="420">
  </picture>
</p>

<p align="center">
  Hex editor and comparison tool for ECU files.<br>
  Open a dump, find the maps, compare against the original and edit in place.
</p>

> [!WARNING]
> **The only official source of HexRegius is this repository: https://github.com/Hippo-Regius/HexRegius**
>
> Other websites offer the HexRegius `.exe` without a link to its source code. Those copies are not published or checked by this project: they may be modified and **contain malware**. Download HexRegius only from the [official Releases](https://github.com/Hippo-Regius/HexRegius/releases), and see [how to check a file you already have](#check-your-download).
>
> **HexRegius is free, and the author never sells it.** If you paid for it, you were scammed: ask the seller for a refund, and report the site in an [issue](https://github.com/Hippo-Regius/HexRegius/issues).

<p align="center">
  <img src="docs/screenshots/overview.png" alt="Overview of an ORI / Stage 1 comparison" width="900"><br>
  <sub>Overview of an ORI / Stage 1 comparison: ECU, what changed, where, and the changed maps</sub>
</p>

---

## Overview

HexRegius is a desktop application built for engine ECU work. It brings together in one window what usually takes several tools: hex viewing, map finding, ORI / MOD comparison, and 2D and 3D data visualization.

The analysis engine is written in Rust: a multi-megabyte dump opens in moments.

## Features

**Overview page**
- Opens with each file: ECU type and references, and whether File 1 and File 2 come from the same ECU
- Key numbers: bytes changed, maps raised and lowered, average change on the changed maps
- Where the changes (or the maps) are across the file: a click opens the hex editor there
- The changed maps as thumbnails colored by value, sorted by biggest change, address or size: a click opens the map

**Single-file analysis**
- Detection of maps with a header (Bosch Kennfeld format, 16-bit LoHi or HiLo, signed or unsigned)
- 8-bit Bosch Motronic ECUs (checked on M1.5, M3.8 and M4.4): every map read through the address table of the program, with its exact position and size, and its axes when they come with the map
- Search for maps without a header, ranked as *detected* or *potential* depending on how regular the surface is
- ECU identification: ECU type, hardware and software references (Bosch EDC17 / MED17 / MD1 / MG1 and 8-bit Motronic, VAG, PSA, Renault), with the offset of each value so you can check it in the editor

**Comparing two files**
- List of modified zones, with the number of differing bytes and the similarity rate
- Jump from one difference to the next
- Modified maps shown as F1, F2, F1 + F2 overlay, absolute difference or difference in %
- Warning when the two files don't come from the same ECU
- Comparison report export as a text file

<p align="center">
  <img src="docs/screenshots/compare-hex.png" alt="ORI and Stage 1 side by side in the hex editor" width="900"><br>
  <sub>ORI and Stage 1 side by side, differing bytes highlighted; on the right, the map at the cursor and its change</sub>
</p>

**Visualization**
- 3D map view: File 1 and File 2 overlaid, colors by value, vertical scale, value on every point
- 2D view of the whole file, with a minimap to move around
- "Map at the cursor" panel next to the hex editor: thumbnail, change and cell under the cursor
- Several layouts: tabs, side by side, 2D at the bottom, full view
- Light and dark themes

<table>
  <tr>
    <td><img src="docs/screenshots/map-3d.png" alt="Map in 3D, Stage 1 over the original"></td>
    <td><img src="docs/screenshots/map-table.png" alt="Map table with its axes"></td>
  </tr>
  <tr>
    <td align="center"><sub>A changed map in 3D: Stage 1 in color, the original as a green mesh</sub></td>
    <td align="center"><sub>The same map as a table, with its axes</sub></td>
  </tr>
</table>

**Editing**
- Map table: the selected map as a grid of values with its axes and a heat map; select cells (click, drag, Shift, row / column headers) and apply + %, + value, = value, × factor or smoothing, or step with the + / − keys
- Map definitions: name a map and set its factor, offset and unit (with common Bosch presets) to read and edit real values (Nm, mg/st, bar…) in the table and the 3D view; saved per file
- XDF import (TunerPro definitions): the maps, curves, values and flags of the XDF over the open BIN, by category, with their scalings, units and axes, shown read only; an import report tells whether the XDF fits this BIN and lists what is not supported (functions, patches, checksums…). An import never changes the BIN
- CSV export of the map table (axes and values as shown), ready to open in Excel
- Hex and ASCII editor, built for large files
- Find, replace, fill a range
- Unlimited undo / redo during the session
- Bookmarks saved per file
- Value inspector at the cursor (8, 16 and 32 bits, LoHi and HiLo, binary, ASCII)
- Re-analysis of the file after editing
- Projects (`.hxr`): files, map definitions, bookmarks, unsaved edits and the XDF saved together
- "Apply to…": copy the changes from File 1 to File 2 onto another file of the same ECU and software
- Extensions: files that read the open file and propose changes; you see each one before applying it, and one undo takes them back. Make one from a comparison: it applies the changes ORI → MOD to other copies of the same ORI, and refuses any other file. Point HexRegius at a folder of extensions, and it tells which ones fit each file you open ([how they work](extensions/README.md))

<table>
  <tr>
    <td><img src="docs/screenshots/ecu-identification.png" alt="ECU identification panel"></td>
    <td><img src="docs/screenshots/layout-full-light.png" alt="Full layout in the light theme"></td>
  </tr>
  <tr>
    <td align="center"><sub>ECU identification, each value linked to its offset</sub></td>
    <td align="center"><sub>Full layout (hex, 3D and 2D) in the light theme</sub></td>
  </tr>
</table>

> HexRegius does not recalculate checksums. Edited files must go through your flashing tool, which takes care of it before writing.

## Installation

Download the Windows installer of the latest version from the [official Releases](https://github.com/Hippo-Regius/HexRegius/releases), then run it.

From version 0.9.0 on, HexRegius updates itself: when a new version is out, a link shows up at the bottom of the home screen, and **About → Check for updates** looks for one on demand. Each update is checked against the project's signing key before it is installed. Versions 0.8.1 and older have to install 0.9.0 by hand once.

### Check your download

The Releases page shows the SHA-256 of each installer next to its name. Compute the one of your file in PowerShell and compare them:

```powershell
Get-FileHash .\HexRegius_X.Y.Z_x64-setup.exe -Algorithm SHA256
```

If they differ, the file is not the one published here for that version: don't run it.

## Getting started

<p align="center">
  <img src="docs/screenshots/home.png" alt="Home screen" width="720">
</p>

1. **Open a file** to analyze it, or **Compare two files**: the original first (File 1), then the modified one (File 2).
2. The **Overview** shows what the file holds or what changed. Click a map to open it, or a spot of the strip to open the hex editor there.
3. Pick a map or a difference in the side panel: the hex editor, the 2D view and the 3D view all jump to it.

Raw dumps (.bin, .ori...) open as they are; Intel HEX and S-record files (.hex, .s19, .mot) open as their flash image and are saved as .bin. You can also drag and drop one or two files into the window. The logo at the top left brings back the home screen without closing the files. A quick guide shows up the first time you open a file; you can replay it from the Guide button.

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

## Contributing

Bug reports and feature ideas are welcome in the [Issues](../../issues) tab. For a bug, include the HexRegius version, the ECU type and the steps to reproduce it. Never attach a customer's file without their consent.

Pull requests are welcome too. Before opening one, run the checks from the `src-tauri` folder:

```bash
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
```

and `npm test` from the project root.

## License

HexRegius is free software, released under the [GNU General Public License v3.0](LICENSE) (GPL-3.0-only). Versions up to 0.9.0 were released under the MIT License.

You may share copies of HexRegius, modified or not, under the terms of the GPL: keep the copyright and license notices, and give the people who receive the program access to its complete source code. Putting the `.exe` online without its source code or a way to get it does not respect the license. A modified version must say that it was modified. To report a site that does not respect this, open an [issue](https://github.com/Hippo-Regius/HexRegius/issues).

HexRegius is provided as is, without warranty. Flashing a modified file to an ECU is done at your own risk: always keep a copy of the original read.
