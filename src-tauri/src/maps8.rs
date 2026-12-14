//! Map detection in the dumps of 8-bit ECUs (Bosch Motronic on 8051 cores and
//! the like), whose values and axes are bytes.
//!
//! 1. **Address table**: these programs reach their calibration through a table
//!    of 16-bit addresses. Followed, it gives the exact start of every item,
//!    and its size (up to the next one). Two layouts, both seen in real dumps:
//!    - M1.5: every item describes itself,
//!      `[variable][N][N steps]([variable][M][M steps])[values]`;
//!    - M3.8 / M4.4: maps are bare values, their axes are items of their own,
//!      shared by several maps. The shape comes from the axis lengths found.
//! 2. **Headers without a table** (partial reads): the M1.5 map layout alone,
//!    kept only when several maps use the same two variables.
//! 3. **Blind search** (`scan_blind8`): smooth grids of bytes, "potential" only.
//!
//! Everything read here comes from an untrusted file: sizes are bounded and
//! every access is checked.

use crate::engine::{DiffBlock, format_hex_preview};
use crate::maps::{Found, Quality, grid_quality, quick_smooth};

/// 8-bit ECUs have 32 to 256 KB: larger files are never searched.
const MAX_FILE: usize = 256 * 1024;
/// Steps 2 and 3 on small files only give false maps.
const MIN_FILE: usize = 8 * 1024;
/// Steps 2 and 3: larger files are 16 / 32-bit ECUs.
const GUESS_MAX_FILE: usize = 128 * 1024;
const MAX_MAPS: usize = 1000;

/// Points of an axis.
const AXIS_MIN: usize = 2;
const AXIS_MAX: usize = 32;

/// Largest distance between two consecutive addresses of a table.
const MAX_STEP: u16 = 0x400;
/// Addresses out of order accepted in a row (items placed elsewhere).
const MAX_BREAKS: usize = 2;
/// Same address repeated: more is a filled zone, not a table.
const MAX_REPEATS: usize = 4;
/// Distinct items a table must reach.
const MIN_ITEMS: usize = 16;
/// Items whose size matches their own description exactly: at least this
/// many, and this share (1 / N) of the items.
const MIN_EXACT: usize = 6;
const MIN_EXACT_SHARE: usize = 16;
/// The table's addresses are CPU addresses: file offset = address + shift,
/// a multiple of this.
const SHIFT_STEP: i64 = 0x1000;

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/// Axis stored as steps: `[variable][N][N steps]`. The steps are added up to
/// 256 (see deltaAxis in utils.js), so they cannot exceed it.
fn step_axis(buf: &[u8], off: usize) -> Option<usize> {
    let n = *buf.get(off + 1)? as usize;
    if !(AXIS_MIN..=AXIS_MAX).contains(&n) {
        return None;
    }
    let steps = buf.get(off + 2..off + 2 + n)?;
    let sum: usize = steps.iter().map(|&b| b as usize).sum();
    (steps.iter().all(|&b| b != 0) && sum <= 256).then_some(n)
}

/// Axis stored as breakpoints: `[16-bit variable][N][N increasing values]`.
fn value_axis(buf: &[u8], off: usize) -> Option<usize> {
    let n = *buf.get(off + 2)? as usize;
    if !(AXIS_MIN..=AXIS_MAX).contains(&n) {
        return None;
    }
    let v = buf.get(off + 3..off + 3 + n)?;
    v.windows(2).all(|w| w[0] < w[1]).then_some(n)
}

/// Map describing itself at `off`.
#[derive(Clone, Copy)]
struct SelfMap {
    /// Points of the first axis (rows) and of the second one (columns: the
    /// values of a row are next to each other).
    rows: usize,
    cols: usize,
    data: usize,
    end: usize,
}

fn self_map(buf: &[u8], off: usize) -> Option<SelfMap> {
    let rows = step_axis(buf, off)?;
    let cols = step_axis(buf, off + 2 + rows)?;
    let data = off + 4 + rows + cols;
    let end = data + rows * cols;
    (end <= buf.len()).then_some(SelfMap {
        rows,
        cols,
        data,
        end,
    })
}

/// What an item is, from its start and its exact size.
enum Item {
    Map(SelfMap),
    Curve,
    Axis(usize),
    /// Does not describe itself: a bare map, or anything else.
    Bare,
}

