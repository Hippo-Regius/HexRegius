use serde::Serialize;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

const MINIMAP_BINS: usize = 1024;

#[derive(Serialize, Clone)]
pub struct DiffBlock {
    pub offset: usize,
    pub length: usize,
    pub file1_hex: String,
    pub file2_hex: String,
    pub is_map_candidate: bool,
    pub suggested_cols: usize,
    pub suggested_rows: usize,
    pub max_diff_pct: f64,
}

#[derive(Serialize)]
pub struct CompareSummary {
    pub single_file_mode: bool,
    pub file1_size: usize,
    pub file2_size: usize,
    pub total_diff_bytes: usize,
    pub similarity_pct: f64,
    pub blocks: Vec<DiffBlock>,
    pub map_candidates: Vec<DiffBlock>,
    pub minimap_bins: Vec<u8>,
}

#[derive(Serialize)]
pub struct HexRow {
    pub offset: usize,
    pub file1_bytes: Vec<Option<u8>>,
    pub file2_bytes: Vec<Option<u8>>,
    pub diffs: Vec<bool>,
    pub user_edited: Vec<bool>,
}

#[derive(Serialize)]
pub struct DecodedMap3D {
    pub rows: usize,
    pub cols: usize,
    pub file1_grid: Vec<Vec<f64>>,
    pub file2_grid: Vec<Vec<f64>>,
    pub diff_abs_grid: Vec<Vec<f64>>,
    pub diff_pct_grid: Vec<Vec<f64>>,
    pub min_val: f64,
    pub max_val: f64,
}

#[derive(Serialize)]
pub struct Window2DData {
    pub start_offset: usize,
    pub byte_length: usize,
    pub step_bytes: usize,
    pub file_max_size: usize,
    pub file1_values: Vec<Option<f64>>,
    pub file2_values: Vec<Option<f64>>,
    pub diffs: Vec<bool>,
}

#[derive(Clone)]
pub struct ByteChange {
    pub offset: usize,
    pub old_val: u8,
    pub new_val: u8,
}

#[derive(Serialize, Clone)]
pub struct EditorStatus {
    pub single_file_mode: bool,
    pub dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
    pub edited_bytes: usize,
    pub file1_size: usize,
    pub file2_size: usize,
}

#[derive(Serialize)]
pub struct UndoRedoResult {
    pub status: EditorStatus,
    pub focus_offset: Option<usize>,
}

#[derive(Serialize)]
pub struct BatchEditResult {
    pub count: usize,
    pub target_offset: Option<usize>,
    pub status: EditorStatus,
}

#[derive(Default)]
pub struct EditorBuffer {
    pub loaded: bool,
    pub single_file_mode: bool,
    pub file1_path: String,
    pub file2_path: String,
    pub file1_bytes: Vec<u8>,
    pub base_target_bytes: Vec<u8>,
    pub saved_target_bytes: Vec<u8>,
    pub target_bytes: Vec<u8>,
    pub undo_stack: Vec<Vec<ByteChange>>,
    pub redo_stack: Vec<Vec<ByteChange>>,
}

pub struct AppState(pub Mutex<EditorBuffer>);

impl Default for AppState {
    fn default() -> Self {
        Self(Mutex::new(EditorBuffer::default()))
    }
}

impl EditorBuffer {
    pub fn matches_paths(&self, file1_path: &str, file2_path: Option<&str>) -> bool {
        if !self.loaded || self.file1_path != file1_path {
            return false;
        }
        match file2_path {
            Some(p2) if !p2.is_empty() => !self.single_file_mode && self.file2_path == p2,
            _ => self.single_file_mode,
        }
    }

    pub fn status(&self) -> EditorStatus {
        let edited_bytes = self
            .target_bytes
            .iter()
            .zip(self.base_target_bytes.iter())
            .filter(|(a, b)| a != b)
            .count()
            + self.target_bytes.len().abs_diff(self.base_target_bytes.len());

        let (f1_size, f2_size) = if self.single_file_mode {
            (self.target_bytes.len(), 0)
        } else {
            (self.file1_bytes.len(), self.target_bytes.len())
        };

        EditorStatus {
            single_file_mode: self.single_file_mode,
            dirty: self.loaded && self.target_bytes != self.saved_target_bytes,
            can_undo: !self.undo_stack.is_empty(),
            can_redo: !self.redo_stack.is_empty(),
            edited_bytes,
            file1_size: f1_size,
            file2_size: f2_size,
        }
    }

    pub fn load_files(
        &mut self,
        file1_path: &str,
        file2_path: Option<&str>,
    ) -> Result<CompareSummary, String> {
        let f1 = fs::read(file1_path).map_err(|e| format!("Error reading File 1: {}", e))?;

        match file2_path {
            Some(p2) if !p2.trim().is_empty() => {
                let f2 = fs::read(p2).map_err(|e| format!("Error reading File 2: {}", e))?;
                self.loaded = true;
                self.single_file_mode = false;
                self.file1_path = file1_path.to_string();
                self.file2_path = p2.to_string();
                self.file1_bytes = f1;
                self.base_target_bytes = f2.clone();
                self.saved_target_bytes = f2.clone();
                self.target_bytes = f2;
                self.undo_stack.clear();
                self.redo_stack.clear();

                Ok(analyze_buffers(&self.file1_bytes, &self.target_bytes, false))
            }
            _ => {
                self.loaded = true;
                self.single_file_mode = true;
                self.file1_path = file1_path.to_string();
                self.file2_path.clear();
                self.file1_bytes = f1.clone();
                self.base_target_bytes = f1.clone();
                self.saved_target_bytes = f1.clone();
                self.target_bytes = f1;
                self.undo_stack.clear();
                self.redo_stack.clear();

                Ok(analyze_buffers(&self.file1_bytes, &self.target_bytes, true))
            }
        }
    }

