//! A2L (ASAP2) import: names, positions, formats, scalings and axes of the
//! calibration maps described by the ECU's A2L file ("DAMOS").
//!
//! Only what HexRegius needs is read:
//! - MOD_COMMON: default byte order and alignments;
//! - RECORD_LAYOUT: order and data types of the items of a map in memory;
//! - COMPU_METHOD: raw -> real value (IDENTICAL, LINEAR, linear RAT_FUNC),
//!   format (decimals) and unit;
//! - CHARACTERISTIC (VALUE, CURVE, MAP, VAL_BLK) and AXIS_PTS (shared axes).
//!
//! A2L addresses are ECU memory addresses: the file offset is address - base.
//! The base is detected (the one that puts the most maps inside the file)
//! unless the user gives it.

use serde::Serialize;
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Tokens and blocks
// ---------------------------------------------------------------------------

/// Splits the A2L text into tokens: words, and quoted strings (without the
/// quotes). Comments (/* */ and //) are skipped.
fn tokenize(text: &str) -> Vec<&str> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_whitespace() {
            i += 1;
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i += 2;
        } else if c == b'/' && b.get(i + 1) == Some(&b'/') {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if c == b'"' {
            let start = i + 1;
            i += 1;
            while i < b.len() && b[i] != b'"' {
                if b[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
            out.push(text.get(start..i.min(b.len())).unwrap_or(""));
            i += 1;
        } else {
            let start = i;
            while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'"' {
                i += 1;
            }
            out.push(text.get(start..i).unwrap_or(""));
        }
    }
    out
}

/// A /begin KIND ... /end KIND block: its own tokens and its sub-blocks.
#[derive(Debug, Default)]
struct Block<'a> {
    kind: &'a str,
    args: Vec<&'a str>,
    children: Vec<Block<'a>>,
}

impl<'a> Block<'a> {
    /// Tokens following a keyword among the block's own tokens.
    fn after(&self, keyword: &str) -> Option<&[&'a str]> {
        let k = self.args.iter().position(|t| *t == keyword)?;
        Some(&self.args[k + 1..])
    }
}

fn parse_blocks<'a>(tokens: &[&'a str]) -> Block<'a> {
    let mut stack: Vec<Block<'a>> = vec![Block::default()];
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "/begin" if i + 1 < tokens.len() => {
                stack.push(Block {
                    kind: tokens[i + 1],
                    ..Default::default()
                });
                i += 2;
            }
            "/end" => {
                if stack.len() > 1 {
                    let done = stack.pop().unwrap_or_default();
                    if let Some(parent) = stack.last_mut() {
                        parent.children.push(done);
                    }
                }
                i += 2;
            }
            t => {
                if let Some(cur) = stack.last_mut() {
                    cur.args.push(t);
                }
                i += 1;
            }
        }
    }
    while stack.len() > 1 {
        let done = stack.pop().unwrap_or_default();
        if let Some(parent) = stack.last_mut() {
            parent.children.push(done);
        }
    }
    stack.pop().unwrap_or_default()
}

/// All blocks of a kind, at any depth.
fn collect<'b, 'a>(b: &'b Block<'a>, kind: &str, out: &mut Vec<&'b Block<'a>>) {
    for c in &b.children {
        if c.kind == kind {
            out.push(c);
        }
        collect(c, kind, out);
    }
}

fn num(t: &str) -> Option<f64> {
    let t = t.trim();
    if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return u64::from_str_radix(h, 16).ok().map(|v| v as f64);
    }
    t.parse::<f64>().ok()
}

fn addr(t: &str) -> Option<u64> {
    let t = t.trim();
    if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return u64::from_str_radix(h, 16).ok();
    }
    t.parse::<u64>().ok()
}

// ---------------------------------------------------------------------------
// Data types, conversions, record layouts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
enum DType {
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    F32,
}

