//! Map detection in a dump (single-file mode).
//!
//! 1. **Maps with a header** (Bosch "Kennfeld" format):
//!    `[Nx][Ny][X axis: Nx values][Y axis: Ny values][Nx * Ny values]`, as 16-bit
//!    LoHi or HiLo. Exact dimensions and position: ranked "detected".
//!    Every zone found here is reserved before step 2.
//! 2. **Blind search** in the remaining zones: grids of common sizes
//!    whose values form a real gradient (few big jumps, few plateaus,
//!    enough distinct values). Guessed shape: "potential",
//!    or "detected" if the gradient is excellent.
//!
//! Dumps of 8-bit ECUs are recognized first and searched by `maps8.rs`.
//!
//! Plain "smoothness" (mean gap between neighbours) is not enough: an almost
//! constant zone with a few spikes has a low mean gap and used to pass for a map.

use crate::engine::{DiffBlock, MINIMAP_BINS, format_hex_preview, read_u16_at};
use crate::maps8;

/// Maximum number of maps returned.
const MAX_MAPS: usize = 3000;
/// Dimensions accepted in a header (Nx and Ny).
const HEADER_DIM_MIN: usize = 3;
const HEADER_DIM_MAX: usize = 32;
/// Minimum number of values in a map with a header.
const HEADER_MIN_ITEMS: usize = 12;
/// Minimum smoothness (fast pre-filter) in blind search.
const BLIND_MIN_SMOOTH: f64 = 0.82;
/// Blind search: "detected" only if the gradient is excellent.
const BLIND_DETECTED_SMOOTH: f64 = 0.95;

/// Pre-sorting for the blind search (see scan_blind_maps).
const REGULAR_BLOCK: usize = 32;
const REGULAR_RATIO: u64 = 7;

/// Shapes tried in blind search (columns, rows), largest first.
const BLIND_SHAPES: [(usize, usize); 6] =
    [(16, 16), (16, 12), (12, 16), (12, 12), (10, 10), (8, 8)];

// ---------------------------------------------------------------------------
// Quality of a grid of values
// ---------------------------------------------------------------------------

/// Measurements of a `cols x rows` grid (values in unsigned order).
#[derive(Clone, Copy, Debug)]
pub(crate) struct Quality {
    /// 1 - mean gap between neighbours / range (1 = perfectly smooth).
    pub smooth: f64,
    /// Share of neighbour gaps larger than 1/4 of the range.
    pub big_jumps: f64,
    /// Share of identical neighbours (plateaus).
    pub flat: f64,
    /// Share of distinct values in the grid.
    pub distinct: f64,
    /// Range (max - min).
    pub span: u32,
    /// Mean gap between neighbours, in value (not divided by the range).
    pub avg_step: f64,
    /// Smoothness measured on the "robust" range (ignoring the top and bottom 5 %
    /// of values): an isolated spike no longer makes noise look smooth.
    pub smooth_robust: f64,
    /// Trend consistency: in each row (or column), share of steps going in the
    /// dominant direction. Real map ~ 1; noise ~ 0.5.
    pub trend: f64,
}

pub(crate) fn grid_quality(vals: &[u16], cols: usize, rows: usize) -> Option<Quality> {
    let n = cols * rows;
    if cols < 2 || rows < 2 || vals.len() < n {
        return None;
    }
    let g = &vals[..n];
    let (min, max) = g
        .iter()
        .fold((u16::MAX, 0u16), |(a, b), &v| (a.min(v), b.max(v)));
    let span = (max - min) as u32;
    if span == 0 {
        return None;
    }
    let big = (span / 4).max(1);
    let (mut sum, mut edges, mut big_n, mut flat_n) = (0u64, 0u64, 0u64, 0u64);
    let mut step = |a: u16, b: u16| {
        let d = a.abs_diff(b) as u32;
        sum += d as u64;
        edges += 1;
        if d == 0 {
            flat_n += 1;
        }
        if d > big {
            big_n += 1;
        }
    };
    for r in 0..rows {
        for c in 0..cols {
            let v = g[r * cols + c];
            if c + 1 < cols {
                step(v, g[r * cols + c + 1]);
            }
            if r + 1 < rows {
                step(v, g[(r + 1) * cols + c]);
            }
        }
    }
    let mut sorted = g.to_vec();
    sorted.sort_unstable();
    let robust_span = (sorted[n * 95 / 100] - sorted[n * 5 / 100]).max(1) as f64;
    sorted.dedup();
    let e = edges as f64;
    let avg_step = sum as f64 / e;

    // Trend: dominant direction of the steps, row by row and column by column.
    let coherence = |lines: usize, len: usize, at: &dyn Fn(usize, usize) -> u16| -> f64 {
        let (mut agree, mut total) = (0usize, 0usize);
        for l in 0..lines {
            let (mut up, mut down) = (0usize, 0usize);
            for k in 0..len - 1 {
                let (a, b) = (at(l, k), at(l, k + 1));
                if b > a {
                    up += 1;
                } else if b < a {
                    down += 1;
                }
            }
            agree += up.max(down);
            total += up + down;
        }
        if total == 0 {
            1.0
        } else {
            agree as f64 / total as f64
        }
    };
    let by_rows = coherence(rows, cols, &|r, c| g[r * cols + c]);
    let by_cols = coherence(cols, rows, &|c, r| g[r * cols + c]);

    Some(Quality {
        smooth: 1.0 - (avg_step / span as f64).min(1.0),
        big_jumps: big_n as f64 / e,
        flat: flat_n as f64 / e,
        distinct: sorted.len() as f64 / n as f64,
        span,
        avg_step,
        smooth_robust: 1.0 - (avg_step / robust_span).min(1.0),
        trend: by_rows.max(by_cols),
    })
}

