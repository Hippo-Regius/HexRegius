use crate::ecu_id::{EcuInfo, ecu_mismatches, identify_ecu, refine_with_file_name};
use crate::hexfile;
use crate::maps::{detect_single_file_maps, grid_quality};
use crate::maps8;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(crate) const MINIMAP_BINS: usize = 1024;

/// Largest file opened. ECU dumps are a few MB (16 MB for the biggest
/// flashes): a bigger file is not a dump, and reading and analyzing it would
/// take all the memory (several copies are kept, here and in the UI).
pub(crate) const MAX_DUMP_BYTES: u64 = 128 * 1024 * 1024;

/// A dump read from disk.
pub(crate) struct Dump {
    pub bytes: Vec<u8>,
    /// Something to tell the user about the file (a text image cut short).
    pub warning: Option<String>,
}

/// Reads a dump, refusing files bigger than MAX_DUMP_BYTES.
/// `label` names the file in the messages ("File 1", "The target file"...).
/// Intel HEX and S-record files (by extension or content) are converted to
/// a flat image (see `hexfile`).
pub(crate) fn read_dump(path: &str, label: &str) -> Result<Dump, String> {
    let named_image = hexfile::has_text_image_extension(path);
    let max = if named_image {
        hexfile::MAX_TEXT_BYTES
    } else {
        MAX_DUMP_BYTES
    };
    let data = read_limited(path, label, max)?;
    if named_image || hexfile::looks_like_text_image(&data) {
        match hexfile::parse(&data, MAX_DUMP_BYTES) {
            Ok(img) => {
                let warning = (!img.complete).then(|| {
                    format!(
                        "{} ({}) has no end-of-file record: it may be cut short. \
                         The bytes it does not give are shown as FF.",
                        label, path
                    )
                });
                return Ok(Dump {
                    bytes: img.bytes,
                    warning,
                });
            }
            Err(e) if named_image => return Err(format!("{} ({}): {}", label, path, e)),
            Err(_) => {} // starts like a record but is not one: raw bytes
        }
    }
    Ok(Dump {
        bytes: data,
        warning: None,
    })
}

pub(crate) fn read_limited(path: &str, label: &str, max: u64) -> Result<Vec<u8>, String> {
    let cannot = |e: std::io::Error| format!("Cannot read {} ({}): {}", label, path, e);
    let size = fs::metadata(path).map_err(cannot)?.len();
    if size > max {
        return Err(format!(
            "{} ({}) is too large: {} MB. HexRegius opens files up to {} MB.",
            label,
            path,
            size.div_ceil(1024 * 1024),
            max / (1024 * 1024)
        ));
    }
    fs::read(path).map_err(cannot)
}

#[derive(Serialize, Clone)]
pub struct DiffBlock {
    pub offset: usize,
    pub length: usize,
    pub file1_hex: String,
    pub file2_hex: String,
    pub is_map_candidate: bool,
    pub suggested_cols: usize,
    pub suggested_rows: usize,
    /// Compare mode: largest change in % between the File 1 and File 2
    /// values (see pct_change). None when no percentage exists: every
    /// changed value starts from 0 (or nothing changed).
    pub max_diff_pct: Option<f64>,
    /// Compare mode: average change in % over the values that changed, sign
    /// kept (rise > 0, drop < 0); None as for max_diff_pct.
    pub mean_diff_pct: Option<f64>,
    /// Compare mode: number of values higher in File 2 than in File 1.
    pub raised: usize,
    /// Compare mode: number of values lower in File 2 than in File 1.
    pub lowered: usize,
    /// Map confidence: "detected" (header found or very smooth surface),
    /// "potential" (guessed shape, irregular surface) or "none".
    pub confidence: &'static str,
    /// Surface smoothness (0-100); used to rank detected / potential.
    pub map_score: f64,
    /// Method that found the map: "header" (dimensions + axes), "table"
    /// (bare values found through the ECU's address table), "blind"
    /// (guessed shape), "diff" (difference block) or "none".
    pub method: &'static str,
    /// 16-bit values in HiLo (big endian) rather than LoHi.
    pub big_endian: bool,
    /// Compare mode: number of bytes that differ between File 1 and File 2 in this zone.
    pub changed_bytes: usize,
    /// Values read as signed 16-bit (i16) rather than unsigned.
    pub signed: bool,
    /// Maps with a header: offset of the axis giving the column breakpoints
    /// (`suggested_cols` 16-bit values, same byte order as the map; for a map
    /// of bytes, `suggested_cols` steps of one byte, see maps8.rs).
    pub col_axis: Option<usize>,
    /// Maps with a header: offset of the axis giving the row breakpoints
    /// (`suggested_rows` values, as for `col_axis`).
    pub row_axis: Option<usize>,
    /// Compare mode, maps with a header: bytes changed in the header and the
    /// axes (breakpoints). Counted in `changed_bytes` too.
    pub axes_changed: usize,
}

impl DiffBlock {
    /// Bytes per value of a map: same rule as mapValueBytes in utils.js.
    fn value_bytes(&self) -> usize {
        if self.length == self.suggested_cols * self.suggested_rows {
            1
        } else {
            2
        }
    }

    /// Start of the map with its header and axes, which come right before the
    /// values.
    fn head(&self) -> usize {
        match (self.col_axis, self.row_axis) {
            (Some(c), Some(r)) => c.min(r).saturating_sub(2 * self.value_bytes()),
            _ => self.offset,
        }
    }
}

/// Change from `a` to `b` in % of |a| (sign kept: -100 -> -50 is +50 %,
/// 100 -> 50 is -50 %). None when `a` is 0: no percentage exists.
/// Same convention as pctChange in utils.js.
pub(crate) fn pct_change(a: f64, b: f64) -> Option<f64> {
    (a != 0.0).then(|| (b - a) / a.abs() * 100.0)
}

/// What changed between the (File 1, File 2) value pairs of a zone.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct ChangeStats {
    /// Largest |pct_change|, rounded to 0.1.
    pub max_pct: Option<f64>,
    /// Average pct_change, sign kept, rounded to 0.1.
    pub mean_pct: Option<f64>,
    /// Values higher in File 2.
    pub raised: usize,
    /// Values lower in File 2.
    pub lowered: usize,
}

/// Statistics of the pairs that differ, in one pass. The percentages leave
/// out the changes from 0 (no percentage exists: never shown as 0 % or as a
/// huge one); they are None when every change starts from 0. Every change
/// counts in raised / lowered.
pub(crate) fn change_stats(pairs: impl Iterator<Item = (f64, f64)>) -> ChangeStats {
    let round = |p: f64| (p * 10.0).round() / 10.0;
    let mut st = ChangeStats::default();
    let (mut sum, mut n) = (0.0, 0usize);
    for (a, b) in pairs.filter(|(a, b)| a != b) {
        if b > a {
            st.raised += 1;
        } else {
            st.lowered += 1;
        }
        if let Some(p) = pct_change(a, b) {
            st.max_pct = Some(st.max_pct.map_or(p.abs(), |m: f64| m.max(p.abs())));
            sum += p;
            n += 1;
        }
    }
    st.max_pct = st.max_pct.map(round);
    st.mean_pct = (n > 0).then(|| round(sum / n as f64));
    st
}

/// Largest |pct_change| over the pairs that differ (see change_stats).
#[cfg(test)]
pub(crate) fn max_pct_change(pairs: impl Iterator<Item = (f64, f64)>) -> Option<f64> {
    change_stats(pairs).max_pct
}