    pub fn reanalyze(&self) -> Result<CompareSummary, String> {
        if !self.loaded {
            return Err("No binary file loaded".into());
        }
        Ok(analyze_buffers(
            &self.file1_bytes,
            &self.target_bytes,
            self.single_file_mode,
        ))
    }

    pub fn edit_byte(&mut self, offset: usize, new_val: u8) -> Result<EditorStatus, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if offset >= self.target_bytes.len() {
            return Err("Offset out of bounds".into());
        }
        let old_val = self.target_bytes[offset];
        if old_val != new_val {
            self.target_bytes[offset] = new_val;
            self.undo_stack.push(vec![ByteChange {
                offset,
                old_val,
                new_val,
            }]);
            self.redo_stack.clear();
        }
        Ok(self.status())
    }

    pub fn undo(&mut self) -> Result<UndoRedoResult, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if let Some(batch) = self.undo_stack.pop() {
            let focus_offset = batch.first().map(|c| c.offset);
            for change in batch.iter().rev() {
                if change.offset < self.target_bytes.len() {
                    self.target_bytes[change.offset] = change.old_val;
                }
            }
            self.redo_stack.push(batch);
            Ok(UndoRedoResult {
                status: self.status(),
                focus_offset,
            })
        } else {
            Ok(UndoRedoResult {
                status: self.status(),
                focus_offset: None,
            })
        }
    }

    pub fn redo(&mut self) -> Result<UndoRedoResult, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if let Some(batch) = self.redo_stack.pop() {
            let focus_offset = batch.last().map(|c| c.offset);
            for change in &batch {
                if change.offset < self.target_bytes.len() {
                    self.target_bytes[change.offset] = change.new_val;
                }
            }
            self.undo_stack.push(batch);
            Ok(UndoRedoResult {
                status: self.status(),
                focus_offset,
            })
        } else {
            Ok(UndoRedoResult {
                status: self.status(),
                focus_offset: None,
            })
        }
    }

    pub fn find_bytes(
        &self,
        pattern: &[u8],
        start_offset: usize,
        backward: bool,
    ) -> Result<Option<usize>, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if pattern.is_empty() || pattern.len() > self.target_bytes.len() {
            return Ok(None);
        }

        let len = self.target_bytes.len();
        let pat_len = pattern.len();

        if !backward {
            let start = start_offset.min(len);
            if start + pat_len <= len {
                if let Some(rel) = self.target_bytes[start..]
                    .windows(pat_len)
                    .position(|w| w == pattern)
                {
                    return Ok(Some(start + rel));
                }
            }
            let wrap_end = (start + pat_len.saturating_sub(1)).min(len);
            if wrap_end >= pat_len {
                if let Some(pos) = self.target_bytes[..wrap_end]
                    .windows(pat_len)
                    .position(|w| w == pattern)
                {
                    return Ok(Some(pos));
                }
            }
            Ok(None)
        } else {
            let end = start_offset.saturating_add(pat_len).min(len);
            if end >= pat_len {
                if let Some(pos) = self.target_bytes[..end]
                    .windows(pat_len)
                    .rposition(|w| w == pattern)
                {
                    return Ok(Some(pos));
                }
            }
            if let Some(pos) = self
                .target_bytes
                .windows(pat_len)
                .rposition(|w| w == pattern)
            {
                return Ok(Some(pos));
            }
            Ok(None)
        }
    }

    pub fn replace_bytes(
        &mut self,
        find_pattern: &[u8],
        replace_pattern: &[u8],
        offset: usize,
        replace_all: bool,
    ) -> Result<BatchEditResult, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if find_pattern.is_empty() {
            return Err("Find pattern cannot be empty".into());
        }
        if find_pattern.len() != replace_pattern.len() {
            return Err("Replace pattern must have the same byte length as Find pattern".into());
        }

        let pat_len = find_pattern.len();
        let len = self.target_bytes.len();

        if replace_all {
            let mut changes = Vec::new();
            let mut count = 0usize;
            let mut first_offset = None;
            let mut i = 0usize;

            while i + pat_len <= len {
                if &self.target_bytes[i..i + pat_len] == find_pattern {
                    for j in 0..pat_len {
                        let old_val = self.target_bytes[i + j];
                        let new_val = replace_pattern[j];
                        if old_val != new_val {
                            self.target_bytes[i + j] = new_val;
                            changes.push(ByteChange {
                                offset: i + j,
                                old_val,
                                new_val,
                            });
                        }
                    }
                    if first_offset.is_none() {
                        first_offset = Some(i);
                    }
                    count += 1;
                    i += pat_len;
                } else {
                    i += 1;
                }
            }

            if !changes.is_empty() {
                self.undo_stack.push(changes);
                self.redo_stack.clear();
            }

            return Ok(BatchEditResult {
                count,
                target_offset: first_offset,
                status: self.status(),
            });
        }

        let match_pos =
            if offset + pat_len <= len && &self.target_bytes[offset..offset + pat_len] == find_pattern {
                Some(offset)
            } else {
                self.find_bytes(find_pattern, offset, false)?
            };

        if let Some(pos) = match_pos {
            let mut changes = Vec::new();
            for j in 0..pat_len {
                let old_val = self.target_bytes[pos + j];
                let new_val = replace_pattern[j];
                if old_val != new_val {
                    self.target_bytes[pos + j] = new_val;
                    changes.push(ByteChange {
                        offset: pos + j,
                        old_val,
                        new_val,
                    });
                }
            }
            if !changes.is_empty() {
                self.undo_stack.push(changes);
                self.redo_stack.clear();
            }
            let next_pos = self
                .find_bytes(find_pattern, pos + pat_len, false)?
                .or(Some(pos));
            Ok(BatchEditResult {
                count: 1,
                target_offset: next_pos,
                status: self.status(),
            })
        } else {
            Ok(BatchEditResult {
                count: 0,
                target_offset: None,
                status: self.status(),
            })
        }
    }

    pub fn fill_range(
        &mut self,
        start_offset: usize,
        end_offset: usize,
        fill_byte: u8,
    ) -> Result<BatchEditResult, String> {
        if !self.loaded || self.target_bytes.is_empty() {
            return Err("No binary loaded".into());
        }
        if start_offset > end_offset {
            return Err("Start offset must be less than or equal to End offset".into());
        }
        let max_idx = self.target_bytes.len() - 1;
        if start_offset > max_idx {
            // Auparavant le debut etait ramene sur le dernier octet : le remplissage
            // modifiait alors un octet que l'interface n'affichait pas comme modifie.
            return Err("Start offset is beyond the end of the file".into());
        }
        let start = start_offset;
        let end = end_offset.min(max_idx);

        let mut changes = Vec::new();
        for idx in start..=end {
            let old_val = self.target_bytes[idx];
            if old_val != fill_byte {
                self.target_bytes[idx] = fill_byte;
                changes.push(ByteChange {
                    offset: idx,
                    old_val,
                    new_val: fill_byte,
                });
            }
        }

        if !changes.is_empty() {
            self.undo_stack.push(changes);
            self.redo_stack.clear();
        }

        Ok(BatchEditResult {
            count: end - start + 1,
            target_offset: Some(start),
            status: self.status(),
        })
    }

    /// Remplace le buffer edite par celui de l'interface (source de verite).
    /// Garantit que ce qui est enregistre est exactement ce que l'utilisateur voit.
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
        if data != self.target_bytes {
            self.target_bytes = data;
            // Les piles annuler/retablir cote Rust ne correspondent plus au contenu.
            self.undo_stack.clear();
            self.redo_stack.clear();
        }
        Ok(self.status())
    }

    pub fn save_edited_file(&mut self, save_path: &str) -> Result<EditorStatus, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if !self.single_file_mode && !self.file1_path.is_empty() && same_file(save_path, &self.file1_path)
        {
            return Err("Cannot overwrite File 1 while comparing. Choose a different file.".into());
        }
        fs::write(save_path, &self.target_bytes)
            .map_err(|e| format!("Failed to save binary: {}", e))?;
        self.saved_target_bytes = self.target_bytes.clone();
        Ok(self.status())
    }
}

