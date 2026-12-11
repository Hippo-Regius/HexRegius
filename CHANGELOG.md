# Changelog

What changed in each version of HexRegius. The section of a version becomes
the "What's new" of its GitHub release and is shown in the app when an update
is found and once it is installed. Write it before tagging: the release
workflow fails when the version has no section here.

## 1.0.0

- **TunerPro XDF import**: open the XDF of a BIN to get the names, scalings, units and axes of its maps, curves, values and flags, grouped by category. XDF maps are shown read only. An import report tells whether the XDF fits the BIN and lists what is not supported (functions, patches, checksums). An import never changes the BIN.
- The XDF is remembered for each file and saved inside projects (`.hxr`): a project reopens with its XDF even without the original file.
- **What's new window**: when an update is available, HexRegius shows what it brings before installing it, and what changed once it is installed.
- **License**: HexRegius is now released under the GNU GPL v3 (GPL-3.0-only) instead of MIT. Versions up to 0.9.0 remain under MIT.
