//! Extensions (.hxe): files that read the dump and propose changes (format
//! and how to write one: `extensions/README.md`). Two kinds:
//!
//! - program: a WebAssembly module, run in an interpreter without any import
//!   (no file, no network, no clock), with its memory and its work limited
//!   so that it cannot hang the app;
//! - patch: the zones changed between an ORI and its MOD, made in HexRegius
//!   from a comparison (`create_patch`). It proposes the MOD bytes only to a
//!   file that holds the ORI bytes in every zone, else nothing at all.
//!
//! Extensions are not signed: whatever its source, an extension never
//! writes. Its changes are checked against the dump, then shown, and the UI
//! applies the ones the user keeps (`extensions.js`).
//!
//! Package: `HXEXT1\0\0`, u32 LE length + manifest (JSON), then the body: the
//! WebAssembly module (program), or u32 LE length + zones (JSON) followed by
//! the ORI then the MOD bytes of each zone, in the order of the list (patch).

use crate::ecu_id::EcuInfo;
use crate::engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use wasmi::{
    Config, Engine, Error as WasmError, Linker, Module, Store, StoreLimits, StoreLimitsBuilder,
    TrapCode,
};

/// Version of the interface between HexRegius and the extensions.
const API: u32 = 1;
const MAGIC: &[u8; 8] = b"HXEXT1\0\0";
pub const FILE_EXT: &str = "hxe";

const MAX_PACKAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
const MAX_ZONES_BYTES: usize = 4 * 1024 * 1024;
const MAX_INSTALLED: usize = 200;
/// Work allowed to one run (about one unit per instruction).
const MAX_FUEL: u64 = 20_000_000_000;
/// Memory of an extension, on top of four times the size of the dump.
const BASE_MEMORY: usize = 256 * 1024 * 1024;
const MAX_MEMORY: usize = 1024 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_CHANGES: usize = 2000;
const MAX_CHANGED_BYTES: usize = 8 * 1024 * 1024;
const MAX_WARNINGS: usize = 50;
/// Characters kept of a name / of a longer text given by an extension.
const MAX_NAME: usize = 120;
const MAX_TEXT: usize = 2000;
/// Zones that do not match the ORI, listed in the refusal of a patch.
const MAX_LISTED: usize = 8;

/// Value formats of the 3D / table views (`parseFormat` in utils.js), with
/// the number of bytes of a value.
const FORMATS: [(&str, usize); 7] = [
    ("8-bit", 1),
    ("16-bit LoHi", 2),
    ("16-bit HiLo", 2),
    ("32-bit LoHi", 4),
    ("32-bit HiLo", 4),
    ("float LoHi", 4),
    ("float HiLo", 4),
];

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    #[default]
    Program,
    Patch,
}

/// ECU of the ORI a patch was made from ("" = unknown).
#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(default)]
pub struct MadeFor {
    #[serde(rename = "type")]
    pub ecu_type: String,
    pub hw: String,
    pub sw: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Manifest {
    /// Lowercase letters, digits and dashes: also the installed file name.
    pub id: String,
    pub name: String,
    pub version: String,
    pub api: u32,
    #[serde(default)]
    pub kind: Kind,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    /// Patch only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub made_for: Option<MadeFor>,
}

/// An installed file, as listed in the panel. A file that is not usable
/// (damaged, newer interface) has no manifest but an error.
#[derive(Serialize, Clone, Debug)]
pub struct Installed {
    pub id: String,
    pub manifest: Option<Manifest>,
    pub error: Option<String>,
}

/// A zone of a patch as written in the package, and as the UI gives it to
/// `create_patch`. `format`, `cols` and `rows` go together (a map).
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ZoneInfo {
    pub offset: usize,
    pub length: usize,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cols: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rows: Option<usize>,
}

#[derive(Debug)]
struct PatchZone {
    offset: usize,
    ori: Vec<u8>,
    modded: Vec<u8>,
    name: String,
    description: String,
    map: Option<MapShape>,
}

#[derive(Debug)]
enum Body {
    Program(Vec<u8>),
    Patch(Vec<PatchZone>),
}

#[derive(Debug)]
struct Package {
    manifest: Manifest,
    body: Body,
}

// ---------------------------------------------------------------------------
// Package
// ---------------------------------------------------------------------------

fn check_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok {
        Ok(())
    } else {
        Err("Invalid extension identifier".to_string())
    }
}

/// Takes a block written as u32 LE length + bytes off the front of `data`.
fn take_block<'a>(data: &mut &'a [u8], max: usize) -> Option<&'a [u8]> {
    let (head, rest) = data.split_first_chunk::<4>()?;
    let len = u32::from_le_bytes(*head) as usize;
    if len > max || len > rest.len() {
        return None;
    }
    let (block, rest) = rest.split_at(len);
    *data = rest;
    Some(block)
}