impl Quality {
    /// Strict criteria (blind search, difference blocks): a real gradient.
    pub(crate) fn is_strict_map(&self) -> bool {
        self.span >= 16
            && self.smooth >= BLIND_MIN_SMOOTH
            && self.smooth_robust >= 0.7
            && self.trend >= 0.75
            && self.big_jumps <= 0.04
            && self.flat <= 0.55
            && self.distinct >= 0.2
    }
    /// Blind search: "detected" only for an excellent gradient.
    fn is_excellent(&self) -> bool {
        self.smooth >= BLIND_DETECTED_SMOOTH && self.smooth_robust >= 0.85 && self.trend >= 0.9
    }
    /// Loose criteria (map with a header: the structure is already confirmed).
    pub(crate) fn is_header_map(&self) -> bool {
        self.span >= 3 && self.smooth >= 0.6 && self.big_jumps <= 0.15 && self.flat <= 0.9
    }
    pub(crate) fn score(&self) -> f64 {
        (self.smooth * 1000.0).round() / 10.0
    }
}

/// 16-bit values of a zone. `signed`: order of signed values (i16), obtained
/// by flipping the sign bit (unsigned order becomes signed order).
fn read_grid(buf: &[u8], off: usize, n: usize, be: bool, signed: bool) -> Vec<u16> {
    let flip = if signed { 0x8000 } else { 0 };
    (0..n)
        .map(|i| read_u16_at(buf, off + i * 2, be) ^ flip)
        .collect()
}

/// Header axis: increasing (unsigned or signed), at least 70 % of steps
/// strictly increasing, first value different from the last.
fn is_axis(buf: &[u8], off: usize, count: usize, be: bool) -> bool {
    if off + count * 2 > buf.len() {
        return false;
    }
    [false, true].iter().any(|&signed| {
        let v = read_grid(buf, off, count, be, signed);
        if v[0] >= v[count - 1] {
            return false;
        }
        let mut strict = 0usize;
        for w in v.windows(2) {
            if w[1] < w[0] {
                return false;
            }
            if w[1] > w[0] {
                strict += 1;
            }
        }
        strict * 10 >= (count - 1) * 7
    })
}

// ---------------------------------------------------------------------------
// Step 1: maps with a header
// ---------------------------------------------------------------------------

pub(crate) struct Found {
    pub start: usize, // start of the header (reserved zone)
    pub end: usize,   // end of the values
    pub map: DiffBlock,
}