#[derive(Serialize)]
pub struct CompareSummary {
    pub single_file_mode: bool,
    pub file1_size: usize,
    pub file2_size: usize,
    pub total_diff_bytes: usize,
    pub similarity_pct: f64,
    /// The first MAX_DIFF_BLOCKS difference blocks (`total_blocks` gives the
    /// exact count; every difference is in the counters and `minimap_bins`).
    pub blocks: Vec<DiffBlock>,
    pub total_blocks: usize,
    pub map_candidates: Vec<DiffBlock>,
    pub minimap_bins: Vec<u8>,
    /// ECU identification of File 1 (or of the single file).
    pub file1_ecu: EcuInfo,
    /// ECU identification of File 2 (editor buffer), in compare mode.
    pub file2_ecu: Option<EcuInfo>,
    /// What to tell the user about the files just read (see `Dump`).
    pub warnings: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct EditorStatus {
    pub single_file_mode: bool,
    pub dirty: bool,
    pub edited_bytes: usize,
    pub file1_size: usize,
    pub file2_size: usize,
}

/// Rust copy of the loaded files.
///
/// The UI (main.js) is the single source of truth for edits: it applies
/// changes and handles undo/redo. The edited buffer is only sent here
/// (`sync_target`) right before a save, a re-analysis or an export.
#[derive(Default)]
pub struct EditorBuffer {
    pub loaded: bool,
    pub single_file_mode: bool,
    pub file1_path: String,
    pub file2_path: String,
    /// Last path the edited buffer was saved to (empty if never saved).
    pub saved_path: String,
    pub file1_bytes: Vec<u8>,
    pub base_target_bytes: Vec<u8>,
    pub saved_target_bytes: Vec<u8>,
    pub target_bytes: Vec<u8>,
    /// Incremented by every `install`: a save that ends after other files
    /// were opened must not mark them as saved.
    pub generation: u64,
}

pub struct AppState(pub Mutex<EditorBuffer>);

impl Default for AppState {
    fn default() -> Self {
        Self(Mutex::new(EditorBuffer::default()))
    }
}

/// Files read from disk, ready to be installed into the `EditorBuffer`.
/// Reading and analysis happen outside the lock so other commands are never blocked.
pub struct LoadedFiles {
    file1_path: String,
    file2_path: Option<String>,
    file1_bytes: Vec<u8>,
    file2_bytes: Option<Vec<u8>>,
    warnings: Vec<String>,
}

impl LoadedFiles {
    pub fn read(file1_path: &str, file2_path: Option<&str>) -> Result<Self, String> {
        let f1 = read_dump(file1_path, "File 1")?;
        let mut warnings: Vec<String> = f1.warning.into_iter().collect();
        let (p2, f2) = match file2_path {
            Some(p2) if !p2.trim().is_empty() => {
                let f2 = read_dump(p2, "File 2")?;
                warnings.extend(f2.warning);
                (Some(p2.to_string()), Some(f2.bytes))
            }
            _ => (None, None),
        };
        Ok(Self {
            file1_path: file1_path.to_string(),
            file2_path: p2,
            file1_bytes: f1.bytes,
            file2_bytes: f2,
            warnings,
        })
    }

    pub fn analyze(&self) -> CompareSummary {
        let mut summary = match &self.file2_bytes {
            Some(f2) => analyze_buffers(&self.file1_bytes, f2, false),
            None => analyze_buffers(&self.file1_bytes, &self.file1_bytes, true),
        };
        name_ecus(
            &mut summary,
            &self.file1_path,
            self.file2_path.as_deref().unwrap_or(""),
        );
        summary.warnings.splice(0..0, self.warnings.iter().cloned());
        summary
    }
}

impl EditorBuffer {
    pub fn status(&self) -> EditorStatus {
        let edited_bytes = self
            .target_bytes
            .iter()
            .zip(self.base_target_bytes.iter())
            .filter(|(a, b)| a != b)
            .count()
            + self
                .target_bytes
                .len()
                .abs_diff(self.base_target_bytes.len());

        let (f1_size, f2_size) = if self.single_file_mode {
            (self.target_bytes.len(), 0)
        } else {
            (self.file1_bytes.len(), self.target_bytes.len())
        };

        EditorStatus {
            single_file_mode: self.single_file_mode,
            dirty: self.loaded && self.target_bytes != self.saved_target_bytes,
            edited_bytes,
            file1_size: f1_size,
            file2_size: f2_size,
        }
    }

    /// Installs files that were already read (see `LoadedFiles`).
    pub fn install(&mut self, files: LoadedFiles) {
        self.loaded = true;
        self.generation += 1;
        self.file1_path = files.file1_path;
        self.saved_path.clear();
        match (files.file2_path, files.file2_bytes) {
            (Some(p2), Some(f2)) => {
                self.single_file_mode = false;
                self.file2_path = p2;
                self.file1_bytes = files.file1_bytes;
                self.base_target_bytes = f2.clone();
                self.saved_target_bytes = f2.clone();
                self.target_bytes = f2;
            }
            _ => {
                self.single_file_mode = true;
                self.file2_path.clear();
                let f1 = files.file1_bytes;
                self.base_target_bytes = f1.clone();
                self.saved_target_bytes = f1.clone();
                self.target_bytes = f1.clone();
                self.file1_bytes = f1;
            }
        }
    }

    /// Paths of File 1 and File 2 (empty without File 2), for `name_ecus`.
    pub fn file_paths(&self) -> (String, String) {
        (self.file1_path.clone(), self.file2_path.clone())
    }

    /// Data needed for an analysis, copied so the lock can be released.
    pub fn analysis_input(&self) -> Result<(Vec<u8>, Vec<u8>, bool), String> {
        if !self.loaded {
            return Err("No binary file loaded".into());
        }
        Ok((
            self.file1_bytes.clone(),
            self.target_bytes.clone(),
            self.single_file_mode,
        ))
    }

    /// Replaces the edited buffer with the UI's one (source of truth).
    /// Guarantees that what gets saved is exactly what the user sees.
    pub fn sync_target(&mut self, data: Vec<u8>) -> Result<EditorStatus, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if data.len() != self.target_bytes.len() {
            return Err(format!(
                "Buffer size mismatch ({} vs {} bytes)",
                data.len(),
                self.target_bytes.len()
            ));
        }
        self.target_bytes = data;
        Ok(self.status())
    }

    /// Bytes to write for a save to `save_path` (File 1 is never overwritten
    /// while comparing), with the generation to give back to `saved`. The
    /// write itself happens outside the lock.
    pub fn save_data(&self, save_path: &str) -> Result<(Vec<u8>, u64), String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if !self.single_file_mode
            && !self.file1_path.is_empty()
            && same_file(save_path, &self.file1_path)
        {
            return Err("Cannot overwrite File 1 while comparing. Choose a different file.".into());
        }
        Ok((self.target_bytes.clone(), self.generation))
    }

    /// Records that `data` (from `save_data`) was written to `save_path`,
    /// unless other files were opened in the meantime.
    pub fn saved(&mut self, save_path: &str, data: Vec<u8>, generation: u64) -> EditorStatus {
        if generation == self.generation {
            self.saved_target_bytes = data;
            self.saved_path = save_path.to_string();
        }
        self.status()
    }
}