/// Compare deux chemins en resolvant la casse / les `..` / les liens (Windows :
/// "C:\a.bin" et "c:\A.BIN" designent le meme fichier).
fn same_file(a: &str, b: &str) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => Path::new(a) == Path::new(b) || a.eq_ignore_ascii_case(b),
    }
}

fn format_hex_preview(bytes: &[u8], max_len: usize) -> String {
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
    let items = if byte_len >= 12 && byte_len % 2 == 0 {
        byte_len / 2
    } else {
        byte_len
    };

    if items < 6 {
        return (items.max(1), 1, false);
    }

    let common_widths = [16, 12, 20, 24, 10, 8, 21, 14, 18, 32, 6, 4];
    for &w in &common_widths {
        if items % w == 0 && (items / w) >= 2 {
            return (w, items / w, true);
        }
    }

    let sqrt = (items as f64).sqrt() as usize;
    for w in (3..=sqrt).rev() {
        if items % w == 0 {
            return (items / w, w, items >= 12);
        }
    }

    (items.min(16), (items + 15) / 16, items >= 16)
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
            map_candidates,
            minimap_bins,
        };
    }

    let max_len = f1.len().max(f2.len());
    let min_len = f1.len().min(f2.len());

    let mut total_diff_bytes = 0usize;
    let mut blocks = Vec::new();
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

            let len = end - start;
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

            let mut max_pct = 0.0f64;
            for (&a, &b) in f1_slice.iter().zip(f2_slice.iter()) {
                let denom = (a as f64).max(1.0);
                let pct = ((b as f64 - a as f64).abs() / denom) * 100.0;
                if pct > max_pct {
                    max_pct = pct;
                }
            }

            let (cols, rows, is_map) = guess_grid_dimensions(len);

            blocks.push(DiffBlock {
                offset: start,
                length: len,
                file1_hex: format_hex_preview(f1_slice, 16),
                file2_hex: format_hex_preview(f2_slice, 16),
                is_map_candidate: is_map,
                suggested_cols: cols,
                suggested_rows: rows,
                max_diff_pct: (max_pct * 10.0).round() / 10.0,
            });

            i = end;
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

    let map_candidates = blocks
        .iter()
        .filter(|b| b.is_map_candidate)
        .cloned()
        .collect();

    CompareSummary {
        single_file_mode: false,
        file1_size: f1.len(),
        file2_size: f2.len(),
        total_diff_bytes,
        similarity_pct,
        blocks,
        map_candidates,
        minimap_bins,
    }
}