fn block(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + bytes.len());
    out.extend((bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
    out
}

fn damaged() -> String {
    "This file is not a HexRegius extension, or it is damaged".to_string()
}

fn parse_package(bytes: &[u8]) -> Result<Package, String> {
    let mut rest = bytes.strip_prefix(MAGIC).ok_or_else(damaged)?;
    let manifest = take_block(&mut rest, MAX_MANIFEST_BYTES).ok_or_else(damaged)?;
    let mut manifest: Manifest = serde_json::from_slice(manifest)
        .map_err(|e| format!("The manifest of this extension is not valid: {}", e))?;
    check_id(&manifest.id)?;
    if manifest.api != API {
        return Err(format!(
            "{} uses version {} of the extension interface, this HexRegius has version {}: \
             update {}",
            short(&manifest.name, MAX_NAME),
            manifest.api,
            API,
            if manifest.api > API {
                "HexRegius"
            } else {
                "the extension"
            }
        ));
    }
    manifest.name = short(&manifest.name, MAX_NAME);
    manifest.version = short(&manifest.version, MAX_NAME);
    manifest.author = short(&manifest.author, MAX_NAME);
    manifest.description = short(&manifest.description, MAX_TEXT);
    let body = match manifest.kind {
        Kind::Program => {
            manifest.made_for = None;
            Body::Program(rest.to_vec())
        }
        Kind::Patch => {
            if let Some(m) = manifest.made_for.as_mut() {
                m.ecu_type = short(&m.ecu_type, MAX_NAME);
                m.hw = short(&m.hw, MAX_NAME);
                m.sw = short(&m.sw, MAX_NAME);
            }
            Body::Patch(parse_zones(rest)?)
        }
    };
    Ok(Package { manifest, body })
}

fn parse_zones(mut rest: &[u8]) -> Result<Vec<PatchZone>, String> {
    let list = take_block(&mut rest, MAX_ZONES_BYTES).ok_or_else(damaged)?;
    let list: Vec<ZoneInfo> = serde_json::from_slice(list).map_err(|_| damaged())?;
    check_zone_list(&list).map_err(|_| damaged())?;
    let mut zones = Vec::with_capacity(list.len());
    for z in list {
        let ori = rest.get(..z.length).ok_or_else(damaged)?;
        let modded = rest.get(z.length..z.length * 2).ok_or_else(damaged)?;
        let map = map_shape(z.format, z.cols, z.rows, z.length).map_err(|_| damaged())?;
        zones.push(PatchZone {
            offset: z.offset,
            ori: ori.to_vec(),
            modded: modded.to_vec(),
            name: short(&z.name, MAX_NAME),
            description: short(&z.description, MAX_TEXT),
            map,
        });
        rest = &rest[z.length * 2..];
    }
    if !rest.is_empty() {
        return Err(damaged());
    }
    Ok(zones)
}

/// A list of patch zones: not empty, limited, in order, without overlap.
fn check_zone_list(list: &[ZoneInfo]) -> Result<(), String> {
    if list.is_empty() {
        return Err("No zone to keep".to_string());
    }
    if list.len() > MAX_CHANGES {
        return Err(format!(
            "{} zones: more than the {} an extension can hold",
            list.len(),
            MAX_CHANGES
        ));
    }
    let mut total = 0usize;
    let mut end = 0usize;
    for (i, z) in list.iter().enumerate() {
        if z.length == 0 {
            return Err(format!("Empty zone at 0x{:06X}", z.offset));
        }
        if i > 0 && z.offset < end {
            return Err(format!("Zones out of order at 0x{:06X}", z.offset));
        }
        end = z
            .offset
            .checked_add(z.length)
            .ok_or_else(|| "Zone outside the file".to_string())?;
        total = total.saturating_add(z.length);
        if total > MAX_CHANGED_BYTES {
            return Err("Too many bytes changed for one extension (8 MB at most)".to_string());
        }
    }
    Ok(())
}

/// `s` cut to `max` characters.
fn short(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((cut, _)) => format!("{}…", &s[..cut]),
        None => s.to_string(),
    }
}

// ---------------------------------------------------------------------------
// Installed extensions: <app data>/extensions/<id>.hxe
// ---------------------------------------------------------------------------

fn installed_path(dir: &Path, id: &str) -> Result<PathBuf, String> {
    check_id(id)?;
    Ok(dir.join(format!("{}.{}", id, FILE_EXT)))
}

fn read_installed(dir: &Path, id: &str) -> Result<Package, String> {
    let path = installed_path(dir, id)?;
    let bytes = engine::read_limited(&path.to_string_lossy(), "The extension", MAX_PACKAGE_BYTES)?;
    let package = parse_package(&bytes)?;
    // A package copied by hand under the name of another one.
    if package.manifest.id != id {
        return Err(format!(
            "This file holds another extension ({})",
            package.manifest.id
        ));
    }
    Ok(package)
}

pub fn list(dir: &Path) -> Result<Vec<Installed>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        // Nothing installed yet.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Cannot read {}: {}", dir.display(), e)),
    };
    let mut ids: Vec<String> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == FILE_EXT))
        .filter_map(|p| Some(p.file_stem()?.to_str()?.to_string()))
        .filter(|id| check_id(id).is_ok())
        .collect();
    ids.sort();
    ids.truncate(MAX_INSTALLED);
    Ok(ids
        .into_iter()
        .map(|id| match read_installed(dir, &id) {
            Ok(p) => Installed {
                id,
                manifest: Some(p.manifest),
                error: None,
            },
            Err(e) => Installed {
                id,
                manifest: None,
                error: Some(e),
            },
        })
        .collect())
}

/// Installs a package, or replaces the installed version of the same extension.
pub fn install(dir: &Path, source: &str) -> Result<Manifest, String> {
    let bytes = engine::read_limited(source, "The extension", MAX_PACKAGE_BYTES)?;
    let package = parse_package(&bytes)?;
    // A module that cannot run is refused now, not at its first use.
    if let Body::Program(wasm) = &package.body {
        compile(wasm)?;
    }
    let path = installed_path(dir, &package.manifest.id)?;
    fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {}", dir.display(), e))?;
    engine::write_file_safely(&path, &bytes)?;
    remove_backup(&path);
    Ok(package.manifest)
}

pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let path = installed_path(dir, id)?;
    fs::remove_file(&path).map_err(|e| format!("Cannot remove {}: {}", path.display(), e))?;
    remove_backup(&path);
    Ok(())
}

/// `write_file_safely` keeps the first version of a file as `.bak`: useful
/// for a dump, not for an extension the user can install again.
fn remove_backup(path: &Path) {
    let _ = fs::remove_file(path.with_extension(format!("{}.bak", FILE_EXT)));
}

// ---------------------------------------------------------------------------
// Creation of a patch from ORI / MOD
// ---------------------------------------------------------------------------

/// What the user fills in to make a patch from the comparison.
#[derive(Deserialize, Debug)]
pub struct PatchDraft {
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub made_for: MadeFor,
    pub zones: Vec<ZoneInfo>,
}

/// Identifier of a patch: its name and the software it is for, so that two
/// patches of the same name for two software versions do not replace each
/// other once installed, while a new version of one does.
fn patch_id(name: &str, sw: &str) -> String {
    let mut id = String::new();
    for c in format!("{} {}", name, sw).chars() {
        if c.is_ascii_alphanumeric() {
            id.push(c.to_ascii_lowercase());
        } else if !id.is_empty() && !id.ends_with('-') {
            id.push('-');
        }
        if id.len() >= 64 {
            break;
        }
    }
    let id = id.trim_end_matches('-');
    if id.is_empty() {
        "patch".to_string()
    } else {
        id.to_string()
    }
}