fn header_map_at(buf: &[u8], off: usize) -> Option<Found> {
    for be in [false, true] {
        if off + 4 > buf.len() {
            return None;
        }
        let nx = read_u16_at(buf, off, be) as usize;
        let ny = read_u16_at(buf, off + 2, be) as usize;
        let dims = HEADER_DIM_MIN..=HEADER_DIM_MAX;
        if !dims.contains(&nx) || !dims.contains(&ny) || nx * ny < HEADER_MIN_ITEMS {
            continue;
        }
        let ax = off + 4;
        let ay = ax + nx * 2;
        let data = ay + ny * 2;
        let n = nx * ny;
        let end = data + n * 2;
        if end > buf.len() || !is_axis(buf, ax, nx, be) || !is_axis(buf, ay, ny, be) {
            continue;
        }
        // Values may be stored row by row along X or along Y, and may be
        // signed. The map is kept if one of the readings gives a clean
        // surface; the reading used is the one with the smallest gaps between
        // neighbours, in value. Not the best `smooth`: that gap is divided by
        // the range, and small negative values read unsigned (-228 = 65308)
        // stretch the range so much that the wrong reading looked smoother.
        // Both readings only differ when the values cross 0 or 0x8000: all
        // in 0..32767, the gaps are equal and unsigned is kept.
        let mut readings: Vec<(Quality, usize, bool)> = Vec::with_capacity(4);
        for signed in [false, true] {
            let vals = read_grid(buf, data, n, be, signed);
            for width in [nx, ny] {
                if let Some(q) = grid_quality(&vals, width, n / width) {
                    readings.push((q, width, signed));
                }
            }
        }
        if !readings.iter().any(|(q, ..)| q.is_header_map()) {
            continue;
        }
        // Sign: smallest gaps (first reading, unsigned, on a tie).
        // (min_by keeps the first of equal elements.)
        let by_gap = |a: &&(Quality, usize, bool), b: &&(Quality, usize, bool)| {
            a.0.avg_step.total_cmp(&b.0.avg_step)
        };
        let signed = readings.iter().min_by(by_gap)?.2;
        // Orientation, for that sign: best clean surface, as before; if neither
        // passes in that sign, the smallest gaps.
        let same_sign = || readings.iter().filter(|r| r.2 == signed);
        let (q, width, signed) = *same_sign()
            .filter(|r| r.0.is_header_map())
            .reduce(|best, r| if r.0.smooth > best.0.smooth { r } else { best })
            .or_else(|| same_sign().min_by(by_gap))?;
        // Rows stored along X: the columns follow the X axis, the rows the Y axis.
        let (col_axis, row_axis) = if width == nx { (ax, ay) } else { (ay, ax) };
        return Some(Found {
            start: off,
            end,
            map: DiffBlock {
                offset: data,
                length: n * 2,
                file1_hex: format_hex_preview(&buf[data..end], 16),
                file2_hex: String::new(),
                is_map_candidate: true,
                suggested_cols: width,
                suggested_rows: n / width,
                max_diff_pct: None,
                mean_diff_pct: None,
                raised: 0,
                lowered: 0,
                confidence: "detected",
                map_score: q.score(),
                method: "header",
                big_endian: be,
                changed_bytes: 0,
                signed,
                col_axis: Some(col_axis),
                row_axis: Some(row_axis),
                axes_changed: 0,
            },
        });
    }
    None
}