fn read_u16_at(buf: &[u8], off: usize, big_endian: bool) -> u16 {
    if big_endian {
        u16::from_be_bytes([buf[off], buf[off + 1]])
    } else {
        u16::from_le_bytes([buf[off], buf[off + 1]])
    }
}

fn is_monotonic_u16_axis(buf: &[u8], off: usize, count: usize, big_endian: bool) -> bool {
    if count < 4 || count > 32 || off + count * 2 > buf.len() {
        return false;
    }
    let first = read_u16_at(buf, off, big_endian);
    let last = read_u16_at(buf, off + (count - 1) * 2, big_endian);
    if (first == 0 && last == 0) || last <= first {
        return false;
    }
    if last >= 0xFE00 || (last - first) < (count as u16) {
        return false;
    }

    let mut prev = first;
    let mut strict_steps = 0usize;
    for i in 1..count {
        let cur = read_u16_at(buf, off + i * 2, big_endian);
        if cur < prev || cur >= 0xFE00 {
            return false;
        }
        if cur > prev {
            strict_steps += 1;
        }
        prev = cur;
    }
    strict_steps * 4 >= count * 3
}

/// Score de "lissage" d'une surface u16 (valeurs deja decodees).
/// Renvoie le score (0-100) si le lissage atteint `min_smoothness`.
/// Sortie anticipee des que la somme des ecarts depasse la limite autorisee :
/// resultat identique a un calcul complet, mais bien plus rapide sur les
/// zones de code / donnees non cartographiques.
fn score_smooth_surface(
    vals: &[u16],
    start: usize,
    cols: usize,
    rows: usize,
    min_smoothness: f64,
) -> Option<f64> {
    let total_elems = cols * rows;
    if total_elems < 24 || cols < 2 || start + total_elems > vals.len() {
        return None;
    }
    let region = &vals[start..start + total_elems];
    let stats = RegionStats::default().extend(region);
    score_with_stats(region, cols, rows, stats, min_smoothness)
}

/// Min / max / nombre de valeurs 0x0000 ou 0xFFFF d'une zone.
#[derive(Clone, Copy)]
struct RegionStats {
    min_v: u16,
    max_v: u16,
    zero_or_ff: usize,
}

impl Default for RegionStats {
    fn default() -> Self {
        Self { min_v: u16::MAX, max_v: 0, zero_or_ff: 0 }
    }
}

impl RegionStats {
    fn extend(mut self, vals: &[u16]) -> Self {
        for &v in vals {
            self.min_v = self.min_v.min(v);
            self.max_v = self.max_v.max(v);
            self.zero_or_ff += (v == 0 || v == 0xFFFF) as usize;
        }
        self
    }
}

fn score_with_stats(
    region: &[u16],
    cols: usize,
    rows: usize,
    stats: RegionStats,
    min_smoothness: f64,
) -> Option<f64> {
    let total_elems = cols * rows;
    let RegionStats { min_v, max_v, zero_or_ff } = stats;
    let span = (max_v - min_v) as f64;
    if span < 12.0 || zero_or_ff * 3 > total_elems {
        return None;
    }

    let edges = rows * (cols - 1) + (rows - 1) * cols;
    // lissage = 1 - moyenne/span >= min  <=>  somme_ecarts <= (1 - min) * span * aretes
    let limit = (1.0 - min_smoothness) * span * edges as f64 * (1.0 + 1e-9);
    let mut step_sum = 0u64;

    for r in 0..rows {
        let row = &region[r * cols..(r + 1) * cols];
        for c in 0..cols - 1 {
            step_sum += row[c].abs_diff(row[c + 1]) as u64;
        }
        if r + 1 < rows {
            let next = &region[(r + 1) * cols..(r + 2) * cols];
            for c in 0..cols {
                step_sum += row[c].abs_diff(next[c]) as u64;
            }
        }
        if step_sum as f64 > limit {
            return None;
        }
    }

    let avg_step = step_sum as f64 / edges as f64;
    let smoothness = 1.0 - (avg_step / span).min(1.0);
    if smoothness >= min_smoothness {
        Some((smoothness * 1000.0).round() / 10.0)
    } else {
        None
    }
}

/// Lissage minimal pour une carto avec en-tete (dimensions + axes).
const MIN_SMOOTH_WITH_HEADER: f64 = 0.72;
/// Recherche "a l'aveugle" : score arrondi >= 82.0  <=>  lissage >= 0.8195.
const MIN_SMOOTH_BLIND: f64 = 0.8195;