impl DType {
    fn parse(t: &str) -> Option<Self> {
        Some(match t {
            "UBYTE" => Self::U8,
            "SBYTE" => Self::I8,
            "UWORD" => Self::U16,
            "SWORD" => Self::I16,
            "ULONG" => Self::U32,
            "SLONG" => Self::I32,
            "FLOAT32_IEEE" => Self::F32,
            _ => return None,
        })
    }
    fn size(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 1,
            Self::U16 | Self::I16 => 2,
            _ => 4,
        }
    }
    fn signed(self) -> bool {
        matches!(self, Self::I8 | Self::I16 | Self::I32)
    }
    /// HexRegius format name (see parseFormat in utils.js).
    fn format(self) -> &'static str {
        match self {
            Self::U8 | Self::I8 => "8-bit",
            Self::U16 | Self::I16 => "16-bit",
            Self::U32 | Self::I32 => "32-bit",
            Self::F32 => "float",
        }
    }
    fn read(self, buf: &[u8], off: usize, big_endian: bool) -> Option<f64> {
        let s = buf.get(off..off + self.size())?;
        let u = |n: usize| -> u64 {
            let mut v = 0u64;
            for k in 0..n {
                let byte = if big_endian { s[k] } else { s[n - 1 - k] };
                v = (v << 8) | byte as u64;
            }
            v
        };
        Some(match self {
            Self::U8 => s[0] as f64,
            Self::I8 => s[0] as i8 as f64,
            Self::U16 => u(2) as f64,
            Self::I16 => u(2) as u16 as i16 as f64,
            Self::U32 => u(4) as f64,
            Self::I32 => u(4) as u32 as i32 as f64,
            Self::F32 => f32::from_bits(u(4) as u32) as f64,
        })
    }
}