fn item_at(buf: &[u8], off: usize, size: usize) -> Item {
    if let Some(m) = self_map(buf, off)
        && m.end == off + size
    {
        return Item::Map(m);
    }
    if let Some(n) = step_axis(buf, off) {
        if size == 2 + 2 * n {
            return Item::Curve;
        }
        if size == 2 + n {
            return Item::Axis(n);
        }
    }
    match value_axis(buf, off) {
        Some(n) if size == 3 + n => Item::Axis(n),
        _ => Item::Bare,
    }
}

// ---------------------------------------------------------------------------
// Step 1: address table
// ---------------------------------------------------------------------------

/// A table found: where it is, and the file offsets it leads to.
struct Table {
    start: usize,
    end: usize,
    items: Vec<usize>, // sorted, distinct
    exact: usize,
}

/// A run of 16-bit words that mostly increase by small steps.
struct Run {
    start: usize,
    end: usize,
    addresses: Vec<u16>, // sorted, distinct
}

fn runs(buf: &[u8], first: usize, big_endian: bool) -> Vec<Run> {
    let word = |k: usize| {
        let b = [buf[k], buf[k + 1]];
        if big_endian {
            u16::from_be_bytes(b)
        } else {
            u16::from_le_bytes(b)
        }
    };
    let mut out = Vec::new();
    let mut off = first;
    while off + 4 <= buf.len() {
        // Every word next to an increase belongs to the table; the others
        // (one or two in a row) are skipped.
        let start = off;
        let rises = |a: u16, b: u16| b > a && b - a <= MAX_STEP;
        // `anchor`: last word in order, the table may go on from it.
        let (mut prev, mut anchor, mut k) = (word(off), word(off), off + 2);
        let (mut end, mut breaks, mut repeats) = (off, 0usize, 0usize);
        let mut addresses: Vec<u16> = Vec::new();
        while k + 2 <= buf.len() {
            let w = word(k);
            if w == 0 || w == 0xFFFF || prev == 0 || prev == 0xFFFF {
                break;
            }
            if w == prev {
                repeats += 1;
                if repeats > MAX_REPEATS {
                    break;
                }
            } else if rises(prev, w) || rises(anchor, w) {
                (breaks, repeats) = (0, 0);
                if rises(prev, w) && addresses.last() != Some(&prev) {
                    addresses.push(prev);
                }
                addresses.push(w);
                anchor = w;
                end = k + 2;
            } else {
                breaks += 1;
                if breaks > MAX_BREAKS || addresses.is_empty() {
                    break;
                }
            }
            prev = w;
            k += 2;
        }
        addresses.sort_unstable();
        addresses.dedup();
        if addresses.len() >= MIN_ITEMS {
            out.push(Run {
                start,
                end,
                addresses,
            });
            off = end;
        } else {
            off = start + 2;
        }
    }
    out
}

/// Items of a run once its addresses are turned into file offsets: kept when
/// enough of them have exactly the size they describe.
fn table_of(buf: &[u8], run: &Run) -> Option<Table> {
    let len = buf.len() as i64;
    let mut best: Option<Table> = None;
    let mut shift = -0xF000i64;
    while shift < len {
        let items: Vec<usize> = run
            .addresses
            .iter()
            .map(|&a| a as i64 + shift)
            .filter(|o| (0..len).contains(o))
            .map(|o| o as usize)
            .collect();
        shift += SHIFT_STEP;
        if items.len() * 10 < run.addresses.len() * 9 || items.len() < MIN_ITEMS {
            continue;
        }
        let exact = items
            .windows(2)
            .filter(|w| !matches!(item_at(buf, w[0], w[1] - w[0]), Item::Bare))
            .count();
        if exact >= MIN_EXACT
            && exact * MIN_EXACT_SHARE >= items.len()
            && best.as_ref().is_none_or(|b| exact > b.exact)
        {
            best = Some(Table {
                start: run.start,
                end: run.end,
                items,
                exact,
            });
        }
    }
    best
}

