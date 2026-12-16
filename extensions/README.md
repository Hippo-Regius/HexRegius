# HexRegius extensions

An extension reads the open dump and **proposes changes**. HexRegius shows them, the user keeps the ones they want, and applies them as a single undo step. An extension never writes to the file or to the disk.

There are two kinds:

- **Patch**: made in HexRegius from a comparison, without any code (below).
- **Program**: a WebAssembly module, for changes that depend on the dump. `demo/` is a complete example, and the starting point for a new one.

Extensions are not signed: anyone can make one and share it. Whatever its source, an extension can only propose changes: nothing is written before the user applies them, so check what you apply.

## Patch made from a comparison

1. Open the ORI as File 1 and its MOD as File 2.
2. **Ext. → Create…** lists the changed zones. A zone that lies inside a known map (A2L, XDF, or found by HexRegius) is widened to the whole map and named after it, so that it opens as a map. Short zones outside any map are left out by default: they often are a checksum, which the flashing tool corrects.
3. ECU, HW and SW are read from File 1; they can be corrected. Give a name and a version, then **Save .hxe**.

On another file, the patch proposes the MOD bytes only when the file holds the ORI bytes in **every** zone kept: otherwise it lists the zones that differ and proposes nothing. A file with another SW number is refused; another HW number gives a warning. Zones that already hold the MOD bytes are counted as already done.

The identifier of a patch comes from its name and its SW: installing a new version of the same patch replaces the old one, while patches of the same name for two SW versions are kept side by side.

A patch holds the ORI and the MOD bytes of its zones, readable by anyone who has the file.

## Folder of extensions

**Ext. → Scan folder…** picks a folder: each `.hxe` in it and in its subfolders (four levels, 500 files at most) is tried on the open file, without installing it and without changing anything. The panel lists the ones that have changes for this file, those already applied, and, folded, the others with the reason (another SW, other bytes, damaged file). **Show changes** runs one of them as if it were installed; **Install** adds it to the panel.

The folder is remembered: it is tried again on each file opened, and the status bar tells when an extension fits.

## What a program can do

- It receives the bytes of the dump being edited, its file name and the ECU identification.
- It has no access to files, the network or the clock: a module with any import is refused.
- Its work and its memory are limited. If it loops or crashes, HexRegius shows an error and nothing is changed.

## Build a program

Requirements: the WebAssembly target of Rust (`rustup target add wasm32-unknown-unknown`).

```bash
npm run extension -- pack extensions/demo           # -> src-tauri/target/extensions/demo-1.0.0.hxe
npm run extension -- pack path/to/another out.hxe   # the folder can be outside the repository
```

Then, in HexRegius: **Ext. → Install…**. Installing a package again, or another version of it, replaces the installed one.

After a change in `demo/` or in the package format, run `npm run extension -- test-fixture` to update the copy used by the Rust tests.

## Files of a program

`Cargo.toml`: a `cdylib` crate. `extension.json`:

| Field | |
|---|---|
| `id` | lowercase letters, digits and dashes; never changes between versions |
| `name`, `version` | shown in the panel; the version is X.Y.Z |
| `api` | version of the interface below: `1` |
| `author`, `description` | optional |

## Interface, version 1

The module exports its `memory` and two functions:

```
hx_alloc(len: i32) -> i32                                  memory for the request, then for the dump
hx_run(request: i32, len: i32, dump: i32, len: i32) -> i64   answer: (pointer << 32) | length
```

The request and the answer are JSON in UTF-8. A new instance is created for each run.

Request (every field of `ecu` may be `null`; ignore the fields you do not know, others may be added):

```json
{
  "api": 1,
  "file_name": "car.bin",
  "ecu": { "type": "Bosch EDC17C46", "family": "EDC.17.C.46", "hw": "0281…", "sw": "1037…" }
}
```

Answer:

```json
{
  "summary": "Text shown above the changes",
  "warnings": ["Shown in amber"],
  "changes": [
    {
      "offset": 123456,
      "data": "E803F203",
      "name": "Name of the map",
      "description": "What the change does",
      "format": "16-bit LoHi", "cols": 2, "rows": 1
    }
  ]
}
```

- `offset` is a file offset, `data` the new bytes in hexadecimal. The size of the file never changes.
- `format`, `cols` and `rows` are optional but go together: the change then opens as a map. Formats: `8-bit`, `16-bit LoHi`, `16-bit HiLo`, `32-bit LoHi`, `32-bit HiLo`, `float LoHi`, `float HiLo`.
- Changes must be inside the file and must not overlap: otherwise the whole answer is refused. At most 2000 changes and 8 MB.
- When the extension does not know the dump, answer `{ "error": "The reason" }` rather than guessing: it is shown to the user and nothing is proposed.

HexRegius does not recalculate checksums: the flashing tool does it.

## Package (.hxe)

```
"HXEXT1\0\0"
u32 LE length, manifest (JSON)
program: WebAssembly module
patch:   u32 LE length, zones (JSON), then the ORI bytes and the MOD bytes of each zone, in the order of the list
```

The manifest has the fields of `extension.json`, plus `kind` (`program`, the default, or `patch`) and, for a patch, `made_for`: `{ "type", "hw", "sw" }` of the ORI (empty when unknown). A zone is `{ "offset", "length", "name", "description", "format", "cols", "rows" }`, the last three only for a map. Zones are in order and do not overlap.
