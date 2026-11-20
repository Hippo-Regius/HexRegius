use crate::ecu_id::{EcuInfo, identify_ecu};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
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
    /// Identification ECU du Fichier 1 (ou du fichier unique).
    pub file1_ecu: EcuInfo,
    /// Identification ECU du Fichier 2 (buffer de l'editeur), en mode comparaison.
    pub file2_ecu: Option<EcuInfo>,
}

#[derive(Serialize, Clone)]
pub struct EditorStatus {
    pub single_file_mode: bool,
    pub dirty: bool,
    pub edited_bytes: usize,
    pub file1_size: usize,
    pub file2_size: usize,
}

/// Copie Rust des fichiers charges.
///
/// L'interface (main.js) est la seule source de verite pour les modifications :
/// elle applique les editions et gere annuler/retablir. Le buffer edite n'est
/// envoye ici (`sync_target`) qu'avant une sauvegarde, une re-analyse ou un export.
#[derive(Default)]
pub struct EditorBuffer {
    pub loaded: bool,
    pub single_file_mode: bool,
    pub file1_path: String,
    pub file2_path: String,
    /// Dernier chemin ou le buffer edite a ete enregistre (vide si jamais enregistre).
    pub saved_path: String,
    pub file1_bytes: Vec<u8>,
    pub base_target_bytes: Vec<u8>,
    pub saved_target_bytes: Vec<u8>,
    pub target_bytes: Vec<u8>,
}

pub struct AppState(pub Mutex<EditorBuffer>);

impl Default for AppState {
    fn default() -> Self {
        Self(Mutex::new(EditorBuffer::default()))
    }
}

/// Fichiers lus sur le disque, prets a etre installes dans l'`EditorBuffer`.
/// La lecture et l'analyse se font hors du verrou pour ne pas bloquer les autres commandes.
pub struct LoadedFiles {
    file1_path: String,
    file2_path: Option<String>,
    file1_bytes: Vec<u8>,
    file2_bytes: Option<Vec<u8>>,
}

impl LoadedFiles {
    pub fn read(file1_path: &str, file2_path: Option<&str>) -> Result<Self, String> {
        let f1 = fs::read(file1_path)
            .map_err(|e| format!("Cannot read File 1 ({}): {}", file1_path, e))?;
        let (p2, f2) = match file2_path {
            Some(p2) if !p2.trim().is_empty() => {
                let f2 = fs::read(p2).map_err(|e| format!("Cannot read File 2 ({}): {}", p2, e))?;
                (Some(p2.to_string()), Some(f2))
            }
            _ => (None, None),
        };
        Ok(Self {
            file1_path: file1_path.to_string(),
            file2_path: p2,
            file1_bytes: f1,
            file2_bytes: f2,
        })
    }

    pub fn analyze(&self) -> CompareSummary {
        match &self.file2_bytes {
            Some(f2) => analyze_buffers(&self.file1_bytes, f2, false),
            None => analyze_buffers(&self.file1_bytes, &self.file1_bytes, true),
        }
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

    /// Installe des fichiers deja lus (voir `LoadedFiles`).
    pub fn install(&mut self, files: LoadedFiles) {
        self.loaded = true;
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

    /// Donnees necessaires a une analyse, copiees pour pouvoir relacher le verrou.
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
        self.target_bytes = data;
        Ok(self.status())
    }

    pub fn save_edited_file(&mut self, save_path: &str) -> Result<EditorStatus, String> {
        if !self.loaded {
            return Err("No binary loaded".into());
        }
        if !self.single_file_mode
            && !self.file1_path.is_empty()
            && same_file(save_path, &self.file1_path)
        {
            return Err("Cannot overwrite File 1 while comparing. Choose a different file.".into());
        }
        write_file_safely(Path::new(save_path), &self.target_bytes)?;
        self.saved_target_bytes = self.target_bytes.clone();
        self.saved_path = save_path.to_string();
        Ok(self.status())
    }
}

/// Ecrit `data` dans `path` sans jamais laisser un fichier a moitie ecrit :
/// - si `path` existe et qu'aucun `<path>.bak` n'existe encore, l'original est
///   d'abord copie en `.bak` (la toute premiere version est ainsi conservee) ;
/// - les donnees sont ecrites dans un fichier temporaire voisin, forcees sur le
///   disque, puis le temporaire remplace la cible d'un seul coup (rename).
pub fn write_file_safely(path: &Path, data: &[u8]) -> Result<(), String> {
    let file_name = path
        .file_name()
        .ok_or_else(|| format!("Invalid file path: {}", path.display()))?
        .to_string_lossy()
        .to_string();
    let sibling =
        |suffix: &str| -> PathBuf { path.with_file_name(format!("{}{}", file_name, suffix)) };

    if path.is_file() {
        let bak = sibling(".bak");
        if !bak.exists() {
            fs::copy(path, &bak)
                .map_err(|e| format!("Cannot create backup {}: {}", bak.display(), e))?;
        }
    }

    let tmp = sibling(".hexregius-tmp");
    let write_tmp = || -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()
    };
    if let Err(e) = write_tmp() {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Failed to save {}: {}", path.display(), e));
    }
    // Sous Windows comme ailleurs, rename remplace la cible existante.
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to save {}: {}", path.display(), e)
    })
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
    let items = if byte_len >= 12 && byte_len.is_multiple_of(2) {
        byte_len / 2
    } else {
        byte_len
    };

    if items < 6 {
        return (items.max(1), 1, false);
    }

    // Meme minimum que la detection en mode fichier unique (score_smooth_surface) :
    // en dessous, un bloc de differences (ex. 16 octets -> "carto 4x2") n'est
    // presque jamais une cartographie.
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

    // Pas de grille rectangulaire exacte : on propose un decoupage pour
    // l'affichage, mais ce n'est pas une carto candidate.
    (items.min(16), items.div_ceil(16), false)
}