/// Writes `data` to `path` without ever leaving a half-written file:
/// - if `path` exists and no `<path>.bak` exists yet, the original is
///   first copied to `.bak` (so the very first version is always kept);
/// - the data is written to a temporary file next to it, flushed to
///   disk, then the temporary file replaces the target in one step (rename).
pub fn write_file_safely(path: &Path, data: &[u8]) -> Result<(), String> {
    check_not_executable(path)?;
    // Every image is written as raw binary: never under a .hex / .s19 name.
    if hexfile::has_text_image_extension(&path.to_string_lossy()) {
        return Err(
            "HexRegius saves binary images: choose a .bin name (not .hex, .s19 or .mot)"
                .to_string(),
        );
    }
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("Invalid file path: {}", path.display()))?
        .to_string_lossy()
        .to_string();
    let sibling =
        |suffix: &str| -> PathBuf { path.with_file_name(format!("{}{}", file_name, suffix)) };

    // One write at a time: two saves to the same file (or its .bak) must not
    // interleave. Writes are short, so serializing all of them costs nothing.
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    if path.is_file() {
        let bak = sibling(".bak");
        if !bak.exists() {
            fs::copy(path, &bak)
                .map_err(|e| format!("Cannot create backup {}: {}", bak.display(), e))?;
        }
    }

    let (tmp, mut file) = create_temp_sibling(path, &file_name)
        .map_err(|e| format!("Failed to save {}: {}", path.display(), e))?;
    let written = file.write_all(data).and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = written {
        // Only the temporary file created above is removed.
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to save {}: {}", path.display(), e));
    }
    // On Windows as elsewhere, rename replaces the existing target.
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {}", path.display(), e)
    })
}

static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Creates a new temporary file next to `path`, with a name no other file
/// has (`create_new`: an existing file is never opened, truncated or removed).
fn create_temp_sibling(path: &Path, file_name: &str) -> std::io::Result<(PathBuf, fs::File)> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    for _ in 0..100 {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp = path.with_file_name(format!(
            "{}.{}-{}.hexregius-tmp",
            file_name,
            std::process::id(),
            n
        ));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(f) => return Ok((tmp, f)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "no free name for the temporary file",
    ))
}

/// Extensions Windows runs, installs or loads as code: HexRegius never
/// writes them (a dump, a report or a project has no reason to be one).
const EXECUTABLE_EXTENSIONS: &[&str] = &[
    "exe",
    "com",
    "scr",
    "pif",
    "bat",
    "cmd",
    "ps1",
    "psm1",
    "psd1",
    "ps1xml",
    "vb",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "ws",
    "wsc",
    "sct",
    "hta",
    "msi",
    "msp",
    "mst",
    "msu",
    "msc",
    "lnk",
    "url",
    "website",
    "scf",
    "dll",
    "ocx",
    "sys",
    "drv",
    "cpl",
    "reg",
    "inf",
    "chm",
    "hlp",
    "jar",
    "shb",
    "shs",
    "gadget",
    "application",
    "appref-ms",
    "xbap",
    "settingcontent-ms",
    "library-ms",
    "search-ms",
    "diagcab",
    "appx",
    "appxbundle",
    "msix",
    "msixbundle",
    "appinstaller",
    "xll",
    "py",
    "pyw",
    "pyz",
    "pyzw",
];

/// Refuses a path whose extension is executable (see EXECUTABLE_EXTENSIONS).
pub(crate) fn check_not_executable(path: &Path) -> Result<(), String> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    // "name:stream" is an alternate data stream of "name": not a file name.
    if name.contains(':') {
        return Err(format!("Invalid file name: {}", name));
    }
    // Windows drops trailing dots and spaces: "run.bat." and "run.bat " are run.bat.
    let ext = Path::new(name.trim_end_matches(['.', ' ']))
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if EXECUTABLE_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "HexRegius does not write .{} files: choose another extension",
            ext
        ));
    }
    Ok(())
}

/// Compares two paths, resolving case / `..` / links (on Windows,
/// "C:\a.bin" and "c:\A.BIN" are the same file).
pub(crate) fn same_file(a: &str, b: &str) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => Path::new(a) == Path::new(b) || a.eq_ignore_ascii_case(b),
    }
}

pub(crate) fn format_hex_preview(bytes: &[u8], max_len: usize) -> String {
    let slice = if bytes.len() > max_len {
        &bytes[..max_len]
    } else {
        bytes
    };
    let mut s = slice
        .iter()
        .map(|b| format!("{:02X}", b))
        .collect::<Vec<_>>()
        .join(" ");
    if bytes.len() > max_len {
        s.push_str(" ...");
    }
    s
}

fn guess_grid_dimensions(byte_len: usize) -> (usize, usize, bool) {
    let items = if byte_len >= 12 && byte_len.is_multiple_of(2) {
        byte_len / 2
    } else {
        byte_len
    };

    if items < 6 {
        return (items.max(1), 1, false);
    }

    // Same minimum as single-file detection (score_smooth_surface):
    // below that, a difference block (e.g. 16 bytes -> "4x2 map") is
    // almost never a map.
    let big_enough = items >= MIN_MAP_ITEMS;

    let common_widths = [16, 12, 20, 24, 10, 8, 21, 14, 18, 32, 6, 4];
    for &w in &common_widths {
        if items % w == 0 && (items / w) >= 2 {
            return (w, items / w, big_enough);
        }
    }

    let sqrt = (items as f64).sqrt() as usize;
    for w in (3..=sqrt).rev() {
        if items % w == 0 {
            return (items / w, w, big_enough);
        }
    }

    // No exact rectangular grid: we suggest a layout for display,
    // but it is not a map candidate.
    (items.min(16), items.div_ceil(16), false)
}

const MIN_MAP_ITEMS: usize = 24;

/// Map-sized difference block: "detected" from this smoothness upwards.
const DIFF_DETECTED_SCORE: f64 = 80.0;

/// Quality of a difference block seen as a cols x rows grid: as 16-bit values
/// (LoHi and HiLo, the best one wins) if the block holds cols x rows 16-bit
/// values, otherwise as 8-bit values. Returns (score 0-100, HiLo?, real gradient?).
fn block_map_score(bytes: &[u8], cols: usize, rows: usize) -> (f64, bool, bool) {
    let n = cols * rows;
    if n < MIN_MAP_ITEMS || cols < 2 || rows < 2 {
        return (0.0, false, false);
    }
    let grids: Vec<(Vec<u16>, bool)> = if bytes.len() >= n * 2 {
        let le: Vec<u16> = bytes[..n * 2]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        let be = le.iter().map(|v| v.swap_bytes()).collect();
        vec![(le, false), (be, true)]
    } else if bytes.len() >= n {
        vec![(bytes[..n].iter().map(|&b| b as u16).collect(), false)]
    } else {
        return (0.0, false, false);
    };
    grids
        .iter()
        .filter_map(|(vals, be)| {
            grid_quality(vals, cols, rows).map(|q| (q.score(), *be, q.is_strict_map()))
        })
        .fold((0.0, false, false), |best, cur| {
            // A real gradient wins over a better score without a gradient.
            if (cur.2, cur.0) > (best.2, best.0) {
                cur
            } else {
                best
            }
        })
}

/// A difference block as it is listed: its bounds, and its grid when it has
/// the size of a map.
struct BlockGrid {
    start: usize,
    end: usize, // exclusive
    cols: usize,
    rows: usize,
    is_map: bool,
    /// Values on 16 bits (maps only), else on 8 bits.
    wide: bool,
    score: f64,
    big_endian: bool,
    smooth: bool,
}

impl BlockGrid {
    /// A block that is not a map: a layout for the display only.
    fn no_map(start: usize, end: usize) -> Self {
        let (cols, rows, _) = guess_grid_dimensions(end - start);
        Self {
            start,
            end,
            cols,
            rows,
            is_map: false,
            wide: false,
            score: 0.0,
            big_endian: false,
            smooth: false,
        }
    }
}