/// Builds the package of a patch: the zones of `draft`, with their bytes in
/// `ori` and in `modded` (same size, every zone changed).
pub fn create_patch(draft: PatchDraft, ori: &[u8], modded: &[u8]) -> Result<Vec<u8>, String> {
    let name = draft.name.trim();
    if name.is_empty() {
        return Err("Give the extension a name".to_string());
    }
    let version = draft.version.trim();
    if version.is_empty() {
        return Err("Give the extension a version".to_string());
    }
    if ori.len() != modded.len() {
        return Err("ORI and MOD must have the same size".to_string());
    }
    check_zone_list(&draft.zones)?;
    let mut data = Vec::new();
    for z in &draft.zones {
        let range = z.offset..z.offset + z.length;
        let (Some(a), Some(b)) = (ori.get(range.clone()), modded.get(range)) else {
            return Err(format!("Zone 0x{:06X} is outside the file", z.offset));
        };
        if a == b {
            return Err(format!("Zone 0x{:06X} has no change", z.offset));
        }
        map_shape(z.format.clone(), z.cols, z.rows, z.length)
            .map_err(|why| format!("Zone 0x{:06X}: {}", z.offset, why))?;
        data.extend_from_slice(a);
        data.extend_from_slice(b);
    }
    let made_for = MadeFor {
        ecu_type: draft.made_for.ecu_type.trim().to_string(),
        hw: draft.made_for.hw.trim().to_string(),
        sw: draft.made_for.sw.trim().to_string(),
    };
    let manifest = Manifest {
        id: patch_id(name, &made_for.sw),
        name: short(name, MAX_NAME),
        version: short(version, MAX_NAME),
        api: API,
        kind: Kind::Patch,
        author: short(draft.author.trim(), MAX_NAME),
        description: short(draft.description.trim(), MAX_TEXT),
        made_for: Some(made_for),
    };
    let zones = draft
        .zones
        .into_iter()
        .map(|z| ZoneInfo {
            name: short(&z.name, MAX_NAME),
            description: short(&z.description, MAX_TEXT),
            ..z
        })
        .collect::<Vec<_>>();
    let manifest = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    let zones = serde_json::to_vec(&zones).map_err(|e| e.to_string())?;
    if zones.len() > MAX_ZONES_BYTES {
        return Err("Too many zones, or names too long, for one extension".to_string());
    }
    let mut out = MAGIC.to_vec();
    out.extend(block(&manifest));
    out.extend(block(&zones));
    out.extend(data);
    // What is written can be read back.
    parse_package(&out)?;
    Ok(out)
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

/// What an extension is told about the dump (JSON), next to its bytes.
#[derive(Serialize)]
struct Request<'a> {
    api: u32,
    file_name: &'a str,
    ecu: RequestEcu<'a>,
}

#[derive(Serialize)]
struct RequestEcu<'a> {
    r#type: Option<&'a str>,
    family: Option<&'a str>,
    hw: Option<&'a str>,
    sw: Option<&'a str>,
}

/// What an extension answers (JSON). `error`: it cannot work on this dump.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Answer {
    error: Option<String>,
    summary: String,
    warnings: Vec<String>,
    changes: Vec<AnswerChange>,
}

#[derive(Deserialize)]
struct AnswerChange {
    offset: usize,
    /// New bytes, in hexadecimal.
    data: String,
    name: String,
    #[serde(default)]
    description: String,
    /// Shape of the map, to open it in the 3D / table views (all or none).
    format: Option<String>,
    cols: Option<usize>,
    rows: Option<usize>,
}

#[derive(Serialize, Debug, Clone)]
pub struct MapShape {
    pub format: String,
    pub cols: usize,
    pub rows: usize,
}

/// A change proposed by an extension, before it is checked against the dump.
struct Proposed {
    offset: usize,
    data: Vec<u8>,
    name: String,
    description: String,
    map: Option<MapShape>,
}

/// A change proposed to the user. `before`: the bytes of the dump when the
/// extension ran, checked by the UI before it writes `after`.
#[derive(Serialize, Debug)]
pub struct Change {
    pub offset: usize,
    pub length: usize,
    pub changed_bytes: usize,
    pub name: String,
    pub description: String,
    pub before: String,
    pub after: String,
    pub map: Option<MapShape>,
}

#[derive(Serialize, Debug)]
pub struct Proposal {
    pub id: String,
    pub name: String,
    pub version: String,
    pub summary: String,
    pub warnings: Vec<String>,
    pub changes: Vec<Change>,
    /// Changes left out because the dump already holds their bytes.
    pub already: usize,
}

/// Runs an installed extension on a dump.
pub fn run(
    dir: &Path,
    id: &str,
    dump: &[u8],
    file_name: &str,
    ecu: &EcuInfo,
) -> Result<Proposal, String> {
    let package = read_installed(dir, id)?;
    run_package(&package, dump, file_name, ecu)
}

fn read_file(path: &Path) -> Result<Package, String> {
    let bytes = engine::read_limited(&path.to_string_lossy(), "The extension", MAX_PACKAGE_BYTES)?;
    parse_package(&bytes)
}

/// Runs an extension file that is not installed (found by `scan`).
pub fn run_file(
    path: &str,
    dump: &[u8],
    file_name: &str,
    ecu: &EcuInfo,
) -> Result<Proposal, String> {
    run_package(&read_file(Path::new(path))?, dump, file_name, ecu)
}

// ---------------------------------------------------------------------------
// Folder scan: which extensions of a folder have changes for the dump
// ---------------------------------------------------------------------------

/// Extensions tried by one scan, subfolders looked into, entries listed.
const MAX_SCANNED: usize = 500;
const MAX_SCAN_DEPTH: usize = 4;
const MAX_SCAN_ENTRIES: usize = 20_000;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Fit {
    /// It proposes changes for this dump.
    Compatible,
    /// All its changes are already in the dump.
    Applied,
    /// It refuses this dump, or has nothing for it.
    Incompatible,
    /// Not an extension, damaged, or made for a newer HexRegius.
    Unreadable,
}

#[derive(Serialize, Debug)]
pub struct Scanned {
    pub path: String,
    /// Path inside the folder scanned.
    pub file: String,
    pub manifest: Option<Manifest>,
    pub fit: Fit,
    pub changes: usize,
    pub already: usize,
    /// Why it does not fit, or cannot be read.
    pub reason: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct ScanReport {
    pub results: Vec<Scanned>,
    /// Extension files found but not tried (more than `MAX_SCANNED`).
    pub left_out: usize,
}

/// The .hxe files of `dir` and of its subfolders (links not followed), by path.
fn find_packages(dir: &Path) -> Result<(Vec<PathBuf>, usize), String> {
    fs::read_dir(dir).map_err(|e| format!("Cannot read {}: {}", dir.display(), e))?;
    let mut found = Vec::new();
    let mut listed = 0usize;
    let mut folders = vec![(dir.to_path_buf(), 0usize)];
    'walk: while let Some((folder, depth)) = folders.pop() {
        let Ok(entries) = fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            listed += 1;
            if listed > MAX_SCAN_ENTRIES {
                break 'walk;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                if depth < MAX_SCAN_DEPTH {
                    folders.push((path, depth + 1));
                }
            } else if kind.is_file()
                && path
                    .extension()
                    .is_some_and(|x| x.eq_ignore_ascii_case(FILE_EXT))
            {
                found.push(path);
            }
        }
    }
    found.sort();
    let left_out = found.len().saturating_sub(MAX_SCANNED);
    found.truncate(MAX_SCANNED);
    Ok((found, left_out))
}