/// Address tables of the dump, best first, never two over the same bytes.
fn tables(buf: &[u8]) -> Vec<Table> {
    if buf.len() > MAX_FILE {
        return Vec::new();
    }
    let mut found: Vec<Table> = Vec::new();
    for big_endian in [true, false] {
        for first in [0, 1] {
            found.extend(
                runs(buf, first, big_endian)
                    .iter()
                    .filter_map(|r| table_of(buf, r)),
            );
        }
    }
    found.sort_by_key(|t| (std::cmp::Reverse(t.exact), t.start));
    let mut out: Vec<Table> = Vec::new();
    for t in found {
        if out.iter().all(|o| t.end <= o.start || t.start >= o.end) {
            out.push(t);
        }
    }
    out
}

/// Start of every item of the dump (empty: no address table, not such an ECU).
pub(crate) fn item_offsets(buf: &[u8]) -> Vec<usize> {
    let mut items: Vec<usize> = tables(buf).into_iter().flat_map(|t| t.items).collect();
    items.sort_unstable();
    items.dedup();
    items
}

/// True when two dumps that both have an address table do not place their
/// items at the same offsets: comparing them byte by byte means nothing.
pub(crate) fn layouts_differ(a: &[usize], b: &[usize]) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let common = a.iter().filter(|o| b.binary_search(o).is_ok()).count();
    common * 2 < a.len().min(b.len())
}

fn bytes_as_values(buf: &[u8]) -> Vec<u16> {
    buf.iter().map(|&b| b as u16).collect()
}

/// Smallest and largest bare map.
const BARE_MIN: usize = 24;
const BARE_MAX: usize = 1024;

/// Shape (columns, rows) of a bare map of `values`: the sides are lengths of
/// axes of the same dump; among the possible ones, the smoothest surface, or
/// the squarest one when all the values are the same. The quality is None then.
fn bare_shape(values: &[u16], lengths: &[usize]) -> Option<(usize, usize, Option<Quality>)> {
    let n = values.len();
    lengths
        .iter()
        .filter(|&&c| c >= 3 && n.is_multiple_of(c) && lengths.contains(&(n / c)) && n / c >= 3)
        .map(|&c| (c, n / c, grid_quality(values, c, n / c)))
        .min_by(|a, b| {
            // A long and narrow shape must be clearly smoother to win.
            let gap = |(c, r, q): &(usize, usize, Option<Quality>)| {
                let ratio = *c.max(r) as f64 / *c.min(r) as f64;
                q.map_or(0.0, |q| q.avg_step) * ratio.sqrt()
            };
            (gap(a).total_cmp(&gap(b))).then(a.0.abs_diff(a.1).cmp(&b.0.abs_diff(b.1)))
        })
}

/// Maps reached through the address tables. Empty: no table.
pub(crate) fn table_maps(buf: &[u8]) -> Vec<Found> {
    let items = item_offsets(buf);
    let sized: Vec<(usize, Option<usize>)> = items
        .iter()
        .enumerate()
        .map(|(i, &o)| (o, items.get(i + 1).map(|n| n - o)))
        .collect();
    // Lengths of the axes that are items of their own: there are some only
    // when the maps are bare.
    let mut lengths: Vec<usize> = sized
        .iter()
        .filter_map(|&(o, s)| match item_at(buf, o, s?) {
            Item::Axis(n) => Some(n),
            _ => None,
        })
        .collect();
    lengths.sort_unstable();
    lengths.dedup();

    let mut out = Vec::new();
    for (off, size) in sized {
        if out.len() >= MAX_MAPS {
            break;
        }
        match size.map(|s| item_at(buf, off, s)) {
            Some(Item::Map(m)) => out.push(found_self_map(buf, off, &m)),
            Some(Item::Curve | Item::Axis(_)) => {}
            Some(Item::Bare) | None => {
                // A bare map has the size of two axes of the dump. Its position
                // and size are exact; "potential" when the surface does not
                // confirm the shape.
                let bare = size
                    .filter(|s| (BARE_MIN..=BARE_MAX).contains(s))
                    .and_then(|s| {
                        let shape = bare_shape(&bytes_as_values(&buf[off..off + s]), &lengths)?;
                        Some((s, shape))
                    });
                if let Some((size, (cols, rows, q))) = bare {
                    let sure = q.is_some_and(|q| q.is_header_map());
                    let confidence = if sure { "detected" } else { "potential" };
                    out.push(Found {
                        start: off,
                        end: off + size,
                        map: byte_map(buf, off, cols, rows, "table", confidence),
                    });
                    continue;
                }
                // Last item, or followed by unused bytes: its own description
                // must fit, with a real surface.
                let room = size.unwrap_or(usize::MAX);
                if let Some(m) = self_map(buf, off).filter(|m| m.end - off <= room) {
                    let vals = bytes_as_values(&buf[m.data..m.end]);
                    if grid_quality(&vals, m.cols, m.rows).is_some_and(|q| q.is_header_map()) {
                        out.push(found_self_map(buf, off, &m));
                    }
                }
            }
        }
    }
    out
}