/// Grid of the difference block [`start`, `end`). A block starts and ends at
/// a byte that differs: when the high byte of the last 16-bit value did not
/// change (or of the first one, in HiLo), it misses one byte. Read as it is,
/// its odd length made an 8-bit map out of a 16-bit one, and an edit in the
/// table then changed single bytes. The block is therefore first widened to
/// whole 16-bit values; an odd length is taken for an 8-bit map only when the
/// surface is clearly one.
fn block_grid(f2: &[u8], start: usize, end: usize, max_len: usize) -> BlockGrid {
    let read = |start: usize, end: usize, wide: bool| {
        let (cols, rows, is_map) = guess_grid_dimensions(end - start);
        let (score, big_endian, smooth) = if is_map {
            block_map_score(&f2[start.min(f2.len())..end.min(f2.len())], cols, rows)
        } else {
            (0.0, false, false)
        };
        BlockGrid {
            start,
            end,
            cols,
            rows,
            is_map,
            wide,
            score,
            big_endian,
            smooth: smooth && score >= DIFF_DETECTED_SCORE,
        }
    };
    let (wide_start, wide_end) = (start & !1, end.next_multiple_of(2));
    let wide = (wide_end <= max_len).then(|| read(wide_start, wide_end, true));
    let bytes = (!(end - start).is_multiple_of(2)).then(|| read(start, end, false));
    match (wide, bytes) {
        (Some(w), _) if w.smooth => w,
        (_, Some(b)) if b.smooth => b,
        (Some(w), _) if w.is_map => w,
        _ => BlockGrid::no_map(start, end),
    }
}

/// Difference blocks listed in a CompareSummary. Two unrelated files (or
/// one byte in four changed) give millions of blocks: building, sending and
/// keeping them all took gigabytes, while the UI lists 2000. Counters,
/// similarity and the minimap stay exact; ◀ Diff / Diff ▶ reach every
/// difference (they read the buffers).
pub(crate) const MAX_DIFF_BLOCKS: usize = 20_000;
/// Map-sized blocks still built past MAX_DIFF_BLOCKS (map suggestions).
const MAX_LATE_MAP_BLOCKS: usize = 3000;

/// ECU types of a summary completed with the file names (the bytes of a
/// SID310 or of a calibration-only read do not name the ECU model).
pub fn name_ecus(summary: &mut CompareSummary, file1_path: &str, file2_path: &str) {
    refine_with_file_name(&mut summary.file1_ecu, file1_path);
    if let Some(e) = summary.file2_ecu.as_mut() {
        refine_with_file_name(e, file2_path);
    }
}

pub fn analyze_buffers(f1: &[u8], f2: &[u8], single_file_mode: bool) -> CompareSummary {
    if single_file_mode {
        let (map_candidates, minimap_bins) = detect_single_file_maps(f2);
        return CompareSummary {
            single_file_mode: true,
            file1_size: f2.len(),
            file2_size: 0,
            total_diff_bytes: 0,
            similarity_pct: 100.0,
            blocks: Vec::new(),
            total_blocks: 0,
            map_candidates,
            minimap_bins,
            file1_ecu: identify_ecu(f2),
            file2_ecu: None,
            warnings: Vec::new(),
        };
    }

    let max_len = f1.len().max(f2.len());
    let min_len = f1.len().min(f2.len());
    // 8-bit ECU with an address table: its maps are all known, with their exact
    // size. A difference block is then never taken for a map of its own.
    let items = maps8::item_offsets(f1);
    let known_maps = !items.is_empty();

    let mut total_diff_bytes = 0usize;
    let mut total_blocks = 0usize;
    let mut blocks = Vec::new();
    // Map-sized blocks found after the MAX_DIFF_BLOCKS listed ones.
    let mut late_map_blocks: Vec<DiffBlock> = Vec::new();
    let mut bin_diffs = vec![0usize; MINIMAP_BINS];
    let mut i = 0usize;

    while i < max_len {
        let is_diff = if i < min_len { f1[i] != f2[i] } else { true };
        if is_diff {
            let start = i;
            let mut end = i + 1;
            while end < max_len {
                let d0 = if end < min_len {
                    f1[end] != f2[end]
                } else {
                    true
                };
                if d0 {
                    end += 1;
                } else if end + 1 < min_len && f1[end + 1] != f2[end + 1] {
                    end += 2;
                } else if end + 2 < min_len && f1[end + 2] != f2[end + 2] {
                    end += 3;
                } else {
                    break;
                }
            }

            for idx in start..end {
                let d = if idx < min_len {
                    f1[idx] != f2[idx]
                } else {
                    true
                };
                if d {
                    total_diff_bytes += 1;
                    if max_len > 0 {
                        let bin = ((idx as u128 * MINIMAP_BINS as u128) / max_len as u128) as usize;
                        bin_diffs[bin.min(MINIMAP_BINS - 1)] += 1;
                    }
                }
            }

            total_blocks += 1;
            i = end;
            // Blocks are at least 3 bytes apart: widened ones never overlap.
            let grid = if known_maps {
                BlockGrid::no_map(start, end)
            } else {
                block_grid(f2, start, end, max_len)
            };
            let (start, end, is_map) = (grid.start, grid.end, grid.is_map);
            // Past MAX_DIFF_BLOCKS, only map-sized blocks are still built
            // (modified_maps may suggest them); the others are only counted.
            let listed = blocks.len() < MAX_DIFF_BLOCKS;
            if !listed && !(is_map && late_map_blocks.len() < MAX_LATE_MAP_BLOCKS) {
                continue;
            }
            let f1_slice = if start < f1.len() {
                &f1[start..end.min(f1.len())]
            } else {
                &[]
            };
            let f2_slice = if start < f2.len() {
                &f2[start..end.min(f2.len())]
            } else {
                &[]
            };

            // A 16-bit map: its values, as for the detected maps (modified_maps).
            // Otherwise the bytes, as unsigned 8-bit values.
            let stats = if is_map && grid.wide {
                let n = f1_slice.len().min(f2_slice.len());
                let value = |s: &[u8], k| f64::from(read_u16_at(s, k, grid.big_endian));
                change_stats(
                    (0..n.saturating_sub(1))
                        .step_by(2)
                        .map(|k| (value(f1_slice, k), value(f2_slice, k))),
                )
            } else {
                change_stats(
                    f1_slice
                        .iter()
                        .zip(f2_slice)
                        .map(|(&a, &b)| (f64::from(a), f64::from(b))),
                )
            };

            let block = DiffBlock {
                offset: start,
                length: end - start,
                file1_hex: format_hex_preview(f1_slice, 16),
                file2_hex: format_hex_preview(f2_slice, 16),
                is_map_candidate: is_map,
                suggested_cols: grid.cols,
                suggested_rows: grid.rows,
                max_diff_pct: stats.max_pct,
                mean_diff_pct: stats.mean_pct,
                raised: stats.raised,
                lowered: stats.lowered,
                // A block of the right size is only a "real" map if its
                // surface is smooth.
                confidence: match (is_map, grid.smooth) {
                    (false, _) => "none",
                    (true, true) => "detected",
                    (true, false) => "potential",
                },
                map_score: grid.score,
                method: if is_map { "diff" } else { "none" },
                big_endian: grid.big_endian,
                changed_bytes: (start..end)
                    .filter(|&k| k >= min_len || f1[k] != f2[k])
                    .count(),
                signed: false,
                col_axis: None,
                row_axis: None,
                axes_changed: 0,
            };
            if listed {
                blocks.push(block);
            } else {
                late_map_blocks.push(block);
            }
        } else {
            i += 1;
        }
    }

    let minimap_bins = if max_len == 0 {
        vec![0u8; MINIMAP_BINS]
    } else {
        (0..MINIMAP_BINS)
            .map(|b| {
                let diffs = bin_diffs[b];
                if diffs == 0 {
                    0
                } else {
                    let start_b = ((b as u128 * max_len as u128) / MINIMAP_BINS as u128) as usize;
                    let end_b =
                        (((b + 1) as u128 * max_len as u128) / MINIMAP_BINS as u128) as usize;
                    let span = (end_b.saturating_sub(start_b)).max(1);
                    ((diffs * 255) / span).clamp(56, 255) as u8
                }
            })
            .collect()
    };

    let similarity_pct = if max_len == 0 {
        100.0
    } else {
        (((max_len - total_diff_bytes) as f64 / max_len as f64) * 10000.0).round() / 100.0
    };

    let map_blocks: Vec<&DiffBlock> = blocks
        .iter()
        .chain(&late_map_blocks)
        .filter(|b| b.is_map_candidate)
        .collect();
    let map_candidates = modified_maps(f1, f2, &map_blocks);

    let (file1_ecu, file2_ecu) = (identify_ecu(f1), identify_ecu(f2));
    let mut warnings = Vec::new();
    // Different references already raise the ECU mismatch alert.
    if known_maps
        && maps8::layouts_differ(&items, &maps8::item_offsets(f2))
        && ecu_mismatches(&file1_ecu, &file2_ecu).is_empty()
    {
        warnings.push(
            "The maps of these two files are not at the same addresses (other software version): \
             the differences between them mean nothing."
                .to_string(),
        );
    }

    CompareSummary {
        single_file_mode: false,
        file1_size: f1.len(),
        file2_size: f2.len(),
        total_diff_bytes,
        similarity_pct,
        blocks,
        total_blocks,
        map_candidates,
        minimap_bins,
        file1_ecu,
        file2_ecu: Some(file2_ecu),
        warnings,
    }
}