fn scan_header_maps(buf: &[u8]) -> Vec<Found> {
    let mut out = Vec::new();
    let mut off = 0usize;
    while off + 4 <= buf.len() && out.len() < MAX_MAPS {
        match header_map_at(buf, off) {
            Some(f) => {
                off = f.end + (f.end & 1);
                out.push(f);
            }
            None => off += 2,
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Step 2: blind search in the free zones
// ---------------------------------------------------------------------------

/// Fast pre-filter: smoothness >= `min`, with an early exit as soon as the sum
/// of gaps exceeds the limit (most zones are rejected here).
pub(crate) fn quick_smooth(
    region: &[u16],
    cols: usize,
    rows: usize,
    min_v: u16,
    max_v: u16,
    min: f64,
) -> bool {
    let span = (max_v - min_v) as f64;
    if span < 16.0 {
        return false;
    }
    let edges = rows * (cols - 1) + (rows - 1) * cols;
    let limit = (1.0 - min) * span * edges as f64 * (1.0 + 1e-9);
    let mut sum = 0u64;
    for r in 0..rows {
        let row = &region[r * cols..(r + 1) * cols];
        for c in 0..cols - 1 {
            sum += row[c].abs_diff(row[c + 1]) as u64;
        }
        if r + 1 < rows {
            let next = &region[(r + 1) * cols..(r + 2) * cols];
            for c in 0..cols {
                sum += row[c].abs_diff(next[c]) as u64;
            }
        }
        if sum as f64 > limit {
            return false;
        }
    }
    true
}

fn blind_map_at(buf: &[u8], le: &[u16], be: &[u16], off: usize, free_end: usize) -> Option<Found> {
    let start = off / 2;
    // All shapes start at the same offset: their zones are prefixes of the
    // largest one. Min / max / count of 00-FF for each prefix in one pass.
    let max_n = BLIND_SHAPES.iter().map(|(c, r)| c * r).max().unwrap_or(0);
    let avail = (free_end.min(buf.len()) / 2)
        .saturating_sub(start)
        .min(le.len() - start.min(le.len()));
    let prefix_stats = |vals: &[u16]| -> Vec<(u16, u16, usize)> {
        let mut out = Vec::with_capacity(max_n.min(avail));
        let (mut mn, mut mx, mut z) = (u16::MAX, 0u16, 0usize);
        for &v in &vals[start..start + max_n.min(avail)] {
            mn = mn.min(v);
            mx = mx.max(v);
            z += (v == 0 || v == 0xFFFF) as usize;
            out.push((mn, mx, z));
        }
        out
    };
    let stats = [prefix_stats(le), prefix_stats(be)];

    let mut best: Option<(Quality, usize, usize, bool)> = None;
    for &(cols, rows) in &BLIND_SHAPES {
        let n = cols * rows;
        if n > avail {
            continue;
        }
        for (big_endian, vals) in [(false, le), (true, be)] {
            let region = &vals[start..start + n];
            let (mn, mx, zero_or_ff) = stats[big_endian as usize][n - 1];
            if zero_or_ff * 3 > n || !quick_smooth(region, cols, rows, mn, mx, BLIND_MIN_SMOOTH) {
                continue;
            }
            if let Some(q) = grid_quality(region, cols, rows)
                && q.is_strict_map()
                && best.is_none_or(|(b, ..)| q.smooth > b.smooth)
            {
                best = Some((q, cols, rows, big_endian));
            }
        }
    }
    let (q, cols, rows, big_endian) = best?;
    let len = cols * rows * 2;
    Some(Found {
        start: off,
        end: off + len,
        map: DiffBlock {
            offset: off,
            length: len,
            file1_hex: format_hex_preview(&buf[off..off + len], 16),
            file2_hex: String::new(),
            is_map_candidate: true,
            suggested_cols: cols,
            suggested_rows: rows,
            max_diff_pct: None,
            mean_diff_pct: None,
            raised: 0,
            lowered: 0,
            confidence: if q.is_excellent() {
                "detected"
            } else {
                "potential"
            },
            map_score: q.score(),
            method: "blind",
            big_endian,
            changed_bytes: 0,
            signed: false,
            col_axis: None,
            row_axis: None,
            axes_changed: 0,
        },
    })
}

fn scan_blind_maps(buf: &[u8], reserved: &[(usize, usize)], budget: usize) -> Vec<Found> {
    let le: Vec<u16> = buf
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| u16::from_le_bytes(*c))
        .collect();
    let be: Vec<u16> = le.iter().map(|v| v.swap_bytes()).collect();

    // Fast pre-sort in blocks of 32 values: a block is "regular" if the sum of
    // its gaps stays below REGULAR_RATIO x its range. Code and random data
    // sit around 10x; map rows (even bumpy ones, with the jumps between
    // rows) stay below. Irregular blocks are skipped in one go.
    let regular = |vals: &[u16]| -> Vec<bool> {
        vals.chunks(REGULAR_BLOCK)
            .map(|b| {
                let (mn, mx) = b
                    .iter()
                    .fold((u16::MAX, 0u16), |(a, c), &v| (a.min(v), c.max(v)));
                let sum: u64 = b.windows(2).map(|w| w[0].abs_diff(w[1]) as u64).sum();
                sum <= REGULAR_RATIO * (mx - mn) as u64
            })
            .collect()
    };
    let (reg_le, reg_be) = (regular(&le), regular(&be));
    // Offset to resume from if the minimal zone (8 x 8 values) of both readings
    // contains an irregular block; None if at least one reading is regular.
    let skip_irregular = |off: usize| -> Option<usize> {
        let first = off / 2 / REGULAR_BLOCK;
        let last = (off / 2 + 63) / REGULAR_BLOCK;
        let last_bad = |reg: &[bool]| {
            (first..=last)
                .rev()
                .find(|&b| !reg.get(b).copied().unwrap_or(false))
        };
        match (last_bad(&reg_le), last_bad(&reg_be)) {
            (Some(a), Some(b)) => Some((a.min(b) + 1) * REGULAR_BLOCK * 2),
            _ => None,
        }
    };

    let mut out = Vec::new();
    let mut next_res = 0usize; // next reserved zone
    let mut off = 0usize;
    while off + 48 <= buf.len() && out.len() < budget {
        // Skip reserved zones (maps with a header)
        while next_res < reserved.len() && reserved[next_res].1 <= off {
            next_res += 1;
        }
        if next_res < reserved.len() && reserved[next_res].0 <= off {
            off = reserved[next_res].1 + (reserved[next_res].1 & 1);
            continue;
        }
        let free_end = reserved.get(next_res).map_or(buf.len(), |r| r.0);
        // Skip empty zones (00 / FF)
        if (buf[off] == 0x00 || buf[off] == 0xFF)
            && off + 16 <= buf.len()
            && buf[off..off + 16].iter().all(|&b| b == buf[off])
        {
            off += 16;
            continue;
        }
        if let Some(next) = skip_irregular(off) {
            off = next.max(off + 2);
            continue;
        }
        if off.is_multiple_of(4)
            && let Some(f) = blind_map_at(buf, &le, &be, off, free_end)
        {
            off = f.end;
            out.push(f);
            continue;
        }
        off += 2;
    }
    out
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/// 16-bit maps with a header from which a dump is a 16-bit ECU for sure: it is
/// not searched for 8-bit maps.
const SURE_16BIT: usize = 8;

/// Maps of a dump: 8-bit ECUs first recognized by their structure (maps8.rs),
/// then the 16-bit search.
fn find_maps(buf: &[u8]) -> Vec<Found> {
    let mut found = scan_header_maps(buf);
    let zones = |found: &[Found]| -> Vec<(usize, usize)> {
        let mut z: Vec<(usize, usize)> = found.iter().map(|f| (f.start, f.end)).collect();
        z.sort_unstable();
        z
    };
    if found.len() < SURE_16BIT {
        // The address table gives every map: nothing is left to guess.
        let exact = maps8::table_maps(buf);
        if !exact.is_empty() {
            return exact;
        }
        let headers8 = maps8::scan_header8(buf);
        if !headers8.is_empty() {
            let blind = maps8::scan_blind8(buf, &zones(&headers8));
            return headers8.into_iter().chain(blind).collect();
        }
        // Before the 16-bit search: the bytes of an 8-bit map read two by two
        // look like a smooth 16-bit map too, the opposite is not true.
        if found.is_empty() {
            found.extend(maps8::scan_blind8(buf, &[]));
        }
    }
    let budget = MAX_MAPS.saturating_sub(found.len());
    let blind = scan_blind_maps(buf, &zones(&found), budget);
    found.extend(blind);
    found
}

/// Maps of a dump + minimap (map zones marked).
pub(crate) fn detect_single_file_maps(buf: &[u8]) -> (Vec<DiffBlock>, Vec<u8>) {
    let mut minimap = vec![0u8; MINIMAP_BINS];
    if buf.len() < 64 {
        return (Vec::new(), minimap);
    }
    let mut found = find_maps(buf);
    found.sort_by_key(|f| f.map.offset);

    let bins = |o: usize| ((o as u128 * MINIMAP_BINS as u128) / buf.len() as u128) as usize;
    for f in &found {
        let (a, b) = (
            bins(f.map.offset),
            bins(f.map.offset + f.map.length).min(MINIMAP_BINS - 1),
        );
        if a <= b {
            minimap[a..=b].fill(190);
        }
    }
    (found.into_iter().map(|f| f.map).collect(), minimap)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(v: u16, be: bool) -> [u8; 2] {
        if be { v.to_be_bytes() } else { v.to_le_bytes() }
    }

    /// Map with a header: increasing axes, gradient surface.
    fn header_map(nx: usize, ny: usize, be: bool, signed_axis: bool) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&w(nx as u16, be));
        out.extend_from_slice(&w(ny as u16, be));
        for i in 0..nx {
            let v = if signed_axis {
                (-40i16 + i as i16 * 15) as u16
            } else {
                (800 + i * 250) as u16
            };
            out.extend_from_slice(&w(v, be));
        }
        for j in 0..ny {
            out.extend_from_slice(&w((10 + j * 10) as u16, be));
        }
        for r in 0..ny {
            for c in 0..nx {
                out.extend_from_slice(&w((1000 + r * 37 + c * 21) as u16, be));
            }
        }
        out
    }

    #[test]
    fn header_maps_of_any_size_and_signed_axes() {
        let mut buf = vec![0u8; 8192];
        let a = header_map(9, 13, false, false);
        let b = header_map(18, 5, true, true); // HiLo + signed axis (temperatures)
        buf[100..100 + a.len()].copy_from_slice(&a);
        buf[2000..2000 + b.len()].copy_from_slice(&b);
        let (maps, _) = detect_single_file_maps(&buf);
        let m1 = maps
            .iter()
            .find(|m| m.offset == 100 + 4 + 9 * 2 + 13 * 2)
            .expect("9x13 map");
        assert_eq!(
            (
                m1.suggested_cols,
                m1.suggested_rows,
                m1.method,
                m1.confidence
            ),
            (9, 13, "header", "detected")
        );
        // Axes: X (9 values) right after the header, then Y (13 values).
        assert_eq!((m1.col_axis, m1.row_axis), (Some(104), Some(104 + 9 * 2)));
        let m2 = maps
            .iter()
            .find(|m| m.offset == 2000 + 4 + 18 * 2 + 5 * 2)
            .expect("18x5 map");
        assert_eq!((m2.suggested_cols, m2.big_endian), (18, true));
    }

    /// Header map whose values are given (row by row, nx columns).
    fn header_map_with(nx: usize, ny: usize, vals: &[i32]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&w(nx as u16, false));
        out.extend_from_slice(&w(ny as u16, false));
        for i in 0..nx {
            out.extend_from_slice(&w((800 + i * 250) as u16, false));
        }
        for j in 0..ny {
            out.extend_from_slice(&w((10 + j * 10) as u16, false));
        }
        for &v in vals {
            out.extend_from_slice(&w(v as i16 as u16, false));
        }
        out
    }

    #[test]
    fn small_negative_values_make_a_signed_map() {
        // As in an EDC17CP14 map: a first column of small negative values
        // (-228, stored FF1C), then 0, then a positive gradient. Read unsigned,
        // the 65308 values stretched the range so much that the surface looked
        // smoother than the right (signed) reading.
        let (nx, ny) = (12, 16);
        let vals: Vec<i32> = (0..ny)
            .flat_map(|r| {
                (0..nx).map(move |c| match c {
                    0 => -228,
                    1 => 0,
                    _ => 137 + r as i32 * 40 + c as i32 * 15,
                })
            })
            .collect();
        let mut buf = vec![0u8; 4096];
        let m = header_map_with(nx, ny, &vals);
        buf[64..64 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&buf);
        let map = maps
            .iter()
            .find(|x| x.offset == 64 + 4 + nx * 2 + ny * 2)
            .expect("header map");
        assert!(map.signed, "map read unsigned (score {})", map.map_score);
        assert_eq!(map.suggested_cols, nx);

        // Every value in 0..32767: both readings are the same, unsigned kept.
        let pos: Vec<i32> = (0..nx * ny)
            .map(|i| 1000 + (i / nx) as i32 * 37 + (i % nx) as i32 * 21)
            .collect();
        let mut buf = vec![0u8; 4096];
        let m = header_map_with(nx, ny, &pos);
        buf[64..64 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&buf);
        let map = maps
            .iter()
            .find(|x| x.method == "header")
            .expect("header map");
        assert!(!map.signed);
    }

    #[test]
    fn flat_region_with_spikes_is_not_a_map() {
        // The trap of the old score: constant zone + a few spikes.
        let mut vals = vec![500u16; 256];
        for i in [17, 90, 151, 230] {
            vals[i] = 9000;
        }
        let q = grid_quality(&vals, 16, 16).unwrap();
        assert!(!q.is_strict_map(), "{q:?}");
        // A real gradient passes.
        let ramp: Vec<u16> = (0..256)
            .map(|i| 1000 + (i / 16) as u16 * 40 + (i % 16) as u16 * 25)
            .collect();
        assert!(grid_quality(&ramp, 16, 16).unwrap().is_strict_map());
    }

    #[test]
    fn blind_search_does_not_overlap_header_maps() {
        let mut buf = vec![0u8; 8192];
        // Smooth ramp right before a map with a header: the old blind search
        // "spilled over" onto the next map.
        for i in 0..200 {
            buf[1000 + i * 2..1002 + i * 2].copy_from_slice(&(3000 + i as u16 * 7).to_le_bytes());
        }
        let m = header_map(16, 12, false, false);
        buf[1400..1400 + m.len()].copy_from_slice(&m);
        let (maps, _) = detect_single_file_maps(&buf);
        let header = maps
            .iter()
            .find(|x| x.method == "header")
            .expect("header map kept");
        assert_eq!(header.offset, 1400 + 4 + 32 + 24);
        for x in maps.iter().filter(|x| x.method == "blind") {
            assert!(
                x.offset + x.length <= 1400 || x.offset >= 1400 + m.len(),
                "overlap at {:#x}",
                x.offset
            );
        }
    }
}