/// Size of a RESERVED item (BYTE / WORD / LONG).
fn reserved_size(t: &str) -> usize {
    match t {
        "WORD" => 2,
        "LONG" => 4,
        _ => 1,
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Scaling {
    pub factor: f64,
    pub add: f64,
    pub unit: String,
    pub decimals: u32,
}

impl Scaling {
    fn raw() -> Self {
        Self {
            factor: 1.0,
            add: 0.0,
            unit: String::new(),
            decimals: 0,
        }
    }
}

/// "%6.2" -> 2 decimals.
fn decimals_of(format: &str) -> u32 {
    format
        .split('.')
        .nth(1)
        .and_then(|d| d.trim().parse::<u32>().ok())
        .unwrap_or(0)
        .min(6)
}

/// COMPU_METHOD -> scaling (real = raw × factor + add). Conversions that
/// are not linear (tables, formulas) give the raw values, with the unit.
fn compu_method(b: &Block) -> Scaling {
    let a = &b.args;
    let kind = a.get(2).copied().unwrap_or("");
    let mut s = Scaling {
        decimals: a.get(3).map(|f| decimals_of(f)).unwrap_or(0),
        unit: a.get(4).copied().unwrap_or("").to_string(),
        ..Scaling::raw()
    };
    match kind {
        "LINEAR" => {
            let coeffs = b.after("COEFFS_LINEAR").unwrap_or(&[]);
            let f = coeffs.first().and_then(|t| num(t)).unwrap_or(0.0);
            let o = coeffs.get(1).and_then(|t| num(t)).unwrap_or(0.0);
            if f != 0.0 {
                s.factor = f;
                s.add = o;
            }
        }
        "RAT_FUNC" => {
            // raw = (a·p² + b·p + c) / (d·p² + e·p + f): linear when a = d = e = 0.
            if let Some(c) = b.after("COEFFS") {
                let v: Vec<f64> = c.iter().take(6).filter_map(|t| num(t)).collect();
                if v.len() == 6
                    && v[0] == 0.0
                    && v[3] == 0.0
                    && v[4] == 0.0
                    && v[1] != 0.0
                    && v[5] != 0.0
                {
                    s.factor = v[5] / v[1];
                    s.add = -v[2] / v[1];
                }
            }
        }
        _ => {}
    }
    s
}

#[derive(Debug, Clone)]
enum Item {
    NoAxisPts(char, DType),
    AxisPts(char, DType),
    FncValues(DType, bool), // column_dir
    Skip(usize),
    FixNoAxisPts(char, usize),
}

#[derive(Debug, Clone, Default)]
struct Layout {
    items: Vec<Item>, // positioned items, in memory order
    fixed: Vec<Item>, // FIX_NO_AXIS_PTS_X / Y (no position)
}

fn record_layout(b: &Block) -> Layout {
    let a = &b.args;
    let mut positioned: Vec<(u32, Item)> = Vec::new();
    let mut fixed = Vec::new();
    let mut i = 1; // a[0] = name
    while i < a.len() {
        let kw = a[i];
        let pos = a.get(i + 1).and_then(|t| t.parse::<u32>().ok());
        let dtype = a.get(i + 2).and_then(|t| DType::parse(t));
        let axis = kw.chars().last().unwrap_or('X');
        match kw {
            "FNC_VALUES" => {
                if let (Some(p), Some(d)) = (pos, dtype) {
                    let column_dir = a.get(i + 3).is_some_and(|t| *t == "COLUMN_DIR");
                    positioned.push((p, Item::FncValues(d, column_dir)));
                }
                i += 5;
                continue;
            }
            "NO_AXIS_PTS_X" | "NO_AXIS_PTS_Y" => {
                if let (Some(p), Some(d)) = (pos, dtype) {
                    positioned.push((p, Item::NoAxisPts(axis, d)));
                }
                i += 3;
                continue;
            }
            "AXIS_PTS_X" | "AXIS_PTS_Y" => {
                if let (Some(p), Some(d)) = (pos, dtype) {
                    positioned.push((p, Item::AxisPts(axis, d)));
                }
                i += 5;
                continue;
            }
            "FIX_NO_AXIS_PTS_X" | "FIX_NO_AXIS_PTS_Y" => {
                if let Some(n) = a.get(i + 1).and_then(|t| t.parse::<usize>().ok()) {
                    fixed.push(Item::FixNoAxisPts(axis, n));
                }
                i += 2;
                continue;
            }
            "RESERVED" => {
                if let Some(p) = pos {
                    positioned.push((
                        p,
                        Item::Skip(reserved_size(a.get(i + 2).copied().unwrap_or(""))),
                    ));
                }
                i += 3;
                continue;
            }
            "SRC_ADDR_X" | "SRC_ADDR_Y" | "RIP_ADDR_X" | "RIP_ADDR_Y" | "RIP_ADDR_W"
            | "OFFSET_X" | "OFFSET_Y" | "SHIFT_OP_X" | "SHIFT_OP_Y" | "DIST_OP_X" | "DIST_OP_Y"
            | "IDENTIFICATION" => {
                if let (Some(p), Some(d)) = (pos, dtype) {
                    positioned.push((p, Item::Skip(d.size())));
                }
                i += 3;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    positioned.sort_by_key(|(p, _)| *p);
    Layout {
        items: positioned.into_iter().map(|(_, it)| it).collect(),
        fixed,
    }
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct A2lAxis {
    pub name: String,
    /// Raw breakpoints (read from the file, or computed for fixed axes).
    pub raw: Vec<f64>,
    pub scaling: Scaling,
}

#[derive(Debug, Clone, Serialize)]
pub struct A2lEntry {
    pub name: String,
    pub description: String,
    /// VALUE, CURVE, MAP or VAL_BLK.
    pub kind: String,
    /// File offset of the values.
    pub offset: usize,
    /// Grid as shown by HexRegius (row-major): columns and rows.
    pub cols: usize,
    pub rows: usize,
    /// HexRegius format: 8-bit, 16-bit, 32-bit or float.
    pub format: String,
    pub big_endian: bool,
    pub signed: bool,
    pub scaling: Scaling,
    /// Axis along the columns / along the rows (already swapped for maps
    /// stored column by column).
    pub col_axis: Option<A2lAxis>,
    pub row_axis: Option<A2lAxis>,
}

#[derive(Debug, Clone, Serialize)]
pub struct A2lImport {
    pub entries: Vec<A2lEntry>,
    pub base: u64,
    pub base_detected: bool,
    pub characteristics: usize,
    /// Maps outside the file, with an unsupported data type / layout, etc.
    pub skipped: usize,
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

struct Ctx<'a, 'b> {
    buf: &'b [u8],
    base: u64,
    big_endian: bool,
    align: HashMap<usize, usize>, // data size -> alignment
    layouts: HashMap<&'a str, Layout>,
    methods: HashMap<&'a str, Scaling>,
    axis_pts: HashMap<&'a str, &'b Block<'a>>,
}

impl Ctx<'_, '_> {
    fn scaling(&self, name: &str) -> Scaling {
        self.methods.get(name).cloned().unwrap_or_else(Scaling::raw)
    }

    fn offset_of(&self, address: u64) -> Option<usize> {
        address
            .checked_sub(self.base)
            .map(|o| o as usize)
            .filter(|o| *o < self.buf.len())
    }

    fn aligned(&self, address: u64, cur: usize, size: usize) -> usize {
        let a = *self.align.get(&size).unwrap_or(&size);
        if a <= 1 {
            return cur;
        }
        let abs = address as usize + cur;
        cur + (a - abs % a) % a
    }

    fn endian_of(&self, b: &Block) -> bool {
        match b.after("BYTE_ORDER").and_then(|t| t.first()).copied() {
            Some("MSB_FIRST") | Some("BIG_ENDIAN") => true,
            Some("MSB_LAST") | Some("LITTLE_ENDIAN") => false,
            _ => self.big_endian,
        }
    }

    /// Shared axis (AXIS_PTS): raw breakpoints read from the file.
    fn shared_axis(&self, name: &str) -> Option<A2lAxis> {
        let b = self.axis_pts.get(name)?;
        let a = &b.args;
        let address = addr(a.get(2)?)?;
        let layout = self.layouts.get(a.get(4)?)?;
        let max = a.get(7).and_then(|t| t.parse::<usize>().ok()).unwrap_or(0);
        let big = self.endian_of(b);
        let start = self.offset_of(address)?;
        let mut cur = 0usize;
        let mut n = layout
            .fixed
            .iter()
            .find_map(|it| match it {
                Item::FixNoAxisPts(_, n) => Some(*n),
                _ => None,
            })
            .unwrap_or(max);
        for it in &layout.items {
            match it {
                Item::NoAxisPts(_, d) => {
                    cur = self.aligned(address, cur, d.size());
                    let v = d.read(self.buf, start + cur, big)? as usize;
                    if v > 0 && (max == 0 || v <= max) {
                        n = v;
                    }
                    cur += d.size();
                }
                Item::AxisPts(_, d) => {
                    cur = self.aligned(address, cur, d.size());
                    let raw: Option<Vec<f64>> = (0..n)
                        .map(|k| d.read(self.buf, start + cur + k * d.size(), big))
                        .collect();
                    return Some(A2lAxis {
                        name: a.get(3).copied().unwrap_or("").to_string(),
                        raw: raw?,
                        scaling: self.scaling(a.get(6).copied().unwrap_or("")),
                    });
                }
                Item::Skip(s) => cur += s,
                _ => {}
            }
        }
        None
    }

    fn characteristic(&self, b: &Block) -> Option<A2lEntry> {
        let a = &b.args;
        let name = a.first()?.to_string();
        let kind = a.get(2).copied()?;
        let address = addr(a.get(3)?)?;
        let layout = self.layouts.get(a.get(4)?)?;
        let scaling = self.scaling(a.get(6).copied().unwrap_or(""));
        let big = self.endian_of(b);
        let start = self.offset_of(address)?;

        // Axes described in the characteristic: X then Y.
        let descr: Vec<&Block> = b
            .children
            .iter()
            .filter(|c| c.kind == "AXIS_DESCR")
            .collect();
        let mut counts = [0usize; 2];
        let mut axes: [Option<A2lAxis>; 2] = [None, None];
        for (k, d) in descr.iter().take(2).enumerate() {
            let da = &d.args;
            counts[k] = da.get(3).and_then(|t| t.parse::<usize>().ok()).unwrap_or(0);
            let ax_scaling = self.scaling(da.get(2).copied().unwrap_or(""));
            let ax_name = da.get(1).copied().unwrap_or("").to_string();
            if let Some(r) = d.after("AXIS_PTS_REF").and_then(|t| t.first()) {
                if let Some(mut ax) = self.shared_axis(r) {
                    counts[k] = ax.raw.len();
                    if ax.name.is_empty() || ax.name == "NO_INPUT_QUANTITY" {
                        ax.name = ax_name.clone();
                    }
                    axes[k] = Some(ax);
                }
            } else if let Some(p) = d.after("FIX_AXIS_PAR") {
                let v: Vec<f64> = p.iter().take(3).filter_map(|t| num(t)).collect();
                if v.len() == 3 {
                    counts[k] = v[2] as usize;
                    let step = 2f64.powf(v[1]);
                    axes[k] = Some(A2lAxis {
                        name: ax_name.clone(),
                        raw: (0..counts[k]).map(|i| v[0] + i as f64 * step).collect(),
                        scaling: ax_scaling.clone(),
                    });
                }
            } else if let Some(p) = d.after("FIX_AXIS_PAR_DIST") {
                let v: Vec<f64> = p.iter().take(3).filter_map(|t| num(t)).collect();
                if v.len() == 3 {
                    counts[k] = v[2] as usize;
                    axes[k] = Some(A2lAxis {
                        name: ax_name.clone(),
                        raw: (0..counts[k]).map(|i| v[0] + i as f64 * v[1]).collect(),
                        scaling: ax_scaling.clone(),
                    });
                }
            }
            // Inline axis (STD_AXIS): read below with the layout.
            if axes[k].is_none() {
                axes[k] = Some(A2lAxis {
                    name: ax_name,
                    raw: Vec::new(),
                    scaling: ax_scaling,
                });
            }
        }
        for it in &layout.fixed {
            if let Item::FixNoAxisPts(ax, n) = it {
                counts[usize::from(*ax == 'Y')] = *n;
            }
        }

        let (mut nx, mut ny) = match kind {
            "VALUE" => (1, 1),
            "CURVE" => (counts[0], 1),
            "MAP" => (counts[0], counts[1]),
            "VAL_BLK" => {
                let n = b
                    .after("NUMBER")
                    .and_then(|t| t.first())
                    .and_then(|t| t.parse::<usize>().ok())
                    .or_else(|| {
                        let m = b.after("MATRIX_DIM")?;
                        let d: Vec<usize> =
                            m.iter().take(3).filter_map(|t| t.parse().ok()).collect();
                        Some(d.iter().filter(|v| **v > 0).product())
                    })?;
                (n, 1)
            }
            _ => return None,
        };

        let mut cur = 0usize;
        let mut values: Option<(usize, DType, bool)> = None;
        for it in &layout.items {
            match it {
                Item::NoAxisPts(ax, d) => {
                    cur = self.aligned(address, cur, d.size());
                    let v = d.read(self.buf, start + cur, big)? as usize;
                    let (n, max) = if *ax == 'X' {
                        (&mut nx, counts[0])
                    } else {
                        (&mut ny, counts[1])
                    };
                    if v > 0 && (max == 0 || v <= max) {
                        *n = v;
                    }
                    cur += d.size();
                }
                Item::AxisPts(ax, d) => {
                    cur = self.aligned(address, cur, d.size());
                    let (k, n) = if *ax == 'X' { (0, nx) } else { (1, ny) };
                    let raw: Option<Vec<f64>> = (0..n)
                        .map(|i| d.read(self.buf, start + cur + i * d.size(), big))
                        .collect();
                    if let Some(axis) = axes[k].as_mut() {
                        axis.raw = raw?;
                    }
                    cur += n * d.size();
                }
                Item::FncValues(d, column_dir) => {
                    cur = self.aligned(address, cur, d.size());
                    values = Some((cur, *d, *column_dir));
                    cur += nx * ny * d.size();
                }
                Item::Skip(s) => cur += s,
                Item::FixNoAxisPts(..) => {}
            }
        }
        let (vcur, dtype, column_dir) = values?;
        if nx == 0 || ny == 0 || start + cur > self.buf.len() {
            return None;
        }
        // Axes whose breakpoints could not be found: none.
        let mut x_axis = axes[0].take().filter(|a| a.raw.len() == nx);
        let mut y_axis = axes[1].take().filter(|a| a.raw.len() == ny);
        if kind != "MAP" {
            y_axis = None;
            if kind != "CURVE" {
                x_axis = None;
            }
        }
        // HexRegius grid is row-major: a map stored column by column (all Y
        // values of each X) shows X along the rows.
        let (cols, rows, col_axis, row_axis) = if kind == "MAP" && column_dir {
            (ny, nx, y_axis, x_axis)
        } else {
            (nx, ny, x_axis, y_axis)
        };
        Some(A2lEntry {
            name,
            description: a.get(1).copied().unwrap_or("").to_string(),
            kind: kind.to_string(),
            offset: start + vcur,
            cols,
            rows,
            format: dtype.format().to_string(),
            big_endian: big,
            signed: dtype.signed(),
            scaling,
            col_axis,
            row_axis,
        })
    }
}

/// Base (address of file offset 0) that puts the most addresses in the file.
fn detect_base(addresses: &[u64], len: usize) -> u64 {
    let mut candidates = vec![0u64];
    for a in addresses.iter().take(4000) {
        for mask in [0xFFFF_0000u64, 0xFFF0_0000, 0xFF00_0000, 0xF000_0000] {
            candidates.push(a & mask);
        }
    }
    candidates.sort_unstable();
    candidates.dedup();
    let inside = |base: u64| {
        addresses
            .iter()
            .filter(|a| **a >= base && ((**a - base) as usize) < len)
            .count()
    };
    // Most addresses inside; on a tie, the lowest base.
    candidates
        .into_iter()
        .map(|b| (inside(b), b))
        .max_by(|x, y| x.0.cmp(&y.0).then(y.1.cmp(&x.1)))
        .map(|(_, b)| b)
        .unwrap_or(0)
}

/// Reads the A2L text and places its maps in `buf`.
pub fn import(text: &str, buf: &[u8], base: Option<u64>) -> Result<A2lImport, String> {
    let tokens = tokenize(text);
    let root = parse_blocks(&tokens);

    let mut chars = Vec::new();
    collect(&root, "CHARACTERISTIC", &mut chars);
    if chars.is_empty() {
        return Err("No CHARACTERISTIC found: this is not an A2L (ASAP2) file".to_string());
    }

    let mut big_endian = false;
    let mut align: HashMap<usize, usize> = HashMap::from([(1, 1), (2, 2), (4, 4)]);
    let mut commons = Vec::new();
    collect(&root, "MOD_COMMON", &mut commons);
    if let Some(mc) = commons.first() {
        if let Some(t) = mc.after("BYTE_ORDER").and_then(|t| t.first()) {
            big_endian = matches!(*t, "MSB_FIRST" | "BIG_ENDIAN");
        }
        for (kw, size) in [
            ("ALIGNMENT_BYTE", 1),
            ("ALIGNMENT_WORD", 2),
            ("ALIGNMENT_LONG", 4),
        ] {
            if let Some(v) = mc
                .after(kw)
                .and_then(|t| t.first())
                .and_then(|t| t.parse().ok())
            {
                align.insert(size, v);
            }
        }
    }

    let mut layouts_b = Vec::new();
    collect(&root, "RECORD_LAYOUT", &mut layouts_b);
    let layouts = layouts_b
        .iter()
        .filter_map(|b| Some((*b.args.first()?, record_layout(b))))
        .collect();
    let mut methods_b = Vec::new();
    collect(&root, "COMPU_METHOD", &mut methods_b);
    let methods = methods_b
        .iter()
        .filter_map(|b| Some((*b.args.first()?, compu_method(b))))
        .collect();
    let mut axis_b = Vec::new();
    collect(&root, "AXIS_PTS", &mut axis_b);
    let axis_pts = axis_b
        .iter()
        .filter_map(|b| Some((*b.args.first()?, *b)))
        .collect();

    let addresses: Vec<u64> = chars
        .iter()
        .filter_map(|c| c.args.get(3).and_then(|t| addr(t)))
        .collect();
    let base_detected = base.is_none();
    let base = base.unwrap_or_else(|| detect_base(&addresses, buf.len()));

    let ctx = Ctx {
        buf,
        base,
        big_endian,
        align,
        layouts,
        methods,
        axis_pts,
    };
    let mut entries: Vec<A2lEntry> = chars.iter().filter_map(|c| ctx.characteristic(c)).collect();
    entries.sort_by_key(|e| e.name.to_lowercase());
    Ok(A2lImport {
        skipped: chars.len() - entries.len(),
        characteristics: chars.len(),
        entries,
        base,
        base_detected,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A2L: &str = r#"
/* test */
/begin PROJECT P ""
 /begin MODULE M ""
  /begin MOD_COMMON "" BYTE_ORDER MSB_LAST ALIGNMENT_WORD 2 /end MOD_COMMON
  /begin COMPU_METHOD CM_NM "torque" RAT_FUNC "%6.1" "Nm" COEFFS 0 10 0 0 0 1 /end COMPU_METHOD
  /begin COMPU_METHOD CM_RPM "" LINEAR "%5.0" "rpm" COEFFS_LINEAR 1 0 /end COMPU_METHOD
  /begin COMPU_METHOD CM_ID "" IDENTICAL "%3.0" "" /end COMPU_METHOD
  /begin RECORD_LAYOUT RL_MAP
    NO_AXIS_PTS_X 1 UWORD
    NO_AXIS_PTS_Y 2 UWORD
    AXIS_PTS_X 3 UWORD INDEX_INCR DIRECT
    AXIS_PTS_Y 4 UWORD INDEX_INCR DIRECT
    FNC_VALUES 5 SWORD COLUMN_DIR DIRECT
  /end RECORD_LAYOUT
  /begin RECORD_LAYOUT RL_VAL FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
  /begin CHARACTERISTIC TQ_LIM "Torque limiter" MAP 0x80000010 RL_MAP 0 CM_NM -500 500
    /begin AXIS_DESCR STD_AXIS nmot CM_RPM 4 0 8000 /end AXIS_DESCR
    /begin AXIS_DESCR STD_AXIS tq CM_ID 3 0 100 /end AXIS_DESCR
  /end CHARACTERISTIC
  /begin CHARACTERISTIC SWITCH "A switch" VALUE 0x80000000 RL_VAL 0 CM_ID 0 255 /end CHARACTERISTIC
  /begin CHARACTERISTIC OUTSIDE "" VALUE 0x90000000 RL_VAL 0 CM_ID 0 255 /end CHARACTERISTIC
 /end MODULE
/end PROJECT
"#;

    fn file() -> Vec<u8> {
        let mut b = vec![0u8; 0x100];
        b[0] = 7; // SWITCH
        let w =
            |b: &mut Vec<u8>, off: usize, v: u16| b[off..off + 2].copy_from_slice(&v.to_le_bytes());
        w(&mut b, 0x10, 4); // nx
        w(&mut b, 0x12, 3); // ny
        for (k, v) in [1000u16, 2000, 3000, 4000].iter().enumerate() {
            w(&mut b, 0x14 + k * 2, *v);
        }
        for (k, v) in [10u16, 50, 90].iter().enumerate() {
            w(&mut b, 0x1C + k * 2, *v);
        }
        for k in 0..12 {
            w(&mut b, 0x22 + k * 2, (k as u16) * 100);
        }
        b
    }

    #[test]
    fn reads_maps_values_and_axes() {
        let r = import(A2L, &file(), None).unwrap();
        assert_eq!(r.base, 0x8000_0000);
        assert!(r.base_detected);
        assert_eq!((r.characteristics, r.entries.len(), r.skipped), (3, 2, 1));

        let sw = r.entries.iter().find(|e| e.name == "SWITCH").unwrap();
        assert_eq!(
            (sw.offset, sw.format.as_str(), sw.cols, sw.rows),
            (0, "8-bit", 1, 1)
        );

        let m = r.entries.iter().find(|e| e.name == "TQ_LIM").unwrap();
        assert_eq!(m.offset, 0x22);
        assert!(m.signed && !m.big_endian);
        assert_eq!(m.format, "16-bit");
        assert!((m.scaling.factor - 0.1).abs() < 1e-12);
        assert_eq!((m.scaling.unit.as_str(), m.scaling.decimals), ("Nm", 1));
        // Stored column by column: X (rpm, 4 points) along the rows.
        assert_eq!((m.cols, m.rows), (3, 4));
        assert_eq!(m.col_axis.as_ref().unwrap().raw, vec![10.0, 50.0, 90.0]);
        let x = m.row_axis.as_ref().unwrap();
        assert_eq!(x.raw, vec![1000.0, 2000.0, 3000.0, 4000.0]);
        assert_eq!(x.scaling.unit, "rpm");
    }

    #[test]
    fn explicit_base_and_errors() {
        let r = import(A2L, &file(), Some(0x7FFF_FFF0)).unwrap();
        assert!(!r.base_detected);
        assert!(import("hello", &file(), None).is_err());
    }

    #[test]
    fn tokenizer_handles_strings_and_comments() {
        let t = tokenize(
            r#"/begin X "a b" // c
 0x10 /* d */ /end X"#,
        );
        assert_eq!(t, vec!["/begin", "X", "a b", "0x10", "/end", "X"]);
    }
}