fn found_self_map(buf: &[u8], start: usize, m: &SelfMap) -> Found {
    let mut map = byte_map(buf, m.data, m.cols, m.rows, "header", "detected");
    map.row_axis = Some(start + 2);
    map.col_axis = Some(start + 4 + m.rows);
    Found {
        start,
        end: m.end,
        map,
    }
}

/// A map of `cols` x `rows` bytes.
fn byte_map(
    buf: &[u8],
    offset: usize,
    cols: usize,
    rows: usize,
    method: &'static str,
    confidence: &'static str,
) -> DiffBlock {
    let bytes = &buf[offset..offset + cols * rows];
    DiffBlock {
        offset,
        length: bytes.len(),
        file1_hex: format_hex_preview(bytes, 16),
        file2_hex: String::new(),
        is_map_candidate: true,
        suggested_cols: cols,
        suggested_rows: rows,
        max_diff_pct: None,
        mean_diff_pct: None,
        raised: 0,
        lowered: 0,
        confidence,
        // 0 (not shown) for a map whose values are all the same.
        map_score: grid_quality(&bytes_as_values(bytes), cols, rows).map_or(0.0, |q| q.score()),
        method,
        big_endian: false,
        changed_bytes: 0,
        signed: false,
        col_axis: None,
        row_axis: None,
        axes_changed: 0,
    }
}

// ---------------------------------------------------------------------------
// Step 2: headers without a table
// ---------------------------------------------------------------------------

/// Maps describing themselves, without an address table to confirm them:
/// larger and smoother ones only, and at least HEADER_PAIRS of them must use
/// the same two variables (engine speed and load, in practice).
const HEADER_PAIRS: usize = 3;

pub(crate) fn scan_header8(buf: &[u8]) -> Vec<Found> {
    if !(MIN_FILE..=GUESS_MAX_FILE).contains(&buf.len()) {
        return Vec::new();
    }
    let candidate = |off: usize| -> Option<SelfMap> {
        let m = self_map(buf, off)?;
        let (x, y) = (off + 2, off + 4 + m.rows);
        let spread = |a: usize, n: usize| buf[a..a + n].iter().map(|&b| b as usize).sum::<usize>();
        // A zone filled with a few repeated bytes looks like headers too.
        let even = |a: usize, n: usize| buf[a..a + n].iter().all(|&b| b == buf[a]);
        if buf[off] == buf[y - 2] || even(x, m.rows) || even(y, m.cols) {
            return None;
        }
        if m.rows < 4
            || m.cols < 4
            || m.rows > 16
            || m.cols > 16
            || spread(x, m.rows) < 64
            || spread(y, m.cols) < 64
        {
            return None;
        }
        let values = bytes_as_values(&buf[m.data..m.end]);
        if is_ramp(&values) {
            return None;
        }
        grid_quality(&values, m.cols, m.rows)
            .filter(|q| q.span >= 4 && q.smooth >= 0.8 && q.big_jumps <= 0.1 && q.flat <= 0.9)
            .map(|_| m)
    };
    let variables = |off: usize, m: &SelfMap| (buf[off], buf[off + 2 + m.rows]);
    // Maps that do not overlap, among those `keep` accepts.
    let walk = |keep: &dyn Fn((u8, u8)) -> bool| {
        let mut out: Vec<(usize, SelfMap)> = Vec::new();
        let mut off = 0usize;
        while off + 8 <= buf.len() && out.len() < MAX_MAPS {
            match candidate(off).filter(|m| keep(variables(off, m))) {
                Some(m) => {
                    out.push((off, m));
                    off = m.end;
                }
                None => off += 1,
            }
        }
        out
    };
    let all = walk(&|_| true);
    let mut pairs: std::collections::HashMap<(u8, u8), usize> = std::collections::HashMap::new();
    for (off, m) in &all {
        *pairs.entry(variables(*off, m)).or_default() += 1;
    }
    pairs.retain(|_, n| *n >= HEADER_PAIRS);
    if pairs.is_empty() {
        return Vec::new();
    }
    walk(&|v| pairs.contains_key(&v))
        .iter()
        .map(|(off, m)| found_self_map(buf, *off, m))
        .collect()
}