fn detect_single_file_maps(buf: &[u8]) -> (Vec<DiffBlock>, Vec<u8>) {
    let mut maps = Vec::new();
    let mut minimap_bins = vec![0u8; MINIMAP_BINS];
    if buf.len() < 64 {
        return (maps, minimap_bins);
    }

    // Decodage unique des mots 16 bits (les offsets explores sont toujours pairs).
    let le_vals: Vec<u16> = buf
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let be_vals: Vec<u16> = le_vals.iter().map(|v| v.swap_bytes()).collect();
    let vals_for = |be: bool| if be { &be_vals } else { &le_vals };

    let allowed_dims = [6usize, 8, 10, 12, 14, 16, 20, 24];
    let common_shapes = [(16usize, 16usize), (16, 12), (12, 16), (12, 12), (10, 10), (8, 8)];
    let mut offset = 0usize;

    while offset + 48 <= buf.len() && maps.len() < 600 {
        if (buf[offset] == 0x00 || buf[offset] == 0xFF)
            && offset + 16 <= buf.len()
            && buf[offset..offset + 16].iter().all(|&b| b == buf[offset])
        {
            offset += 16;
            continue;
        }

        let mut matched: Option<(usize, usize, usize, f64)> = None;

        for &be in &[false, true] {
            if offset + 20 > buf.len() {
                continue;
            }
            let c_cand = read_u16_at(buf, offset, be) as usize;
            let r_cand = read_u16_at(buf, offset + 2, be) as usize;

            if allowed_dims.contains(&c_cand) && allowed_dims.contains(&r_cand) {
                let ax_x_off = offset + 4;
                let ax_y_off = ax_x_off + c_cand * 2;
                let data_off = ax_y_off + r_cand * 2;
                if is_monotonic_u16_axis(buf, ax_x_off, c_cand, be)
                    && is_monotonic_u16_axis(buf, ax_y_off, r_cand, be)
                {
                    if let Some(score) = score_smooth_surface(
                        vals_for(be),
                        data_off / 2,
                        c_cand,
                        r_cand,
                        MIN_SMOOTH_WITH_HEADER,
                    ) {
                        matched = Some((data_off, c_cand, r_cand, score));
                        break;
                    }
                }
            }
        }

        if matched.is_none() && offset % 4 == 0 {
            // Les formes testees commencent toutes au meme offset : leurs zones sont des
            // prefixes de 64/100/144/192/256 valeurs. On calcule min/max une seule fois.
            let start = offset / 2;
            let prefix_stats = |vals: &[u16]| -> [Option<RegionStats>; 5] {
                let mut out = [None; 5];
                let mut st = RegionStats::default();
                let mut done = 0usize;
                for (k, &n) in [64usize, 100, 144, 192, 256].iter().enumerate() {
                    if start + n > vals.len() {
                        break;
                    }
                    st = st.extend(&vals[start + done..start + n]);
                    done = n;
                    out[k] = Some(st);
                }
                out
            };
            let stats_le = prefix_stats(&le_vals);
            let stats_be = prefix_stats(&be_vals);
            let stats_idx = |n: usize| match n {
                64 => 0,
                100 => 1,
                144 => 2,
                192 => 3,
                _ => 4,
            };

            'shape_loop: for &(cols, rows) in &common_shapes {
                for &be in &[false, true] {
                    let n = cols * rows;
                    let stats = if be { &stats_be } else { &stats_le }[stats_idx(n)];
                    let Some(stats) = stats else { continue };
                    let region = &vals_for(be)[start..start + n];
                    if let Some(score) = score_with_stats(region, cols, rows, stats, MIN_SMOOTH_BLIND)
                    {
                        if score >= 82.0 {
                            matched = Some((offset, cols, rows, score));
                            break 'shape_loop;
                        }
                    }
                }
            }
        }

        if let Some((data_off, cols, rows, score)) = matched {
            let byte_len = cols * rows * 2;
            let slice = &buf[data_off..(data_off + byte_len).min(buf.len())];

            maps.push(DiffBlock {
                offset: data_off,
                length: byte_len,
                file1_hex: format_hex_preview(slice, 16),
                file2_hex: String::new(),
                is_map_candidate: true,
                suggested_cols: cols,
                suggested_rows: rows,
                max_diff_pct: score,
            });

            let start_bin = ((data_off as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
            let end_bin =
                (((data_off + byte_len) as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
            for b in start_bin..=end_bin.min(MINIMAP_BINS - 1) {
                minimap_bins[b] = 190;
            }

            offset = data_off + byte_len;
        } else {
            offset += 2;
        }
    }

    (maps, minimap_bins)
}

pub fn get_hex_window_from_slices(
    f1: &[u8],
    f2: &[u8],
    base_target: &[u8],
    single_file_mode: bool,
    start_row: usize,
    row_count: usize,
) -> Vec<HexRow> {
    let max_len = if single_file_mode {
        f2.len()
    } else {
        f1.len().max(f2.len())
    };
    let mut rows = Vec::with_capacity(row_count);

    for r in 0..row_count {
        let base = (start_row + r) * 16;
        if base >= max_len {
            break;
        }
        let mut file1_bytes = Vec::with_capacity(16);
        let mut file2_bytes = Vec::with_capacity(16);
        let mut diffs = Vec::with_capacity(16);
        let mut user_edited = Vec::with_capacity(16);

        for c in 0..16 {
            let idx = base + c;
            let b1 = if single_file_mode {
                None
            } else {
                f1.get(idx).copied()
            };
            let b2 = f2.get(idx).copied();
            let bt = base_target.get(idx).copied();

            file1_bytes.push(b1);
            file2_bytes.push(b2);
            diffs.push(!single_file_mode && b1 != b2);
            user_edited.push(b2.is_some() && b2 != bt);
        }

        rows.push(HexRow {
            offset: base,
            file1_bytes,
            file2_bytes,
            diffs,
            user_edited,
        });
    }
    rows
}

fn read_file_window(path: &str, offset: usize, len: usize) -> Result<(usize, Vec<u8>), String> {
    let mut file = fs::File::open(path).map_err(|e| format!("Failed to open file: {}", e))?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len() as usize;
    if offset >= file_len || len == 0 {
        return Ok((file_len, Vec::new()));
    }
    let to_read = len.min(file_len - offset);
    file.seek(SeekFrom::Start(offset as u64))
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(to_read);
    file.take(to_read as u64)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    Ok((file_len, buf))
}

fn decode_sample(buf: &[u8], rel: usize, step: usize, is_le: bool) -> Option<f64> {
    match step {
        4 => {
            if rel + 3 < buf.len() {
                let bytes = [buf[rel], buf[rel + 1], buf[rel + 2], buf[rel + 3]];
                let val = if is_le {
                    u32::from_le_bytes(bytes)
                } else {
                    u32::from_be_bytes(bytes)
                };
                Some(val as f64)
            } else {
                None
            }
        }
        2 => {
            if rel + 1 < buf.len() {
                let bytes = [buf[rel], buf[rel + 1]];
                let val = if is_le {
                    u16::from_le_bytes(bytes)
                } else {
                    u16::from_be_bytes(bytes)
                };
                Some(val as f64)
            } else {
                None
            }
        }
        _ => buf.get(rel).map(|&b| b as f64),
    }
}

pub fn get_2d_window_from_slices(
    f1: &[u8],
    f2: &[u8],
    single_file_mode: bool,
    start_offset: usize,
    byte_count: usize,
    bit_mode: &str,
    endian: &str,
) -> Window2DData {
    let step_bytes = match bit_mode {
        "32-bit" | "32U" => 4usize,
        "16-bit" | "16U" => 2usize,
        _ => 1usize,
    };
    let is_le = endian != "HiLo";
    let read_len = byte_count.max(step_bytes);

    let active_f1 = if single_file_mode { f2 } else { f1 };
    let file_max_size = active_f1.len().max(f2.len());
    let f1_end = (start_offset + read_len).min(active_f1.len());
    let f2_end = (start_offset + read_len).min(f2.len());
    let f1_buf = if start_offset < f1_end {
        &active_f1[start_offset..f1_end]
    } else {
        &[]
    };
    let f2_buf = if start_offset < f2_end {
        &f2[start_offset..f2_end]
    } else {
        &[]
    };

    let max_buf_len = f1_buf.len().max(f2_buf.len());
    let sample_count = (max_buf_len / step_bytes).max(if max_buf_len > 0 { 1 } else { 0 });

    let mut file1_values = Vec::with_capacity(sample_count);
    let mut file2_values = Vec::with_capacity(sample_count);
    let mut diffs = Vec::with_capacity(sample_count);

    for s in 0..sample_count {
        let rel = s * step_bytes;
        let v1 = decode_sample(f1_buf, rel, step_bytes, is_le);
        let v2 = decode_sample(f2_buf, rel, step_bytes, is_le);
        let is_diff =
            !single_file_mode && (0..step_bytes).any(|j| f1_buf.get(rel + j) != f2_buf.get(rel + j));

        file1_values.push(v1);
        file2_values.push(v2);
        diffs.push(is_diff);
    }

    Window2DData {
        start_offset,
        byte_length: sample_count * step_bytes,
        step_bytes,
        file_max_size,
        file1_values,
        file2_values,
        diffs,
    }
}

pub fn get_2d_window_from_disk(
    file1_path: &str,
    file2_path: Option<&str>,
    start_offset: usize,
    byte_count: usize,
    bit_mode: &str,
    endian: &str,
) -> Result<Window2DData, String> {
    let step_bytes = match bit_mode {
        "32-bit" | "32U" => 4usize,
        "16-bit" | "16U" => 2usize,
        _ => 1usize,
    };
    let is_le = endian != "HiLo";
    let read_len = byte_count.max(step_bytes);

    let (f1_len, f1_buf) = read_file_window(file1_path, start_offset, read_len)?;
    let (f2_len, f2_buf, single_file_mode) = match file2_path {
        Some(p2) if !p2.trim().is_empty() => {
            let (l, b) = read_file_window(p2, start_offset, read_len)?;
            (l, b, false)
        }
        _ => (f1_len, f1_buf.clone(), true),
    };

    let file_max_size = f1_len.max(f2_len);
    let max_buf_len = f1_buf.len().max(f2_buf.len());
    let sample_count = (max_buf_len / step_bytes).max(if max_buf_len > 0 { 1 } else { 0 });

    let mut file1_values = Vec::with_capacity(sample_count);
    let mut file2_values = Vec::with_capacity(sample_count);
    let mut diffs = Vec::with_capacity(sample_count);

    for s in 0..sample_count {
        let rel = s * step_bytes;
        let v1 = decode_sample(&f1_buf, rel, step_bytes, is_le);
        let v2 = decode_sample(&f2_buf, rel, step_bytes, is_le);
        let is_diff =
            !single_file_mode && (0..step_bytes).any(|j| f1_buf.get(rel + j) != f2_buf.get(rel + j));

        file1_values.push(v1);
        file2_values.push(v2);
        diffs.push(is_diff);
    }

    Ok(Window2DData {
        start_offset,
        byte_length: sample_count * step_bytes,
        step_bytes,
        file_max_size,
        file1_values,
        file2_values,
        diffs,
    })
}

pub fn decode_map_3d_from_slices(
    f1: &[u8],
    f2: &[u8],
    single_file_mode: bool,
    offset: usize,
    length: usize,
    bit_mode: &str,
    forced_cols: usize,
) -> Result<DecodedMap3D, String> {
    let active_f1 = if single_file_mode { f2 } else { f1 };
    let end = (offset + length).min(active_f1.len()).min(f2.len());
    if end <= offset {
        return Err("Invalid byte range".into());
    }

    let s1 = &active_f1[offset..end];
    let s2 = &f2[offset..end];

    let decode_values = |buf: &[u8]| -> Vec<f64> {
        match bit_mode {
            "16-bit LoHi" => buf
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]) as f64)
                .collect(),
            "16-bit HiLo" => buf
                .chunks_exact(2)
                .map(|c| u16::from_be_bytes([c[0], c[1]]) as f64)
                .collect(),
            _ => buf.iter().map(|&b| b as f64).collect(),
        }
    };

    let vals1 = decode_values(s1);
    let vals2 = decode_values(s2);
    let count = vals1.len().min(vals2.len());
    if count == 0 {
        return Err("Not enough data for this mode".into());
    }

    let cols = forced_cols.max(1).min(count);
    let rows = (count + cols - 1) / cols;

    let mut file1_grid = vec![vec![0.0; cols]; rows];
    let mut file2_grid = vec![vec![0.0; cols]; rows];
    let mut diff_abs_grid = vec![vec![0.0; cols]; rows];
    let mut diff_pct_grid = vec![vec![0.0; cols]; rows];

    let mut min_val = f64::INFINITY;
    let mut max_val = f64::NEG_INFINITY;

    for idx in 0..count {
        let r = idx / cols;
        let c = idx % cols;
        let v1 = vals1[idx];
        let v2 = vals2[idx];
        let da = v2 - v1;
        let dp = if v1.abs() > 1e-6 {
            (da / v1) * 100.0
        } else {
            0.0
        };

        file1_grid[r][c] = v1;
        file2_grid[r][c] = v2;
        diff_abs_grid[r][c] = da;
        diff_pct_grid[r][c] = (dp * 10.0).round() / 10.0;

        if v2 < min_val {
            min_val = v2;
        }
        if v2 > max_val {
            max_val = v2;
        }
    }

    Ok(DecodedMap3D {
        rows,
        cols,
        file1_grid,
        file2_grid,
        diff_abs_grid,
        diff_pct_grid,
        min_val,
        max_val,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Ancienne implementation, conservee comme reference pour verifier
    // que l'optimisation donne exactement les memes resultats.
    fn legacy_score(
        buf: &[u8],
        data_off: usize,
        cols: usize,
        rows: usize,
        big_endian: bool,
    ) -> Option<f64> {
        let total_elems = cols * rows;
        let byte_len = total_elems * 2;
        if total_elems < 24 || data_off + byte_len > buf.len() {
            return None;
        }

        let mut min_v = u16::MAX;
        let mut max_v = 0u16;
        let mut zero_or_ff = 0usize;

        for i in 0..total_elems {
            let v = read_u16_at(buf, data_off + i * 2, big_endian);
            if v < min_v {
                min_v = v;
            }
            if v > max_v {
                max_v = v;
            }
            if v == 0 || v == 0xFFFF {
                zero_or_ff += 1;
            }
        }

        let span = (max_v - min_v) as f64;
        if span < 12.0 || zero_or_ff * 3 > total_elems {
            return None;
        }

        let mut step_sum = 0.0f64;
        let mut edges = 0usize;

        for r in 0..rows {
            for c in 0..cols {
                let cur = read_u16_at(buf, data_off + (r * cols + c) * 2, big_endian) as f64;
                if c + 1 < cols {
                    let right = read_u16_at(buf, data_off + (r * cols + c + 1) * 2, big_endian) as f64;
                    step_sum += (right - cur).abs();
                    edges += 1;
                }
                if r + 1 < rows {
                    let down = read_u16_at(buf, data_off + ((r + 1) * cols + c) * 2, big_endian) as f64;
                    step_sum += (down - cur).abs();
                    edges += 1;
                }
            }
        }

        if edges == 0 {
            return None;
        }

        let avg_step = step_sum / edges as f64;
        let smoothness = 1.0 - (avg_step / span).min(1.0);
        if smoothness >= 0.72 {
            Some((smoothness * 1000.0).round() / 10.0)
        } else {
            None
        }
    }

    fn legacy_detect(buf: &[u8]) -> (Vec<DiffBlock>, Vec<u8>) {
        let mut maps = Vec::new();
        let mut minimap_bins = vec![0u8; MINIMAP_BINS];
        if buf.len() < 64 {
            return (maps, minimap_bins);
        }

        let allowed_dims = [6usize, 8, 10, 12, 14, 16, 20, 24];
        let mut offset = 0usize;

        while offset + 48 <= buf.len() && maps.len() < 600 {
            if (buf[offset] == 0x00 || buf[offset] == 0xFF)
                && offset + 16 <= buf.len()
                && buf[offset..offset + 16].iter().all(|&b| b == buf[offset])
            {
                offset += 16;
                continue;
            }

            let mut matched: Option<(usize, usize, usize, f64)> = None;

            for &be in &[false, true] {
                if offset + 20 > buf.len() {
                    continue;
                }
                let c_cand = read_u16_at(buf, offset, be) as usize;
                let r_cand = read_u16_at(buf, offset + 2, be) as usize;

                if allowed_dims.contains(&c_cand) && allowed_dims.contains(&r_cand) {
                    let ax_x_off = offset + 4;
                    let ax_y_off = ax_x_off + c_cand * 2;
                    let data_off = ax_y_off + r_cand * 2;
                    if is_monotonic_u16_axis(buf, ax_x_off, c_cand, be)
                        && is_monotonic_u16_axis(buf, ax_y_off, r_cand, be)
                    {
                        if let Some(score) = legacy_score(buf, data_off, c_cand, r_cand, be)
                        {
                            matched = Some((data_off, c_cand, r_cand, score));
                            break;
                        }
                    }
                }
            }

            if matched.is_none() && offset % 4 == 0 {
                let common_shapes = [(16, 16), (16, 12), (12, 16), (12, 12), (10, 10), (8, 8)];
                'shape_loop: for &(cols, rows) in &common_shapes {
                    for &be in &[false, true] {
                        if let Some(score) = legacy_score(buf, offset, cols, rows, be) {
                            if score >= 82.0 {
                                matched = Some((offset, cols, rows, score));
                                break 'shape_loop;
                            }
                        }
                    }
                }
            }

            if let Some((data_off, cols, rows, score)) = matched {
                let byte_len = cols * rows * 2;
                let slice = &buf[data_off..(data_off + byte_len).min(buf.len())];

                maps.push(DiffBlock {
                    offset: data_off,
                    length: byte_len,
                    file1_hex: format_hex_preview(slice, 16),
                    file2_hex: String::new(),
                    is_map_candidate: true,
                    suggested_cols: cols,
                    suggested_rows: rows,
                    max_diff_pct: score,
                });

                let start_bin = ((data_off as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
                let end_bin =
                    (((data_off + byte_len) as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
                for b in start_bin..=end_bin.min(MINIMAP_BINS - 1) {
                    minimap_bins[b] = 190;
                }

                offset = data_off + byte_len;
            } else {
                offset += 2;
            }
        }

        (maps, minimap_bins)
    }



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

    fn same(a: &(Vec<DiffBlock>, Vec<u8>), b: &(Vec<DiffBlock>, Vec<u8>)) -> bool {
        a.1 == b.1
            && a.0.len() == b.0.len()
            && a.0.iter().zip(b.0.iter()).all(|(x, y)| {
                x.offset == y.offset
                    && x.length == y.length
                    && x.suggested_cols == y.suggested_cols
                    && x.suggested_rows == y.suggested_rows
                    && x.max_diff_pct == y.max_diff_pct
            })
    }

    #[test]
    fn optimized_scan_matches_legacy() {
        for seed in 1..6u32 {
            let mut buf = rng_buf(48 * 1024, seed);
            let pieces = [
                (1000usize, with_header(16, 12, false)),
                (5002, with_header(10, 8, true)),
                (9000, smooth_map(16, 16, false)),
                (14004, smooth_map(12, 12, true)),
                (20000, vec![0u8; 512]),
                (30000, smooth_map(8, 8, false)),
            ];
            for (off, p) in pieces.iter() {
                buf[*off..*off + p.len()].copy_from_slice(p);
            }
            let new = detect_single_file_maps(&buf);
            let old = legacy_detect(&buf);
            assert!(new.0.len() >= 4, "should find the embedded maps, got {}", new.0.len());
            assert!(same(&new, &old), "seed {seed}: optimized scan differs from legacy");
        }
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
    fn fill_range_out_of_bounds_is_rejected() {
        let mut b = loaded(&[0; 8], &[0; 8]);
        assert!(b.fill_range(20, 30, 0xAA).is_err());
        assert_eq!(b.target_bytes, vec![0; 8], "nothing must be written");
        let r = b.fill_range(6, 30, 0xAA).unwrap();
        assert_eq!(r.count, 2);
        assert_eq!(&b.target_bytes[6..], &[0xAA, 0xAA]);
    }

    #[test]
    fn sync_target_replaces_buffer() {
        let mut b = loaded(&[0; 4], &[1, 2, 3, 4]);
        b.edit_byte(0, 9).unwrap();
        b.sync_target(vec![5, 6, 7, 8]).unwrap();
        assert_eq!(b.target_bytes, vec![5, 6, 7, 8]);
        assert!(b.sync_target(vec![1, 2]).is_err(), "size change must be refused");
    }
}