/// Compare mode: only **modified** maps are shown.
/// 1. Real maps are detected in File 1 (reference; exact dimensions for
///    those with a header) and kept if they contain at least one
///    difference, with the number of modified bytes and the max deviation in %.
/// 2. Map-sized difference blocks that fall outside all of these maps
///    are still suggested (as before), so nothing is lost.
///
/// `map_blocks`: the map-sized difference blocks.
fn modified_maps(f1: &[u8], f2: &[u8], map_blocks: &[&DiffBlock]) -> Vec<DiffBlock> {
    let reference = if f1.len() >= 64 { f1 } else { f2 };
    let (maps, _) = detect_single_file_maps(reference);
    let min_len = f1.len().min(f2.len());
    let max_len = f1.len().max(f2.len());
    let changed_in = |a: usize, b: usize| {
        (a..b.min(max_len))
            .filter(|&k| k >= min_len || f1[k] != f2[k])
            .count()
    };
    let mut out: Vec<DiffBlock> = Vec::new();
    for mut m in maps {
        let end = (m.offset + m.length).min(max_len);
        // A changed breakpoint changes the map even when no value does.
        let values_changed = changed_in(m.offset, end);
        let axes_changed = changed_in(m.head(), m.offset);
        if values_changed + axes_changed == 0 {
            continue;
        }
        // Changes between the values (16-bit, or bytes) of File 1 and File 2 (max and
        // average in %, values raised / lowered), read signed when the map is
        // (see pct_change).
        let width = m.value_bytes();
        let read = |buf: &[u8], k: usize| {
            if width == 1 {
                return f64::from(buf[k]);
            }
            let v = read_u16_at(buf, k, m.big_endian);
            if m.signed { v as i16 as f64 } else { v as f64 }
        };
        let stats = change_stats(
            (m.offset..end.min(min_len).saturating_sub(width - 1))
                .step_by(width)
                .map(|k| (read(f1, k), read(f2, k))),
        );
        m.max_diff_pct = stats.max_pct;
        m.mean_diff_pct = stats.mean_pct;
        m.raised = stats.raised;
        m.lowered = stats.lowered;
        m.changed_bytes = values_changed + axes_changed;
        m.axes_changed = axes_changed;
        m.file2_hex = format_hex_preview(&f2[m.offset.min(f2.len())..end.min(f2.len())], 16);
        out.push(m);
    }

    let inside_modified = |b: &DiffBlock, maps: &[DiffBlock]| {
        maps.iter()
            .any(|m| b.offset < m.offset + m.length && b.offset + b.length > m.head())
    };
    let extra: Vec<DiffBlock> = map_blocks
        .iter()
        .filter(|b| !inside_modified(b, &out))
        .map(|b| (*b).clone())
        .collect();
    out.extend(extra);
    out.sort_by_key(|m| m.offset);
    out
}