const MIN_MAP_ITEMS: usize = 24;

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
            file1_ecu: identify_ecu(f2),
            file2_ecu: None,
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
        file1_ecu: identify_ecu(f1),
        file2_ecu: Some(identify_ecu(f2)),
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
    if !(4..=32).contains(&count) || off + count * 2 > buf.len() {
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
        Self {
            min_v: u16::MAX,
            max_v: 0,
            zero_or_ff: 0,
        }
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
    let RegionStats {
        min_v,
        max_v,
        zero_or_ff,
    } = stats;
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
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let be_vals: Vec<u16> = le_vals.iter().map(|v| v.swap_bytes()).collect();
    let vals_for = |be: bool| if be { &be_vals } else { &le_vals };

    let allowed_dims = [6usize, 8, 10, 12, 14, 16, 20, 24];
    let common_shapes = [
        (16usize, 16usize),
        (16, 12),
        (12, 16),
        (12, 12),
        (10, 10),
        (8, 8),
    ];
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
                    && let Some(score) = score_smooth_surface(
                        vals_for(be),
                        data_off / 2,
                        c_cand,
                        r_cand,
                        MIN_SMOOTH_WITH_HEADER,
                    )
                {
                    matched = Some((data_off, c_cand, r_cand, score));
                    break;
                }
            }
        }

        if matched.is_none() && offset.is_multiple_of(4) {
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
                    if let Some(score) =
                        score_with_stats(region, cols, rows, stats, MIN_SMOOTH_BLIND)
                        && score >= 82.0
                    {
                        matched = Some((offset, cols, rows, score));
                        break 'shape_loop;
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

            let start_bin =
                ((data_off as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
            let end_bin = (((data_off + byte_len) as u128 * MINIMAP_BINS as u128)
                / buf.len() as u128) as usize;
            let last_bin = end_bin.min(MINIMAP_BINS - 1);
            if start_bin <= last_bin {
                minimap_bins[start_bin..=last_bin].fill(190);
            }

            offset = data_off + byte_len;
        } else {
            offset += 2;
        }
    }

    (maps, minimap_bins)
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
                    let right =
                        read_u16_at(buf, data_off + (r * cols + c + 1) * 2, big_endian) as f64;
                    step_sum += (right - cur).abs();
                    edges += 1;
                }
                if r + 1 < rows {
                    let down =
                        read_u16_at(buf, data_off + ((r + 1) * cols + c) * 2, big_endian) as f64;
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
                        && let Some(score) = legacy_score(buf, data_off, c_cand, r_cand, be)
                    {
                        matched = Some((data_off, c_cand, r_cand, score));
                        break;
                    }
                }
            }

            if matched.is_none() && offset.is_multiple_of(4) {
                let common_shapes = [(16, 16), (16, 12), (12, 16), (12, 12), (10, 10), (8, 8)];
                'shape_loop: for &(cols, rows) in &common_shapes {
                    for &be in &[false, true] {
                        if let Some(score) = legacy_score(buf, offset, cols, rows, be)
                            && score >= 82.0
                        {
                            matched = Some((offset, cols, rows, score));
                            break 'shape_loop;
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

                let start_bin =
                    ((data_off as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
                let end_bin = (((data_off + byte_len) as u128 * MINIMAP_BINS as u128)
                    / buf.len() as u128) as usize;
                let last_bin = end_bin.min(MINIMAP_BINS - 1);
                if start_bin <= last_bin {
                    minimap_bins[start_bin..=last_bin].fill(190);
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
            assert!(
                new.0.len() >= 4,
                "should find the embedded maps, got {}",
                new.0.len()
            );
            assert!(
                same(&new, &old),
                "seed {seed}: optimized scan differs from legacy"
            );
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

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hexregius-test-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&d);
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

        // Une 2e sauvegarde ne doit pas ecraser la sauvegarde d'origine.
        write_file_safely(&p, &[3, 3, 3]).unwrap();
        assert_eq!(fs::read(&p).unwrap(), vec![3, 3, 3]);
        assert_eq!(fs::read(d.join("ecu.bin.bak")).unwrap(), vec![1, 1, 1]);
        assert!(
            !d.join("ecu.bin.hexregius-tmp").exists(),
            "temp file must be gone"
        );

        // Nouveau fichier : pas de .bak.
        let n = d.join("new.bin");
        write_file_safely(&n, &[9]).unwrap();
        assert!(!d.join("new.bin.bak").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn save_refuses_file1_and_tracks_saved_path() {
        let d = temp_dir("save");
        let f1 = d.join("ori.bin");
        fs::write(&f1, [0, 0]).unwrap();
        let mut b = loaded(&[0, 0], &[0, 1]);
        b.file1_path = f1.to_string_lossy().to_string();
        assert!(b.save_edited_file(&b.file1_path.to_uppercase()).is_err());

        let out = d.join("mod.bin");
        let st = b.save_edited_file(&out.to_string_lossy()).unwrap();
        assert!(!st.dirty);
        assert_eq!(b.saved_path, out.to_string_lossy());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn small_diff_blocks_are_not_map_candidates() {
        // 16 octets differents : auparavant marque "carto 4x2".
        let f1 = vec![0u8; 64];
        let mut f2 = f1.clone();
        for b in &mut f2[10..26] {
            *b = 7;
        }
        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.blocks.len(), 1);
        assert!(s.map_candidates.is_empty());

        // 16x12 valeurs 16 bits : vraie carto.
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