// ---------------------------------------------------------------------------
// Step 3: blind search
// ---------------------------------------------------------------------------

/// Shapes tried (columns, rows), largest first.
const BLIND_SHAPES: [(usize, usize); 8] = [
    (16, 16),
    (16, 12),
    (12, 16),
    (12, 12),
    (16, 8),
    (8, 16),
    (10, 10),
    (8, 8),
];
/// Minimum smoothness.
const BLIND_SMOOTH: f64 = 0.88;
/// A grid found is moved by up to this many bytes to its smoothest place.
const BLIND_ADJUST: usize = 16;

/// Smooth grids of bytes outside `reserved` (sorted): "potential" only, the
/// shape is guessed. Stricter than the 16-bit search, bytes being smooth more
/// easily.
pub(crate) fn scan_blind8(buf: &[u8], reserved: &[(usize, usize)]) -> Vec<Found> {
    if !(MIN_FILE..=GUESS_MAX_FILE).contains(&buf.len()) {
        return Vec::new();
    }
    let vals = bytes_as_values(buf);
    let best_at = |off: usize, free_end: usize| -> Option<(Quality, usize, usize)> {
        BLIND_SHAPES
            .iter()
            .filter(|(c, r)| off + c * r <= free_end)
            .filter_map(|&(c, r)| {
                let g = &vals[off..off + c * r];
                let (lo, hi) = g
                    .iter()
                    .fold((u16::MAX, 0), |(a, b), &v| (a.min(v), b.max(v)));
                if !quick_smooth(g, c, r, lo, hi, BLIND_SMOOTH) {
                    return None;
                }
                let q = grid_quality(g, c, r)?;
                is_byte_surface(&q, g, c).then_some((q, c, r))
            })
            .max_by(|a, b| a.0.smooth.total_cmp(&b.0.smooth))
    };
    let mut out = Vec::new();
    let (mut off, mut next) = (0usize, 0usize);
    while off + 64 <= buf.len() && out.len() < MAX_MAPS {
        while next < reserved.len() && reserved[next].1 <= off {
            next += 1;
        }
        if next < reserved.len() && reserved[next].0 <= off {
            off = reserved[next].1;
            continue;
        }
        let free_end = reserved.get(next).map_or(buf.len(), |r| r.0);
        if best_at(off, free_end).is_none() {
            off += 1;
            continue;
        }
        // Smallest gaps, in value: a stray byte at the edge widens the range,
        // which flatters `smooth`.
        let place = (off..=off + BLIND_ADJUST)
            .filter_map(|o| best_at(o, free_end).map(|(q, c, r)| (q.avg_step, o, c, r)))
            .reduce(|best, cur| if cur.0 < best.0 { cur } else { best });
        let Some((_, start, cols, rows)) = place else {
            off += 1;
            continue;
        };
        let end = start + cols * rows;
        out.push(Found {
            start,
            end,
            map: byte_map(buf, start, cols, rows, "blind", "potential"),
        });
        off = end;
    }
    out
}

/// Values that go one way from end to end: a curve, not a map.
fn is_ramp(g: &[u16]) -> bool {
    let rising = g.windows(2).filter(|w| w[0] <= w[1]).count();
    let falling = g.windows(2).filter(|w| w[0] >= w[1]).count();
    rising.max(falling) * 20 > (g.len() - 1) * 19
}