pub(crate) fn read_u16_at(buf: &[u8], off: usize, big_endian: bool) -> u16 {
    if big_endian {
        u16::from_be_bytes([buf[off], buf[off + 1]])
    } else {
        u16::from_le_bytes([buf[off], buf[off + 1]])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rng_buf(len: usize, seed: u32) -> Vec<u8> {
        let mut x = seed;
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                (x & 0xff) as u8
            })
            .collect()
    }

    fn smooth_map(cols: usize, rows: usize, be: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for r in 0..rows {
            for c in 0..cols {
                let v = (1000 + r * 37 + c * 21 + (r * c) % 5) as u16;
                out.extend_from_slice(&if be { v.to_be_bytes() } else { v.to_le_bytes() });
            }
        }
        out
    }

    fn with_header(cols: usize, rows: usize, be: bool) -> Vec<u8> {
        let w = |v: u16| if be { v.to_be_bytes() } else { v.to_le_bytes() };
        let mut out = Vec::new();
        out.extend_from_slice(&w(cols as u16));
        out.extend_from_slice(&w(rows as u16));
        for c in 0..cols {
            out.extend_from_slice(&w((500 + c * 250) as u16));
        }
        for r in 0..rows {
            out.extend_from_slice(&w((20 + r * 10) as u16));
        }
        out.extend(smooth_map(cols, rows, be));
        out
    }

    #[test]
    fn scan_speed_2mb() {
        let buf = rng_buf(2 * 1024 * 1024, 12345);
        let t = std::time::Instant::now();
        let _ = detect_single_file_maps(&buf);
        eprintln!("PROBE 2MB random: {:?}", t.elapsed());
    }

    fn loaded(f1: &[u8], f2: &[u8]) -> EditorBuffer {
        EditorBuffer {
            loaded: true,
            single_file_mode: false,
            file1_bytes: f1.to_vec(),
            base_target_bytes: f2.to_vec(),
            saved_target_bytes: f2.to_vec(),
            target_bytes: f2.to_vec(),
            ..Default::default()
        }
    }

    #[test]
    fn sync_target_replaces_buffer() {
        let mut b = loaded(&[0; 4], &[1, 2, 3, 4]);
        let st = b.sync_target(vec![5, 6, 7, 8]).unwrap();
        assert_eq!(b.target_bytes, vec![5, 6, 7, 8]);
        assert!(st.dirty);
        assert_eq!(st.edited_bytes, 4);
        assert!(
            b.sync_target(vec![1, 2]).is_err(),
            "size change must be refused"
        );
    }

    /// New empty folder for a test. Unique per call (time-stamped): a folder
    /// left by an earlier run (its removal can fail while an antivirus scans
    /// the files, and Windows reuses process ids) must not end up in a test.
    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |t| t.as_nanos());
        let d = std::env::temp_dir().join(format!(
            "hexregius-test-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn safe_write_keeps_first_original_as_backup() {
        let d = temp_dir("bak");
        let p = d.join("ecu.bin");
        fs::write(&p, [1, 1, 1]).unwrap();

        write_file_safely(&p, &[2, 2, 2]).unwrap();
        assert_eq!(fs::read(&p).unwrap(), vec![2, 2, 2]);
        assert_eq!(fs::read(d.join("ecu.bin.bak")).unwrap(), vec![1, 1, 1]);

        // A second save must not overwrite the original backup.
        write_file_safely(&p, &[3, 3, 3]).unwrap();
        assert_eq!(fs::read(&p).unwrap(), vec![3, 3, 3]);
        assert_eq!(fs::read(d.join("ecu.bin.bak")).unwrap(), vec![1, 1, 1]);
        let leftovers: Vec<_> = fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".hexregius-tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "temp file must be gone: {leftovers:?}"
        );

        // New file: no .bak.
        let n = d.join("new.bin");
        write_file_safely(&n, &[9]).unwrap();
        assert!(!d.join("new.bin.bak").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn safe_write_never_touches_an_existing_temp_name() {
        // A user file that happens to have the old fixed temp name must survive.
        let d = temp_dir("tmpname");
        let p = d.join("ecu.bin");
        let other = d.join("ecu.bin.hexregius-tmp");
        fs::write(&other, b"user data").unwrap();
        write_file_safely(&p, &[1, 2, 3]).unwrap();
        assert_eq!(fs::read(&p).unwrap(), vec![1, 2, 3]);
        assert_eq!(fs::read(&other).unwrap(), b"user data");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn never_writes_executable_files() {
        let d = temp_dir("exe");
        // Windows drops trailing dots / spaces ("run2.bat." is run2.bat) and
        // reads "name:stream" as an alternate stream: refused as well.
        for name in [
            "run.bat",
            "x.EXE",
            "a.Cmd",
            "s.ps1",
            "l.lnk",
            "run2.bat.",
            "run3.cmd ",
            "run4.vbs. .",
            "dump.bin:stream",
        ] {
            let p = d.join(name);
            assert!(
                write_file_safely(&p, &[0]).is_err(),
                "{name} must be refused"
            );
        }
        assert!(write_file_safely(&d.join("ok.bin"), &[0]).is_ok());
        assert!(write_file_safely(&d.join("noext"), &[0]).is_ok());
        let mut names: Vec<String> = fs::read_dir(&d)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(names, vec!["noext", "ok.bin"]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn save_refuses_file1_and_tracks_saved_path() {
        let d = temp_dir("save");
        let f1 = d.join("ori.bin");
        fs::write(&f1, [0, 0]).unwrap();
        let mut b = loaded(&[0, 0], &[0, 1]);
        b.file1_path = f1.to_string_lossy().to_string();
        assert!(b.save_data(&b.file1_path.to_uppercase()).is_err());

        let out = d.join("mod.bin").to_string_lossy().to_string();
        let (data, generation) = b.save_data(&out).unwrap();
        write_file_safely(Path::new(&out), &data).unwrap();
        let st = b.saved(&out, data, generation);
        assert!(!st.dirty);
        assert_eq!(b.saved_path, out);

        // A save that ends after other files were opened changes nothing.
        let (data, generation) = b.save_data(&out).unwrap();
        b.generation += 1;
        b.saved_path.clear();
        b.saved(&out, data, generation);
        assert!(b.saved_path.is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn files_too_large_are_not_read() {
        let d = temp_dir("big");
        let p = d.join("dump.bin");
        fs::write(&p, [0u8; 10]).unwrap();
        let p = p.to_string_lossy().to_string();
        assert_eq!(read_limited(&p, "File 1", 10).unwrap().len(), 10);
        let err = read_limited(&p, "File 1", 9).unwrap_err();
        assert!(err.contains("too large"), "{err}");
        let _ = fs::remove_dir_all(&d);
    }

    /// Manual check on real dumps:
    /// HEXREGIUS_DUMP=ori.bin [HEXREGIUS_DUMP2=mod.bin] cargo test real_dump_maps -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_dump_maps() {
        let p1 = std::env::var("HEXREGIUS_DUMP").expect("set HEXREGIUS_DUMP");
        let f1 = fs::read(&p1).unwrap();
        let s = match std::env::var("HEXREGIUS_DUMP2") {
            Ok(p2) => analyze_buffers(&f1, &fs::read(p2).unwrap(), false),
            Err(_) => analyze_buffers(&f1, &f1, true),
        };
        let det = s
            .map_candidates
            .iter()
            .filter(|m| m.confidence == "detected")
            .count();
        let pot = s
            .map_candidates
            .iter()
            .filter(|m| m.confidence == "potential")
            .count();
        eprintln!("maps: {} detected, {} potential", det, pot);
        if !s.single_file_mode {
            let (all, _) = detect_single_file_maps(&f1);
            eprintln!(
                "sizes {} / {} | diff blocks {} | diff bytes {} | maps in file 1: {}",
                s.file1_size,
                s.file2_size,
                s.blocks.len(),
                s.total_diff_bytes,
                all.len()
            );
            for b in s.blocks.iter().take(25) {
                let near = all
                    .iter()
                    .filter(|m| {
                        m.offset < b.offset + b.length + 64 && m.offset + m.length + 64 > b.offset
                    })
                    .map(|m| {
                        format!(
                            "{:#x}+{} {}x{} {}",
                            m.offset, m.length, m.suggested_cols, m.suggested_rows, m.method
                        )
                    })
                    .collect::<Vec<_>>();
                eprintln!(
                    "  block {:#08x} len {:>4} changed {:>4}  near maps: {:?}",
                    b.offset, b.length, b.changed_bytes, near
                );
            }
        }
    }

    /// Measurement tool: exports a sample of maps (decoded values) for
    /// a preview sheet (map-sheet.html).
    /// HEXREGIUS_DUMP=dump.bin HEXREGIUS_OUT=folder cargo test map_preview_sheet -- --ignored
    #[test]
    #[ignore]
    fn map_preview_sheet() {
        let p = std::env::var("HEXREGIUS_DUMP").expect("set HEXREGIUS_DUMP");
        let out = std::env::var("HEXREGIUS_OUT").expect("set HEXREGIUS_OUT");
        let buf = fs::read(&p).unwrap();
        let t = std::time::Instant::now();
        let (all_maps, _) = detect_single_file_maps(&buf);
        eprintln!("detection: {:?}", t.elapsed());
        // HEXREGIUS_METHOD=header|blind: only show these maps on the sheet
        let only = std::env::var("HEXREGIUS_METHOD").ok();
        let maps: Vec<DiffBlock> = all_maps
            .iter()
            .filter(|m| only.as_deref().is_none_or(|o| m.method == o))
            .cloned()
            .collect();
        let count = |m: &str, c: &str| {
            maps.iter()
                .filter(|x| x.method == m && x.confidence == c)
                .count()
        };
        let step = (maps.len() as f64 / 60.0).max(1.0);
        let sample: Vec<_> = (0..maps.len().min(60))
            .map(|i| &maps[(i as f64 * step) as usize])
            .collect();
        let items: Vec<serde_json::Value> = sample
            .iter()
            .map(|m| {
                let vals: Vec<u16> = (0..m.suggested_cols * m.suggested_rows)
                    .map(|i| read_u16_at(&buf, m.offset + i * 2, m.big_endian))
                    .collect();
                serde_json::json!({
                    "offset": m.offset, "cols": m.suggested_cols, "rows": m.suggested_rows,
                    "confidence": m.confidence, "method": m.method, "score": m.map_score, "values": vals
                })
            })
            .collect();
        let data = serde_json::json!({
            "file": std::path::Path::new(&p).file_name().unwrap().to_string_lossy(),
            "total": maps.len(),
            "header_detected": count("header", "detected"),
            "blind_detected": count("blind", "detected"),
            "blind_potential": count("blind", "potential"),
            "maps": items,
        });
        fs::write(format!("{out}/maps.js"), format!("window.MAPS = {data};")).unwrap();
        eprintln!(
            "{} maps: header {} | blind detected {} | blind potential {}",
            maps.len(),
            count("header", "detected"),
            count("blind", "detected"),
            count("blind", "potential")
        );
    }

    #[test]
    fn diff_block_confidence_follows_smoothness() {
        // 16 x 12 16-bit values: smooth ramp -> detected; sawtooth values -> potential
        let base = vec![0u8; 2048];
        let mut smooth = base.clone();
        let mut jagged = base.clone();
        for r in 0..12 {
            for c in 0..16 {
                let i = 100 + (r * 16 + c) * 2;
                let v = (1000 + r * 40 + c * 25) as u16;
                smooth[i..i + 2].copy_from_slice(&v.to_le_bytes());
                let w: u16 = if (r + c) % 2 == 0 { 300 } else { 9000 };
                jagged[i..i + 2].copy_from_slice(&w.to_le_bytes());
            }
        }
        let s = analyze_buffers(&base, &smooth, false);
        assert_eq!(s.map_candidates.len(), 1);
        assert_eq!(s.map_candidates[0].confidence, "detected");
        assert!(s.map_candidates[0].map_score >= 80.0);

        let j = analyze_buffers(&base, &jagged, false);
        assert_eq!(
            j.map_candidates.len(),
            1,
            "irregular maps are kept, not removed"
        );
        assert_eq!(j.map_candidates[0].confidence, "potential");
        // Blocks that are not maps have no confidence.
        assert!(
            j.blocks
                .iter()
                .filter(|b| !b.is_map_candidate)
                .all(|b| b.confidence == "none")
        );
    }

    #[test]
    fn single_file_header_maps_are_detected() {
        // Neutral background (00): only the map with a header must be found.
        let mut buf = vec![0u8; 16 * 1024];
        let m = with_header(16, 12, false);
        buf[2000..2000 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&buf);
        let hit = maps
            .iter()
            .find(|x| x.offset == 2000 + 4 + 16 * 2 + 12 * 2)
            .unwrap_or_else(|| {
                panic!(
                    "header map not found, maps: {:?}",
                    maps.iter()
                        .map(|x| (x.offset, x.suggested_cols, x.suggested_rows, x.confidence))
                        .collect::<Vec<_>>()
                )
            });
        assert_eq!(hit.confidence, "detected");
    }

    #[test]
    fn compare_shows_only_modified_real_maps() {
        // Two real 16x12 maps with a header; only the second one is modified
        // (a few cells in the middle), plus one isolated modified byte outside the maps.
        let mut f1 = vec![0u8; 8192];
        let m = with_header(16, 12, false);
        f1[1000..1000 + m.len()].copy_from_slice(&m);
        f1[4000..4000 + m.len()].copy_from_slice(&m);
        let mut f2 = f1.clone();
        let data2 = 4000 + 4 + 16 * 2 + 12 * 2;
        for cell in [40usize, 41, 56, 57] {
            let o = data2 + cell * 2;
            let v = u16::from_le_bytes([f2[o], f2[o + 1]]) + 120;
            f2[o..o + 2].copy_from_slice(&v.to_le_bytes());
        }
        f2[7000] = 0x55;

        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.map_candidates.len(), 1, "only the modified map");
        let mm = &s.map_candidates[0];
        assert_eq!(
            (mm.offset, mm.suggested_cols, mm.suggested_rows),
            (data2, 16, 12)
        );
        assert_eq!(mm.method, "header");
        assert!(
            mm.changed_bytes >= 4 && mm.changed_bytes <= 8,
            "changed {}",
            mm.changed_bytes
        );
        assert!(mm.max_diff_pct.is_some_and(|p| p > 0.0));
    }

    #[test]
    fn axis_only_change_is_a_modified_map() {
        // One breakpoint of the column axis changed (still increasing), no value.
        let mut f1 = vec![0u8; 8192];
        let m = with_header(16, 12, false);
        f1[1000..1000 + m.len()].copy_from_slice(&m);
        let mut f2 = f1.clone();
        let col_axis = 1000 + 4;
        let bp = col_axis + 3 * 2; // 4th breakpoint: 1250 -> 1260
        f2[bp..bp + 2].copy_from_slice(&1260u16.to_le_bytes());

        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.total_diff_bytes, 1);
        let mm = s
            .map_candidates
            .iter()
            .find(|x| x.method == "header")
            .expect("map with a changed axis must be listed");
        assert_eq!(mm.offset, 1000 + 4 + 16 * 2 + 12 * 2);
        assert_eq!((mm.changed_bytes, mm.axes_changed), (1, 1));
    }

    #[test]
    fn diff_blocks_are_capped_counters_are_not() {
        // One byte in four changed: 50 000 isolated blocks.
        let f1 = vec![0u8; 200_000];
        let mut f2 = f1.clone();
        for k in (0..f2.len()).step_by(4) {
            f2[k] = 1;
        }
        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.total_blocks, 50_000);
        assert_eq!(s.blocks.len(), MAX_DIFF_BLOCKS);
        assert_eq!(s.total_diff_bytes, 50_000);
        assert!(
            s.minimap_bins.iter().all(|&b| b > 0),
            "minimap covers every block"
        );
    }

    #[test]
    fn percent_change_keeps_sign_and_zero_reference() {
        assert_eq!(pct_change(-100.0, -50.0), Some(50.0));
        assert_eq!(pct_change(100.0, 50.0), Some(-50.0));
        assert_eq!(pct_change(0.0, 7.0), None);
    }

    #[test]
    fn change_stats_keeps_the_sign_and_counts() {
        let st =
            change_stats([(100.0, 110.0), (200.0, 180.0), (50.0, 50.0), (0.0, 9.0)].into_iter());
        // +10 % and -10 %: average 0; 0 -> 9 has no % but is a rise.
        assert_eq!(
            st,
            ChangeStats {
                max_pct: Some(10.0),
                mean_pct: Some(0.0),
                raised: 2,
                lowered: 1,
            }
        );
        let up = change_stats([(100.0, 110.0), (100.0, 130.0)].into_iter());
        assert_eq!(up.mean_pct, Some(20.0));
        // Signed values: -100 -> -50 is a rise of 50 %.
        let neg = change_stats([(-100.0, -50.0)].into_iter());
        assert_eq!((neg.mean_pct, neg.raised, neg.lowered), (Some(50.0), 1, 0));
        // Nothing changed: no percentage, no count.
        assert_eq!(
            change_stats([(5.0, 5.0)].into_iter()),
            ChangeStats::default()
        );
    }

    #[test]
    fn max_percent_has_no_value_from_zero() {
        // Only changes from 0: no percentage (was 25500 % for 00 -> FF).
        assert_eq!(max_pct_change([(0.0, 255.0), (0.0, 1.0)].into_iter()), None);
        // Unchanged pairs are not changes, even from 0.
        assert_eq!(max_pct_change([(0.0, 0.0), (5.0, 5.0)].into_iter()), None);
        // A change from 0 does not hide the others.
        assert_eq!(
            max_pct_change([(0.0, 255.0), (200.0, 100.0), (10.0, 11.0)].into_iter()),
            Some(50.0)
        );
    }

    #[test]
    fn diff_block_percent_from_zero_is_none() {
        let f1 = vec![0u8; 64];
        let mut f2 = f1.clone();
        f2[10] = 0xFF;
        f2[40] = 0x10;
        let mut f3 = f2.clone();
        f3[40] = 0x18; // 0x10 -> 0x18: +50 %
        let s = analyze_buffers(&f1, &f2, false);
        assert!(s.blocks.iter().all(|b| b.max_diff_pct.is_none()));
        let s = analyze_buffers(&f2, &f3, false);
        assert_eq!(s.blocks.len(), 1);
        assert_eq!(s.blocks[0].max_diff_pct, Some(50.0));
    }

    #[test]
    fn map_with_values_only_from_zero_has_no_percent() {
        // Header map whose changed cell was 0 in File 1: no "max 0 %".
        let w = |v: u16| v.to_le_bytes();
        let (cols, rows) = (9usize, 13usize);
        let mut m = Vec::new();
        m.extend_from_slice(&w(cols as u16));
        m.extend_from_slice(&w(rows as u16));
        for c in 0..cols {
            m.extend_from_slice(&w((500 + c * 250) as u16));
        }
        for r in 0..rows {
            m.extend_from_slice(&w((20 + r * 10) as u16));
        }
        let data = m.len();
        for r in 0..rows {
            for c in 0..cols {
                m.extend_from_slice(&w((r * 30 + c * 20) as u16));
            }
        }
        let mut f1 = vec![0u8; 4096];
        f1[500..500 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&f1);
        assert!(maps.iter().any(|x| x.method == "header"), "header map");
        // Cell (0, 0) holds 0; set it to 40.
        let cell = 500 + data;
        let mut f2 = f1.clone();
        f2[cell..cell + 2].copy_from_slice(&w(40));
        let s = analyze_buffers(&f1, &f2, false);
        let mm = s
            .map_candidates
            .iter()
            .find(|x| x.method == "header")
            .unwrap();
        assert_eq!(mm.changed_bytes, 1);
        assert_eq!(mm.max_diff_pct, None);
    }

    #[test]
    fn signed_maps_percent_is_read_signed() {
        // Signed header map: one cell -100 -> -50 is a 50 % change (read as
        // u16, 65436 -> 65486 gave ~0.1 %).
        let w = |v: i16| v.to_le_bytes();
        let (cols, rows) = (9usize, 13usize);
        let mut m = Vec::new();
        m.extend_from_slice(&w(cols as i16));
        m.extend_from_slice(&w(rows as i16));
        for c in 0..cols {
            m.extend_from_slice(&w((500 + c * 250) as i16));
        }
        for r in 0..rows {
            m.extend_from_slice(&w((20 + r * 10) as i16));
        }
        let data = m.len();
        for r in 0..rows {
            for c in 0..cols {
                m.extend_from_slice(&w(-400 + (r * 30 + c * 20) as i16));
            }
        }
        let mut f1 = vec![0u8; 4096];
        f1[500..500 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&f1);
        let found = maps
            .iter()
            .find(|x| x.method == "header")
            .expect("header map");
        assert!(found.signed, "test map must be read signed");
        // Cell (r=5, c=0) is -400 + 150 = -250; make it -125 (+50 %).
        let cell = 500 + data + (5 * cols) * 2;
        let mut f2 = f1.clone();
        f2[cell..cell + 2].copy_from_slice(&w(-125));
        let s = analyze_buffers(&f1, &f2, false);
        let mm = s
            .map_candidates
            .iter()
            .find(|x| x.method == "header")
            .unwrap();
        assert_eq!(mm.max_diff_pct, Some(50.0));
    }

    #[test]
    fn diff_zone_of_16_bit_values_is_not_read_as_8_bit() {
        // Every value raised by about 2 %: the high byte of the value at one
        // end does not change, so the differing bytes are an odd number.
        for (cols, rows, be) in [(10, 5, false), (10, 5, true), (8, 6, false), (8, 6, true)] {
            let map = smooth_map(cols, rows, be);
            let mut f1 = vec![0u8; 4096];
            f1[1000..1000 + map.len()].copy_from_slice(&map);
            let mut f2 = f1.clone();
            for k in (1000..1000 + map.len()).step_by(2) {
                let v = read_u16_at(&f1, k, be);
                let v = v + v / 50;
                f2[k..k + 2].copy_from_slice(&if be { v.to_be_bytes() } else { v.to_le_bytes() });
            }
            let differing: Vec<usize> = (0..f1.len()).filter(|&k| f1[k] != f2[k]).collect();
            let span = differing[differing.len() - 1] - differing[0] + 1;
            assert_eq!(span % 2, 1, "{cols}x{rows} be {be}: the case tested");

            let s = analyze_buffers(&f1, &f2, false);
            let m = s.map_candidates.iter().find(|m| m.offset == 1000);
            let m = m.unwrap_or_else(|| panic!("{cols}x{rows} be {be}: no zone at 1000"));
            assert_eq!(m.length, cols * rows * 2, "16-bit values");
            assert_eq!(m.suggested_cols * m.suggested_rows, cols * rows);
            // Its values, not its bytes: all raised by about 2 %.
            assert_eq!(m.big_endian, be, "{cols}x{rows} be {be}: byte order");
            assert_eq!((m.raised, m.lowered), (cols * rows, 0));
            assert!(m.max_diff_pct.is_some_and(|p| (1.5..=2.0).contains(&p)));
        }
    }

    #[test]
    fn diff_zone_of_8_bit_values_keeps_its_size() {
        // A smooth 11x9 map of bytes, entirely changed: 99 bytes.
        let mut f1 = vec![0u8; 4096];
        for r in 0..9usize {
            for c in 0..11usize {
                f1[1000 + r * 11 + c] = (40 + r * 9 + c * 6) as u8;
            }
        }
        let mut f2 = f1.clone();
        for b in &mut f2[1000..1099] {
            *b += 3;
        }
        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.blocks.len(), 1);
        let b = &s.blocks[0];
        assert_eq!((b.offset, b.length, b.confidence), (1000, 99, "detected"));
        assert_eq!(b.suggested_cols * b.suggested_rows, 99);
    }

    #[test]
    fn a_text_image_cut_short_is_opened_with_a_warning() {
        let d = temp_dir("cut");
        let p = d.join("flash.hex");
        let path = p.to_string_lossy().to_string();
        fs::write(&p, ":0200000001 02FB\n".replace(' ', "")).unwrap();
        let files = LoadedFiles::read(&path, None).unwrap();
        assert_eq!(files.file1_bytes, vec![1, 2]);
        let w = files.analyze().warnings;
        assert!(w.len() == 1 && w[0].contains("end-of-file"), "{w:?}");
        fs::write(&p, ":020000000102FB\n:00000001FF\n").unwrap();
        let files = LoadedFiles::read(&path, None).unwrap();
        assert!(files.analyze().warnings.is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn small_diff_blocks_are_not_map_candidates() {
        // 16 differing bytes: previously flagged as "4x2 map".
        let f1 = vec![0u8; 64];
        let mut f2 = f1.clone();
        for b in &mut f2[10..26] {
            *b = 7;
        }
        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.blocks.len(), 1);
        assert!(s.map_candidates.is_empty());

        // 16x12 16-bit values: a real map.
        let mut f3 = vec![0u8; 1024];
        for b in &mut f3[100..100 + 384] {
            *b = 3;
        }
        let s = analyze_buffers(&vec![0u8; 1024], &f3, false);
        assert_eq!(s.map_candidates.len(), 1);
        assert_eq!(
            (
                s.map_candidates[0].suggested_cols,
                s.map_candidates[0].suggested_rows
            ),
            (16, 12)
        );
    }
}
