# Changelog

What changed in each version of HexRegius. The section of a version becomes
the "What's new" of its GitHub release and is shown in the app when an update
is found and once it is installed. Write it before tagging: the release
workflow fails when the version has no section here.

## 1.2.0

- **Extensions**: a new **Ext.** panel installs and runs extensions (`.hxe` files). An extension reads the open file and proposes changes: you see each one (bytes, average change of a map, click to open it) and keep the ones you want. Nothing is written before you apply them, and one undo takes them all back.
- **Make an extension from a comparison**: open an ORI and its MOD, and **Ext. → Create…** lists the changed zones, named after the maps of the A2L, the XDF or the ones HexRegius found. Short zones outside any map, often a checksum, are left out by default. ECU, HW and SW are read from the ORI.
- Such an extension proposes the changes only to a file that holds the ORI bytes in every zone and has the same SW. Any other file is refused, with the zones that differ: nothing is changed.
- **Folder of extensions**: **Ext. → Scan folder…** tries every extension of a folder on the open file, and again on each file you open. You see at once which ones have changes for it, which are already applied, and why the others do not fit. Try one without installing it, or install it.
- Extensions are not signed: anyone can make and share them. Check what you apply, and check the checksum with your flashing tool.
- **Official source**: the warning now says that copies of HexRegius from other websites may contain malware, and that HexRegius is free: if you paid for it, you were scammed.

## 1.1.0

- **8-bit Bosch Motronic ECUs**: the maps of M1.5 (Opel), M3.8 (VAG 1.8T) and M4.4 (Volvo T5) dumps are now found with their position and size, by following the address table of the ECU program. Maps that can only be guessed stay ranked as *potential*: check them before editing.
- **Axes of 8-bit maps**: shown when they are stored with the map (all of M1.5, some of M3.8). Axes shared between several maps are not shown yet. New preset "rpm x40" for the speed axes.
- **ECU identification**: Bosch hardware and software references of 8-bit Motronic dumps, and the GM reference on M1.5. The ECU mismatch warning now works on them.
- **Comparison of 8-bit files**: a changed map is shown whole, with the percentages of its 8-bit values. A warning tells when the maps of the two files are not at the same addresses.
- **Official source**: HexRegius is published only on github.com/Hippo-Regius/HexRegius. Other websites offer the .exe without its source code: the home screen and About now say where the official version is, and the README explains how to check a download.

## 1.0.1

Bug fixes:

- **Changed zones of 16-bit values**: when the first or last byte of a changed zone was identical in both files, the zone was read as 8-bit and an edit in the table changed single bytes instead of 16-bit values. The zone is now read whole, and its percentages are those of its 16-bit values.
- **ECU mismatch**: no more false alert between two dumps when only one gives the ECU model ("Continental" and "Continental SID310").
- **Another dump under the same file name**: bookmarks, map definitions, A2L and XDF of the previous file are no longer used without asking.
- **Fill and Go to**: an offset with a wrong character (`10O0` with the letter O) is refused instead of being cut, which could fill the wrong place.
- **2D offset field**: digits are read in the base chosen in the hex editor (hexadecimal by default), as in Go to.
- **XDF import**: a file whose equations link many constants together no longer freezes the import.
- **Intel HEX / S-record**: a file without its end record, so possibly cut short, is opened with a warning.
- **Re-analysis**: its result is ignored when another file was opened in the meantime.
- **Comparison report and CSV export**: an existing file is never left half written and its first version is kept as `.bak`; the report gives the same ECU type as the app.

## 1.0.0

- **TunerPro XDF import**: open the XDF of a BIN to get the names, scalings, units and axes of its maps, curves, values and flags, grouped by category. XDF maps are shown read only. An import report tells whether the XDF fits the BIN and lists what is not supported (functions, patches, checksums). An import never changes the BIN.
- The XDF is remembered for each file and saved inside projects (`.hxr`): a project reopens with its XDF even without the original file.
- **What's new window**: when an update is available, HexRegius shows what it brings before installing it, and what changed once it is installed.
- **License**: HexRegius is now released under the GNU GPL v3 (GPL-3.0-only) instead of MIT. Versions up to 0.9.0 remain under MIT.