/// A real surface of bytes: a gradient in both directions, with a visible
/// step from one row to the next (a curve or a ramp folded in rows is not a
/// map), and no 16-bit values read byte by byte.
fn is_byte_surface(q: &Quality, g: &[u16], cols: usize) -> bool {
    if !q.is_strict_map() || q.smooth < BLIND_SMOOTH || q.trend < 0.85 || q.flat > 0.45 {
        return false;
    }
    if is_ramp(g) {
        return false;
    }
    // Along the rows, the smooth direction of the bytes must not skip one.
    let gap = |d: usize| -> u64 {
        g.chunks(cols)
            .flat_map(|r| r.windows(d + 1).map(|w| w[0].abs_diff(w[d]) as u64))
            .sum()
    };
    gap(1) <= gap(2)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::engine::analyze_buffers;
    use crate::maps::detect_single_file_maps;

    /// Filler that never looks like a table or a map (pseudo-random bytes).
    fn noise(len: usize, seed: u32) -> Vec<u8> {
        let mut x = seed;
        (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                (x >> 8) as u8
            })
            .collect()
    }

    fn surface(rows: usize, cols: usize, base: usize) -> Vec<u8> {
        (0..rows * cols)
            .map(|i| (base + (i / cols) * 7 + (i % cols) * 3) as u8)
            .collect()
    }

    /// Axis as steps: `n` steps of 10, the last one up to 256 - 20.
    fn steps(var: u8, n: usize) -> Vec<u8> {
        let mut v = vec![var, n as u8];
        v.resize(1 + n, 10);
        v.push((236 - 10 * (n - 1)) as u8);
        v
    }

    /// 32 KB dump laid out as an M1.5: address table at 0x200 (CPU addresses
    /// from 0x8000), then curves and maps that describe themselves. Returns
    /// (dump, data offset and shape (rows, columns) of every map).
    pub(crate) fn m15_dump() -> (Vec<u8>, Vec<(usize, usize, usize)>) {
        let mut buf = noise(32 * 1024, 77);
        let (mut off, mut addresses, mut maps) = (0x468, Vec::new(), Vec::new());
        let shapes = [(12, 12), (16, 4), (7, 6), (8, 4), (6, 6), (12, 7)];
        for k in 0..24usize {
            addresses.push(off);
            let (rows, cols) = shapes[k % shapes.len()];
            let mut item = steps(0x3B, rows);
            if k % 2 == 0 {
                item.extend(steps(0x40, cols));
                maps.push((off + item.len(), rows, cols));
                item.extend(surface(rows, cols, 20 + k));
            } else {
                item.extend(surface(1, rows, 60));
            }
            buf[off..off + item.len()].copy_from_slice(&item);
            off += item.len();
        }
        buf[0x1F0..0x200].fill(0xFF);
        for (i, a) in addresses.iter().enumerate() {
            buf[0x200 + 2 * i..0x202 + 2 * i].copy_from_slice(&(*a as u16 + 0x8000).to_be_bytes());
        }
        let end = 0x200 + 2 * addresses.len();
        buf[end..end + 16].fill(0xFF);
        (buf, maps)
    }

    #[test]
    fn address_table_gives_every_map_and_nothing_else() {
        let (buf, expected) = m15_dump();
        let (maps, _) = detect_single_file_maps(&buf);
        let got: Vec<_> = maps
            .iter()
            .map(|m| (m.offset, m.suggested_rows, m.suggested_cols))
            .collect();
        assert_eq!(got, expected);
        for m in &maps {
            assert_eq!((m.method, m.confidence), ("header", "detected"));
            assert_eq!(m.length, m.suggested_rows * m.suggested_cols, "bytes");
            let (x, y) = (m.row_axis.unwrap(), m.col_axis.unwrap());
            assert_eq!(buf[x - 2..x], [0x3B, m.suggested_rows as u8]);
            assert_eq!(buf[y - 2..y], [0x40, m.suggested_cols as u8]);
        }
    }

    /// M3.8 / M4.4 layout: little-endian addresses, axes apart, bare maps.
    #[test]
    fn bare_maps_take_their_shape_from_the_axes() {
        let mut buf = noise(64 * 1024, 5);
        let (mut off, mut addresses, mut expected) = (0x8B00usize, Vec::new(), Vec::new());
        for k in 0..30usize {
            addresses.push(off);
            let item = if k < 8 {
                steps(0xA4, if k % 2 == 0 { 10 } else { 8 })
            } else {
                expected.push((off, 8, 10));
                surface(8, 10, k)
            };
            buf[off..off + item.len()].copy_from_slice(&item);
            off += item.len();
        }
        expected.pop(); // the last item has no end: its size is unknown
        buf[0x8400..0x8480].fill(0);
        for (i, a) in addresses.iter().enumerate() {
            buf[0x8410 + 2 * i..0x8412 + 2 * i].copy_from_slice(&(*a as u16).to_le_bytes());
        }
        let maps = table_maps(&buf);
        let got: Vec<_> = maps
            .iter()
            .map(|f| (f.map.offset, f.map.suggested_rows, f.map.suggested_cols))
            .collect();
        assert_eq!(got, expected);
        assert!(maps.iter().all(|f| f.map.method == "table"));
    }

    #[test]
    fn headers_are_found_without_the_table() {
        let (mut buf, expected) = m15_dump();
        buf[0x200..0x240].fill(0xFF);
        assert!(table_maps(&buf).is_empty());
        let found = scan_header8(&buf);
        assert!(found.len() >= 6, "{} of {}", found.len(), expected.len());
        for f in &found {
            let shape = (f.map.offset, f.map.suggested_rows, f.map.suggested_cols);
            assert!(expected.contains(&shape), "{shape:x?} is not a map");
        }
    }

    #[test]
    fn noise_and_filled_zones_hold_no_8bit_map() {
        let mut filled = vec![0x08u8; 64 * 1024];
        filled[0x4000..0x8000].fill(0xFF);
        let ramp: Vec<u8> = (0..64 * 1024).map(|i| (i / 3) as u8).collect();
        for buf in [noise(128 * 1024, 9), filled, ramp] {
            assert!(item_offsets(&buf).is_empty());
            assert!(scan_header8(&buf).is_empty());
            assert!(scan_blind8(&buf, &[]).is_empty());
        }
    }

    #[test]
    fn blind_search_finds_a_map_of_bytes_as_potential() {
        let mut buf = noise(16 * 1024, 3);
        let map: Vec<u8> = (0..256)
            .map(|i| (40 + (i / 16) * 6 + (i % 16) * 5 - (i / 16) * (i % 16) / 4) as u8)
            .collect();
        buf[0x1235..0x1335].copy_from_slice(&map);
        let found = scan_blind8(&buf, &[]);
        assert_eq!(found.len(), 1);
        let m = &found[0].map;
        assert_eq!(
            (m.offset, m.length, m.confidence),
            (0x1235, 256, "potential")
        );
    }

    #[test]
    fn truncated_dumps_do_not_panic() {
        let (buf, _) = m15_dump();
        for len in (0..0x1200).step_by(7).chain([buf.len() - 1]) {
            let _ = detect_single_file_maps(&buf[..len]);
            let _ = detect_single_file_maps(&buf[buf.len() - len..]);
        }
    }

    #[test]
    fn a_modified_8bit_map_is_listed_whole() {
        let (f1, maps) = m15_dump();
        let (off, rows, cols) = maps[0];
        let mut f2 = f1.clone();
        // Half of the map raised, and one step of its first axis changed.
        f2[off..off + rows * cols / 2]
            .iter_mut()
            .for_each(|b| *b += 2);
        f2[0x468 + 4] += 1;
        let s = analyze_buffers(&f1, &f2, false);
        assert_eq!(s.map_candidates.len(), 1, "that map and no other");
        let m = &s.map_candidates[0];
        assert_eq!((m.offset, m.length), (off, rows * cols));
        assert_eq!((m.suggested_rows, m.suggested_cols), (rows, cols));
        assert_eq!((m.raised, m.lowered), (rows * cols / 2, 0));
        assert_eq!((m.changed_bytes, m.axes_changed), (rows * cols / 2 + 1, 1));
        assert_eq!(m.max_diff_pct, Some(10.0), "from 20 to 22");
        assert!(s.warnings.is_empty());
    }

    #[test]
    fn another_layout_is_warned_about() {
        let (f1, _) = m15_dump();
        // Same program, calibration moved by 0x1001 bytes.
        let mut f2 = noise(f1.len(), 4);
        f2[0x1600..0x3000].copy_from_slice(&f1[0x5FF..0x1FFF]);
        f2[0x1469..0x2468].copy_from_slice(&f1[0x468..0x1467]);
        f2[0x1F0..0x250].copy_from_slice(&f1[0x1F0..0x250]);
        for i in 0..24 {
            let at = 0x200 + 2 * i;
            let a = u16::from_be_bytes([f1[at], f1[at + 1]]) + 0x1001;
            f2[at..at + 2].copy_from_slice(&a.to_be_bytes());
        }
        assert_eq!(item_offsets(&f2).len(), item_offsets(&f1).len());
        assert_eq!(analyze_buffers(&f1, &f2, false).warnings.len(), 1);
    }
}