/// Tries each extension of `dir` on the dump. Nothing is written.
pub fn scan(dir: &Path, dump: &[u8], file_name: &str, ecu: &EcuInfo) -> Result<ScanReport, String> {
    let (paths, left_out) = find_packages(dir)?;
    let results = paths
        .into_iter()
        .map(|path| {
            let mut s = Scanned {
                path: path.to_string_lossy().to_string(),
                file: path
                    .strip_prefix(dir)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .to_string(),
                manifest: None,
                fit: Fit::Unreadable,
                changes: 0,
                already: 0,
                reason: None,
            };
            let package = match read_file(&path) {
                Ok(p) => p,
                Err(e) => {
                    s.reason = Some(e);
                    return s;
                }
            };
            match run_package(&package, dump, file_name, ecu) {
                Ok(r) => {
                    (s.changes, s.already) = (r.changes.len(), r.already);
                    s.fit = if s.changes > 0 {
                        Fit::Compatible
                    } else if s.already > 0 {
                        Fit::Applied
                    } else {
                        s.reason = Some("It proposes no change for this file".to_string());
                        Fit::Incompatible
                    };
                }
                Err(e) => {
                    s.fit = Fit::Incompatible;
                    s.reason = Some(e);
                }
            }
            s.manifest = Some(package.manifest);
            s
        })
        .collect();
    Ok(ScanReport { results, left_out })
}

fn run_package(
    package: &Package,
    dump: &[u8],
    file_name: &str,
    ecu: &EcuInfo,
) -> Result<Proposal, String> {
    let (summary, warnings, proposed) = match &package.body {
        Body::Program(wasm) => run_program(wasm, dump, file_name, ecu)?,
        Body::Patch(zones) => run_patch(&package.manifest, zones, dump, ecu)?,
    };
    let (changes, already) = check_changes(proposed, dump)?;
    Ok(Proposal {
        id: package.manifest.id.clone(),
        name: package.manifest.name.clone(),
        version: package.manifest.version.clone(),
        summary: short(&summary, MAX_TEXT),
        warnings: warnings
            .iter()
            .take(MAX_WARNINGS)
            .map(|w| short(w, MAX_TEXT))
            .collect(),
        changes,
        already,
    })
}

type Outcome = (String, Vec<String>, Vec<Proposed>);

fn run_program(
    wasm: &[u8],
    dump: &[u8],
    file_name: &str,
    ecu: &EcuInfo,
) -> Result<Outcome, String> {
    let request = serde_json::to_vec(&Request {
        api: API,
        file_name,
        ecu: RequestEcu {
            r#type: ecu.ecu_type.as_deref(),
            family: ecu.ecu_family.as_deref(),
            hw: ecu.hw.as_deref(),
            sw: ecu.sw.as_deref(),
        },
    })
    .map_err(|e| e.to_string())?;
    let answer = call(wasm, &request, dump, MAX_FUEL)?;
    let answer: Answer = serde_json::from_slice(&answer)
        .map_err(|e| format!("The extension gave an answer that is not valid: {}", e))?;
    if let Some(e) = answer.error {
        return Err(short(&e, MAX_TEXT));
    }
    if answer.changes.len() > MAX_CHANGES {
        return Err(format!(
            "The extension proposes {} changes, more than the {} accepted",
            answer.changes.len(),
            MAX_CHANGES
        ));
    }
    let mut proposed = Vec::with_capacity(answer.changes.len());
    for c in answer.changes {
        let name = short(&c.name, MAX_NAME);
        let bad = |why: &str| format!("The extension proposes a wrong change ({}): {}", name, why);
        let data = from_hex(&c.data).ok_or_else(|| bad("its bytes are not hexadecimal"))?;
        let map = map_shape(c.format, c.cols, c.rows, data.len()).map_err(bad)?;
        proposed.push(Proposed {
            offset: c.offset,
            data,
            description: short(&c.description, MAX_TEXT),
            map,
            name,
        });
    }
    Ok((answer.summary, answer.warnings, proposed))
}

/// Same reference written differently ("1037 512.345" and "1037512345").
fn same_reference(a: &str, b: &str) -> bool {
    let norm = |s: &str| -> String {
        s.chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_uppercase())
            .collect()
    };
    norm(a) == norm(b)
}

fn run_patch(
    manifest: &Manifest,
    zones: &[PatchZone],
    dump: &[u8],
    ecu: &EcuInfo,
) -> Result<Outcome, String> {
    let name = &manifest.name;
    let mut warnings = Vec::new();
    let made_for = manifest.made_for.clone().unwrap_or_default();
    let found = |v: &Option<String>| {
        v.as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    if !made_for.sw.is_empty() {
        match found(&ecu.sw) {
            Some(sw) if !same_reference(&sw, &made_for.sw) => {
                return Err(format!(
                    "{} was made for software {}; this file has software {}. Nothing was changed.",
                    name, made_for.sw, sw
                ));
            }
            None => warnings.push(format!(
                "The software number of this file was not found: only the bytes were checked \
                 ({} was made for software {}).",
                name, made_for.sw
            )),
            Some(_) => {}
        }
    }
    if let Some(hw) = found(&ecu.hw)
        && !made_for.hw.is_empty()
        && !same_reference(&hw, &made_for.hw)
    {
        warnings.push(format!(
            "{} was made on hardware {}; this file has hardware {}.",
            name, made_for.hw, hw
        ));
    }

    let mut proposed = Vec::with_capacity(zones.len());
    let mut wrong = Vec::new();
    for z in zones {
        let here = z
            .offset
            .checked_add(z.ori.len())
            .and_then(|end| dump.get(z.offset..end));
        match here {
            // Already holding the MOD bytes: counted as done by check_changes.
            Some(h) if h == z.ori || h == z.modded => proposed.push(Proposed {
                offset: z.offset,
                data: z.modded.clone(),
                name: z.name.clone(),
                description: z.description.clone(),
                map: z.map.clone(),
            }),
            _ => wrong.push(z.offset),
        }
    }
    if !wrong.is_empty() {
        let list: Vec<String> = wrong
            .iter()
            .take(MAX_LISTED)
            .map(|o| format!("0x{:06X}", o))
            .collect();
        return Err(format!(
            "This file is not the ORI {} was made from: {} of its {} zones differ ({}{}). \
             Nothing was changed.",
            name,
            wrong.len(),
            zones.len(),
            list.join(", "),
            if wrong.len() > MAX_LISTED { "…" } else { "" }
        ));
    }
    let mut what = Vec::new();
    if !made_for.ecu_type.is_empty() {
        what.push(made_for.ecu_type.clone());
    }
    if !made_for.sw.is_empty() {
        what.push(format!("SW {}", made_for.sw));
    }
    let summary = format!(
        "Patch made from an ORI / MOD comparison{}: every zone of this file matches the ORI.",
        if what.is_empty() {
            String::new()
        } else {
            format!(" ({})", what.join(", "))
        }
    );
    Ok((summary, warnings, proposed))
}

/// Compiles a module; refused if it asks for anything from outside.
fn compile(wasm: &[u8]) -> Result<Module, String> {
    let mut config = Config::default();
    config.consume_fuel(true);
    let module = Module::new(&Engine::new(&config), wasm)
        .map_err(|e| format!("The extension cannot be read: {}", e))?;
    if let Some(import) = module.imports().next() {
        return Err(format!(
            "The extension asks for {}.{}: extensions have no access outside the dump",
            short(import.module(), MAX_NAME),
            short(import.name(), MAX_NAME)
        ));
    }
    Ok(module)
}

/// Calls the module: `hx_alloc(len) -> ptr` for the request and the dump,
/// then `hx_run(request, len, dump, len) -> (ptr << 32) | len` of the answer.
fn call(wasm: &[u8], request: &[u8], dump: &[u8], fuel: u64) -> Result<Vec<u8>, String> {
    let module = compile(wasm)?;
    let memory_limit = BASE_MEMORY
        .saturating_add(dump.len().saturating_mul(4))
        .min(MAX_MEMORY);
    let limits: StoreLimits = StoreLimitsBuilder::new()
        .memory_size(memory_limit)
        .memories(1)
        .tables(4)
        .table_elements(100_000)
        .instances(1)
        .build();
    let mut store = Store::new(module.engine(), limits);
    store.limiter(|limits| limits);
    store.set_fuel(fuel).map_err(|e| failure(&e))?;

    let instance = Linker::new(module.engine())
        .instantiate_and_start(&mut store, &module)
        .map_err(|e| failure(&e))?;
    let missing = |what: &str| format!("The extension has no {}: it cannot run", what);
    let memory = instance
        .get_memory(&store, "memory")
        .ok_or_else(|| missing("memory"))?;
    let alloc = instance
        .get_typed_func::<u32, u32>(&store, "hx_alloc")
        .map_err(|_| missing("hx_alloc"))?;
    let run = instance
        .get_typed_func::<(u32, u32, u32, u32), u64>(&store, "hx_run")
        .map_err(|_| missing("hx_run"))?;

    let mut pass = |bytes: &[u8]| -> Result<(u32, u32), String> {
        let len = u32::try_from(bytes.len()).map_err(|_| "The dump is too large".to_string())?;
        let ptr = alloc.call(&mut store, len).map_err(|e| failure(&e))?;
        memory
            .write(&mut store, ptr as usize, bytes)
            .map_err(|_| "The extension ran out of memory".to_string())?;
        Ok((ptr, len))
    };
    let (req_ptr, req_len) = pass(request)?;
    let (dump_ptr, dump_len) = pass(dump)?;
    let packed = run
        .call(&mut store, (req_ptr, req_len, dump_ptr, dump_len))
        .map_err(|e| failure(&e))?;

    let (ptr, len) = ((packed >> 32) as usize, (packed & 0xFFFF_FFFF) as usize);
    if len > MAX_RESPONSE_BYTES {
        return Err("The answer of the extension is too large".to_string());
    }
    memory
        .data(&store)
        .get(ptr..ptr.saturating_add(len))
        .map(<[u8]>::to_vec)
        .ok_or_else(|| "The extension gave an answer that is not valid".to_string())
}

fn failure(e: &WasmError) -> String {
    match e.as_trap_code() {
        Some(TrapCode::OutOfFuel) => {
            "The extension took too long and was stopped: nothing was changed".to_string()
        }
        _ => format!("The extension failed, nothing was changed: {}", e),
    }
}

/// Shape of a map of `len` bytes; `format`, `cols` and `rows` go together.
fn map_shape(
    format: Option<String>,
    cols: Option<usize>,
    rows: Option<usize>,
    len: usize,
) -> Result<Option<MapShape>, &'static str> {
    match (format, cols, rows) {
        (None, None, None) => Ok(None),
        (Some(format), Some(cols), Some(rows)) => {
            let step = FORMATS
                .iter()
                .find(|(f, _)| *f == format)
                .map(|(_, step)| *step)
                .ok_or("unknown value format")?;
            let size = cols.checked_mul(rows).and_then(|n| n.checked_mul(step));
            if size != Some(len) {
                return Err("the size of the map does not match its bytes");
            }
            Ok(Some(MapShape { format, cols, rows }))
        }
        _ => Err("format, cols and rows go together"),
    }
}

/// Checks the changes against the dump: inside it, no overlap, limits.
/// Returns them by offset, without those that would change nothing.
fn check_changes(list: Vec<Proposed>, dump: &[u8]) -> Result<(Vec<Change>, usize), String> {
    let mut total = 0usize;
    let mut already = 0usize;
    let mut out = Vec::with_capacity(list.len());
    let mut ranges = Vec::with_capacity(list.len());
    for c in list {
        let bad = |why: &str| {
            format!(
                "The extension proposes a wrong change ({}): {}",
                c.name, why
            )
        };
        if c.data.is_empty() {
            return Err(bad("it has no bytes"));
        }
        total += c.data.len();
        if total > MAX_CHANGED_BYTES {
            return Err("The extension proposes too many bytes to change".to_string());
        }
        let before = c
            .offset
            .checked_add(c.data.len())
            .and_then(|end| dump.get(c.offset..end))
            .ok_or_else(|| bad("it is outside the file"))?;
        ranges.push((c.offset, c.offset + c.data.len()));
        let changed_bytes = before.iter().zip(&c.data).filter(|(a, b)| a != b).count();
        if changed_bytes == 0 {
            already += 1;
            continue;
        }
        out.push(Change {
            offset: c.offset,
            length: c.data.len(),
            changed_bytes,
            before: to_hex(before),
            after: to_hex(&c.data),
            name: c.name,
            description: c.description,
            map: c.map,
        });
    }
    ranges.sort_unstable();
    if let Some(w) = ranges.windows(2).find(|w| w[0].1 > w[1].0) {
        return Err(format!(
            "The extension proposes two changes of the same bytes (0x{:06X})",
            w[1].0
        ));
    }
    out.sort_by_key(|c| c.offset);
    Ok((out, already))
}

fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789ABCDEF";
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}

fn from_hex(s: &str) -> Option<Vec<u8>> {
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let (pairs, _) = s.as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map(|p| Some((digit(p[0])? << 4) | digit(p[1])?))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The demo extension (extensions/demo), packed by
    /// `npm run extension -- test-fixture`.
    const DEMO: &[u8] = include_bytes!("../testdata/demo.hxe");

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("hexregius-ext-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A module that answers `answer` whatever it is given.
    fn answering(answer: &str) -> Vec<u8> {
        let text: String = answer.bytes().map(|b| format!("\\{:02x}", b)).collect();
        wat::parse_str(format!(
            r#"(module (memory (export "memory") 4)
                (data (i32.const 0) "{text}")
                (func (export "hx_alloc") (param i32) (result i32) (i32.const 65536))
                (func (export "hx_run") (param i32 i32 i32 i32) (result i64) (i64.const {})))"#,
            answer.len()
        ))
        .unwrap()
    }

    fn manifest(kind: Kind) -> Manifest {
        Manifest {
            id: "test".into(),
            name: "Test".into(),
            version: "1.0.0".into(),
            api: API,
            kind,
            author: String::new(),
            description: String::new(),
            made_for: None,
        }
    }

    fn propose(answer: &str, dump: &[u8]) -> Result<Proposal, String> {
        let package = Package {
            manifest: manifest(Kind::Program),
            body: Body::Program(answering(answer)),
        };
        run_package(&package, dump, "car.bin", &EcuInfo::default())
    }

    fn zone(offset: usize, length: usize, name: &str) -> ZoneInfo {
        ZoneInfo {
            offset,
            length,
            name: name.into(),
            description: String::new(),
            format: None,
            cols: None,
            rows: None,
        }
    }

    fn draft(zones: Vec<ZoneInfo>, sw: &str) -> PatchDraft {
        PatchDraft {
            name: " Stage 1 ".into(),
            version: "1.0.0".into(),
            author: "Me".into(),
            description: "More torque".into(),
            made_for: MadeFor {
                ecu_type: "EDC17C46".into(),
                hw: "0281017946".into(),
                sw: sw.into(),
            },
            zones,
        }
    }

    fn with_sw(sw: &str) -> EcuInfo {
        EcuInfo {
            sw: Some(sw.into()),
            ..Default::default()
        }
    }

    #[test]
    fn packages_are_read_and_damaged_ones_refused() {
        let p = parse_package(DEMO).unwrap();
        assert_eq!(p.manifest.id, "demo");
        assert_eq!(p.manifest.kind, Kind::Program);
        // Cut short anywhere, or not a package.
        for len in [0, 7, 8, 11, 12, 100] {
            assert!(parse_package(&DEMO[..len]).is_err());
        }
        let mut huge = MAGIC.to_vec();
        huge.extend([0xFF; 64]);
        assert!(parse_package(&huge).is_err());
    }

    #[test]
    fn install_list_replace_remove() {
        let dir = temp_dir("install");
        let store = dir.join("extensions");
        let source = dir.join("demo download.hxe");
        fs::write(&source, DEMO).unwrap();
        assert!(list(&store).unwrap().is_empty());

        let broken = dir.join("broken.hxe");
        fs::write(&broken, &DEMO[..DEMO.len() / 2]).unwrap();
        assert!(install(&store, &broken.to_string_lossy()).is_err());
        assert!(!store.exists(), "nothing written for a refused package");

        let source = source.to_string_lossy().to_string();
        for _ in 0..2 {
            let m = install(&store, &source).unwrap();
            assert_eq!(m.id, "demo");
            let files: Vec<_> = fs::read_dir(&store)
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect();
            assert_eq!(files, ["demo.hxe"], "no backup left");
        }
        let found = list(&store).unwrap();
        assert_eq!(found.len(), 1);
        assert!(found[0].error.is_none());

        // Damaged on disk, or copied under another name: listed with the reason.
        fs::write(store.join("demo.hxe"), &DEMO[..20]).unwrap();
        fs::write(store.join("other.hxe"), DEMO).unwrap();
        let found = list(&store).unwrap();
        assert!(found.iter().all(|f| f.manifest.is_none()));
        assert!(found[0].error.as_ref().unwrap().contains("damaged"));
        assert!(found[1].error.as_ref().unwrap().contains("another"));

        assert!(remove(&store, "../demo").is_err());
        remove(&store, "demo").unwrap();
        remove(&store, "other").unwrap();
        assert!(list(&store).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_demo_extension_proposes_a_text_in_a_free_area() {
        let p = parse_package(DEMO).unwrap();
        let mut dump = vec![0x12u8; 0x2000];
        dump[0x1003..0x1200].fill(0xFF);
        let ecu = EcuInfo {
            ecu_type: Some("Bosch \"EDC17\"".into()),
            ..Default::default()
        };
        let r = run_package(&p, &dump, "déjà vu.bin", &ecu).unwrap();
        assert_eq!(r.changes.len(), 1);
        let c = &r.changes[0];
        assert!((0x1003..0x1200).contains(&c.offset), "{:X}", c.offset);
        assert!(c.before.bytes().all(|b| b == b'F'));
        assert_eq!(c.after.len(), c.length * 2);
        assert!(r.summary.contains("Bosch \"EDC17\""), "{}", r.summary);

        // No free area: the reason given by the extension.
        let e = run_package(&p, &[0x12; 4096], "x.bin", &ecu).unwrap_err();
        assert!(e.contains("free area"), "{e}");
    }

    /// A scan of the largest dump stays well within the work allowed.
    #[test]
    fn the_demo_extension_reads_a_large_dump() {
        let p = parse_package(DEMO).unwrap();
        let mut dump = vec![0x12u8; 128 * 1024 * 1024];
        let end = dump.len() - 256;
        dump[end..].fill(0xFF);
        let t = std::time::Instant::now();
        let r = run_package(&p, &dump, "big.bin", &EcuInfo::default()).unwrap();
        println!("128 MB scanned in {:?}", t.elapsed());
        assert!(r.changes[0].offset >= end);
    }

    #[test]
    fn changes_are_checked_against_the_dump() {
        let dump = [0u8, 1, 2, 3, 4, 5, 6, 7];
        let r = propose(
            r#"{"summary":"s","warnings":["w"],"changes":[
                {"offset":4,"data":"aAbB0607","name":"B","format":"16-bit LoHi","cols":2,"rows":1},
                {"offset":0,"data":"FF","name":"A","description":"d"},
                {"offset":2,"data":"02","name":"same"}]}"#,
            &dump,
        )
        .unwrap();
        assert_eq!(r.already, 1);
        assert_eq!(r.warnings, ["w"]);
        let names: Vec<_> = r.changes.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["A", "B"], "by offset");
        assert_eq!(r.changes[1].before, "04050607");
        assert_eq!(r.changes[1].after, "AABB0607");
        assert_eq!(r.changes[1].changed_bytes, 2);
        assert_eq!(r.changes[1].map.as_ref().unwrap().cols, 2);

        for (change, why) in [
            (r#"{"offset":7,"data":"0000","name":"x"}"#, "outside"),
            (
                r#"{"offset":18446744073709551615,"data":"00","name":"x"}"#,
                "outside",
            ),
            (r#"{"offset":0,"data":"0","name":"x"}"#, "hexadecimal"),
            (r#"{"offset":0,"data":"é","name":"x"}"#, "hexadecimal"),
            (r#"{"offset":0,"data":"","name":"x"}"#, "no bytes"),
            (r#"{"offset":-1,"data":"00","name":"x"}"#, "not valid"),
            (
                r#"{"offset":0,"data":"0000","name":"x"},{"offset":1,"data":"09","name":"y"}"#,
                "same bytes",
            ),
            (
                r#"{"offset":0,"data":"0000","name":"x","format":"8-bit","cols":3,"rows":1}"#,
                "does not match",
            ),
            (
                r#"{"offset":0,"data":"0000","name":"x","format":"8-bit"}"#,
                "go together",
            ),
        ] {
            let e = propose(&format!(r#"{{"changes":[{change}]}}"#), &dump).unwrap_err();
            assert!(e.contains(why), "{change}: {e}");
        }
        assert!(propose("not json", &dump).is_err());
        assert_eq!(propose(r#"{"error":"no"}"#, &dump).unwrap_err(), "no");
    }

    #[test]
    fn an_extension_has_no_access_outside_and_cannot_hang() {
        let wasm = wat::parse_str(r#"(module (import "env" "open" (func)))"#).unwrap();
        let e = compile(&wasm).unwrap_err();
        assert!(e.contains("env.open"), "{e}");

        let with = |alloc: &str, run: &str| {
            wat::parse_str(format!(
                r#"(module (memory (export "memory") 1)
                    (func $f (param i32) (result i32)
                        (i32.add (call $f (local.get 0)) (i32.const 1)))
                    (func (export "hx_alloc") (param i32) (result i32) {alloc})
                    (func (export "hx_run") (param i32 i32 i32 i32) (result i64) {run}))"#
            ))
            .unwrap()
        };
        let fails = |wasm: &[u8]| call(wasm, b"{}", &[0; 16], 10_000_000).unwrap_err();
        let e = fails(&with("(i32.const 0)", "(loop (br 0)) (i64.const 0)"));
        assert!(e.contains("too long"), "{e}");
        // Endless recursion, unreachable, pointers outside its memory.
        fails(&with("(call $f (local.get 0))", "(i64.const 0)"));
        fails(&with("(i32.const 0)", "unreachable"));
        fails(&with("(i32.const -1)", "(i64.const 0)"));
        fails(&with("(i32.const 0)", "(i64.const 0x0000000000ffffff)"));
        fails(&with("(i32.const 0)", "(i64.const 0xffffffff00000010)"));
        // More memory than allowed: refused to the module (-1), the app goes on.
        let grow = with(
            "(i32.const 0)",
            "(if (i32.ne (memory.grow (i32.const 60000)) (i32.const -1)) (then unreachable))
             (i64.const 0)",
        );
        assert!(call(&grow, b"{}", &[0; 16], 10_000_000).unwrap().is_empty());
    }

    /// ORI, its MOD (two zones changed) and the patch made from them.
    fn ori_mod_patch() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let ori: Vec<u8> = (0..64u8).collect();
        let mut modded = ori.clone();
        modded[8..12].copy_from_slice(&[0xA0, 0xA1, 0xA2, 0xA3]);
        modded[40] = 0xEE;
        let mut map = zone(8, 4, "Torque limiter");
        (map.format, map.cols, map.rows) = (Some("16-bit LoHi".into()), Some(2), Some(1));
        let package = create_patch(
            draft(vec![map, zone(40, 1, "Flag")], "1037 512.345"),
            &ori,
            &modded,
        )
        .unwrap();
        (ori, modded, package)
    }

    #[test]
    fn a_patch_proposes_the_mod_on_a_copy_of_the_ori() {
        let (ori, modded, package) = ori_mod_patch();
        let p = parse_package(&package).unwrap();
        assert_eq!(p.manifest.kind, Kind::Patch);
        assert_eq!(p.manifest.id, "stage-1-1037-512-345");
        assert_eq!(p.manifest.name, "Stage 1");
        assert_eq!(p.manifest.made_for.as_ref().unwrap().hw, "0281017946");

        // Another file with the same software: only the zones are compared.
        let mut target = ori.clone();
        target[0] = 0x55;
        target[63] = 0x66;
        let r = run_package(&p, &target, "client.bin", &with_sw("1037512345")).unwrap();
        assert!(r.warnings.is_empty(), "{:?}", r.warnings);
        assert_eq!(r.changes.len(), 2);
        assert_eq!(r.changes[0].name, "Torque limiter");
        assert_eq!(r.changes[0].after, "A0A1A2A3");
        assert_eq!(r.changes[0].map.as_ref().unwrap().format, "16-bit LoHi");
        assert_eq!(r.changes[1].before, "28");
        assert!(r.summary.contains("EDC17C46"), "{}", r.summary);

        // Partly applied already: the rest is proposed.
        target[40] = 0xEE;
        let r = run_package(&p, &target, "client.bin", &with_sw("1037512345")).unwrap();
        assert_eq!((r.changes.len(), r.already), (1, 1));
        // Fully applied: nothing to change.
        let r = run_package(&p, &modded, "mod.bin", &with_sw("1037512345")).unwrap();
        assert_eq!((r.changes.len(), r.already), (0, 2));

        // No software number found: bytes checked, and said so.
        let r = run_package(&p, &ori, "ori.bin", &EcuInfo::default()).unwrap();
        assert!(
            r.warnings[0].contains("software number"),
            "{:?}",
            r.warnings
        );
    }

    #[test]
    fn a_patch_refuses_another_software_or_other_bytes() {
        let (ori, _, package) = ori_mod_patch();
        let p = parse_package(&package).unwrap();
        let e = run_package(&p, &ori, "x.bin", &with_sw("1037999999")).unwrap_err();
        assert!(e.contains("made for software 1037 512.345"), "{e}");

        // One zone neither ORI nor MOD: nothing proposed at all.
        let mut target = ori.clone();
        target[9] = 0;
        let e = run_package(&p, &target, "x.bin", &with_sw("1037512345")).unwrap_err();
        assert!(e.contains("1 of its 2 zones differ (0x000008)"), "{e}");
        // Shorter file.
        let e = run_package(&p, &ori[..30], "x.bin", &EcuInfo::default()).unwrap_err();
        assert!(e.contains("zones differ"), "{e}");

        // Other hardware: a warning only.
        let ecu = EcuInfo {
            hw: Some("0281000000".into()),
            ..with_sw("1037512345")
        };
        let r = run_package(&p, &ori, "x.bin", &ecu).unwrap();
        assert!(r.warnings[0].contains("hardware"), "{:?}", r.warnings);
    }

    #[test]
    fn a_patch_is_made_only_of_real_changes() {
        let ori = vec![0u8; 32];
        let mut modded = ori.clone();
        modded[4] = 1;
        modded[20] = 2;
        let made = |zones: Vec<ZoneInfo>| create_patch(draft(zones, ""), &ori, &modded);
        for (zones, why) in [
            (vec![], "No zone"),
            (vec![zone(0, 2, "x")], "no change"),
            (vec![zone(30, 4, "x")], "outside"),
            (vec![zone(usize::MAX, 4, "x")], "outside"),
            (vec![zone(20, 1, "b"), zone(4, 1, "a")], "out of order"),
            (vec![zone(4, 0, "x")], "Empty"),
        ] {
            let e = made(zones).unwrap_err();
            assert!(e.contains(why), "{why}: {e}");
        }
        let mut map = zone(4, 1, "x");
        (map.format, map.cols, map.rows) = (Some("16-bit LoHi".into()), Some(1), Some(1));
        assert!(made(vec![map]).unwrap_err().contains("does not match"));
        assert!(
            create_patch(draft(vec![zone(4, 1, "x")], ""), &ori, &modded[..31])
                .unwrap_err()
                .contains("same size")
        );
        let mut empty_name = draft(vec![zone(4, 1, "x")], "");
        empty_name.name = "  ".into();
        assert!(create_patch(empty_name, &ori, &modded).is_err());

        let package = made(vec![zone(4, 1, "a"), zone(20, 1, "b")]).unwrap();
        assert_eq!(parse_package(&package).unwrap().manifest.id, "stage-1");
        // Bytes cut or added after the zones: damaged.
        assert!(parse_package(&package[..package.len() - 1]).is_err());
        let mut longer = package.clone();
        longer.push(0);
        assert!(parse_package(&longer).is_err());
    }

    #[test]
    fn a_folder_scan_tells_which_extensions_fit_the_dump() {
        let (ori, modded, package) = ori_mod_patch();
        let dir = temp_dir("scan");
        fs::create_dir_all(dir.join("EDC17/old")).unwrap();
        fs::write(dir.join("stage1.hxe"), &package).unwrap();
        fs::write(dir.join("EDC17/demo.HXE"), DEMO).unwrap();
        fs::write(dir.join("EDC17/old/broken.hxe"), &DEMO[..30]).unwrap();
        fs::write(dir.join("EDC17/notes.txt"), "not an extension").unwrap();
        let mut other_ori = ori.clone();
        other_ori[8] ^= 1;
        let mut other_mod = other_ori.clone();
        other_mod[8] ^= 2; // its ORI holds 9 at 8, the dump 8
        let other = create_patch(draft(vec![zone(8, 1, "x")], ""), &other_ori, &other_mod).unwrap();
        fs::write(dir.join("EDC17/other.hxe"), other).unwrap();
        // Too deep: not looked into.
        let deep = dir.join("a/b/c/d/e");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("deep.hxe"), &package).unwrap();

        let ecu = with_sw("1037512345");
        let fits = |dump: &[u8]| {
            let r = scan(&dir, dump, "client.bin", &ecu).unwrap();
            assert_eq!(r.left_out, 0);
            r.results
                .iter()
                .map(|s| (s.file.replace('\\', "/"), s.fit, s.changes))
                .collect::<Vec<_>>()
        };
        let mut dump = ori.clone();
        dump.resize(0x2000, 0x12);
        dump[0x1003..0x1100].fill(0xFF); // a free area for the demo
        assert_eq!(
            fits(&dump),
            [
                ("EDC17/demo.HXE".to_string(), Fit::Compatible, 1),
                ("EDC17/old/broken.hxe".to_string(), Fit::Unreadable, 0),
                ("EDC17/other.hxe".to_string(), Fit::Incompatible, 0),
                ("stage1.hxe".to_string(), Fit::Compatible, 2),
            ]
        );
        let r = scan(&dir, &modded, "mod.bin", &ecu).unwrap();
        let stage1 = r.results.iter().find(|s| s.file == "stage1.hxe").unwrap();
        assert_eq!((stage1.fit, stage1.already), (Fit::Applied, 2));
        let other = r
            .results
            .iter()
            .find(|s| s.file.ends_with("other.hxe"))
            .unwrap();
        assert!(other.reason.as_ref().unwrap().contains("zones differ"));

        // Run without installing.
        let path = dir.join("stage1.hxe");
        let p = run_file(&path.to_string_lossy(), &ori, "x.bin", &ecu).unwrap();
        assert_eq!(p.changes.len(), 2);
        assert!(scan(&dir.join("missing"), &ori, "x.bin", &ecu).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn patch_ids() {
        assert_eq!(patch_id("Stage 1", "1037512345"), "stage-1-1037512345");
        assert_eq!(patch_id("  Été / ", ""), "t");
        assert_eq!(patch_id("é", ""), "patch");
        assert!(patch_id(&"a".repeat(200), "").len() <= 64);
        assert!(check_id(&patch_id("x y--z", "1.2")).is_ok());
    }
}
