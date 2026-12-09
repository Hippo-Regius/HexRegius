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

/// Largest number of breakpoints of an axis. Real axes have a few dozen:
/// a larger count comes from a broken A2L or a wrong base address.
const MAX_AXIS_PTS: usize = 1024;
/// Largest number of values of a characteristic (the table must stay usable).
const MAX_ITEMS: usize = 65_536;

/// Deepest /begin nesting accepted. Real A2L files stay around 5 levels
/// (PROJECT > MODULE > CHARACTERISTIC > AXIS_DESCR, a few more in IF_DATA);
/// the block tree is walked (and dropped) recursively, so a broken or
/// crafted file must not nest without limit.
const MAX_DEPTH: usize = 64;

/// Number of points read from the A2L text or the dump, if it is plausible.
fn point_count(v: f64) -> Option<usize> {
    (v.fract() == 0.0 && (1.0..=MAX_AXIS_PTS as f64).contains(&v)).then_some(v as usize)
}

/// Text of an A2L string token: \" and "" stand for a quote.
fn unescape(s: &str) -> String {
    s.replace("\"\"", "\"").replace("\\\"", "\"")
}

// ---------------------------------------------------------------------------
// Tokens and blocks
// ---------------------------------------------------------------------------

/// A2L files are UTF-8 or, often, Latin-1 (German descriptions): a file
/// that is not valid UTF-8 is read as Latin-1, each byte one character
/// (byte FC gives "für", not "f\u{FFFD}r").
pub fn decode_text(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| e.into_bytes().iter().map(|&b| b as char).collect())
}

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
            // Inside a string, \" and "" stand for a quote (ASAP2): the
            // string only ends on a single quote.
            let start = i + 1;
            i += 1;
            while i < b.len() {
                match b[i] {
                    b'\\' => i += 2,
                    b'"' if b.get(i + 1) == Some(&b'"') => i += 2,
                    b'"' => break,
                    _ => i += 1,
                }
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

fn parse_blocks<'a>(tokens: &[&'a str]) -> Result<Block<'a>, String> {
    let mut stack: Vec<Block<'a>> = vec![Block::default()];
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "/begin" if i + 1 < tokens.len() => {
                if stack.len() > MAX_DEPTH {
                    return Err("Invalid A2L file: blocks nested too deeply".to_string());
                }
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
    Ok(stack.pop().unwrap_or_default())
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
    /// Index of the data type's alignment in ALIGN_KEYWORDS.
    fn align_class(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 0,
            Self::U16 | Self::I16 => 1,
            Self::U32 | Self::I32 => 2,
            Self::F32 => 3,
        }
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

/// Data names of the types that are not read (FncValues / axes of these
/// types are skipped, see `record_layout`).
const OTHER_DATA_TYPES: [&str; 4] = ["A_UINT64", "A_INT64", "FLOAT16_IEEE", "FLOAT64_IEEE"];

/// Alignment keywords (MOD_COMMON, RECORD_LAYOUT), one per DType::align_class.
const ALIGN_KEYWORDS: [&str; 4] = [
    "ALIGNMENT_BYTE",
    "ALIGNMENT_WORD",
    "ALIGNMENT_LONG",
    "ALIGNMENT_FLOAT32_IEEE",
];

/// ALIGNMENT_xxx values among a block's own tokens (None: not given).
fn read_alignments(args: &[&str]) -> [Option<usize>; 4] {
    ALIGN_KEYWORDS.map(|kw| {
        let k = args.iter().position(|t| *t == kw)?;
        args.get(k + 1)?.parse().ok()
    })
}

/// Data type of a RESERVED item (BYTE / WORD / LONG).
fn reserved_type(t: &str) -> Option<DType> {
    match t {
        "BYTE" => Some(DType::U8),
        "WORD" => Some(DType::U16),
        "LONG" => Some(DType::U32),
        _ => None,
    }
}

/// Positioned RECORD_LAYOUT items that are not read: rescale axes, and the
/// Z / 4th / 5th axes (CUBOID and bigger, never imported). Their size is
/// not known here.
fn is_unread_item(kw: &str) -> bool {
    const AXIS_ITEMS: [&str; 7] = [
        "NO_AXIS_PTS_",
        "AXIS_PTS_",
        "SRC_ADDR_",
        "RIP_ADDR_",
        "OFFSET_",
        "SHIFT_OP_",
        "DIST_OP_",
    ];
    kw.starts_with("AXIS_RESCALE_")
        || kw.starts_with("NO_RESCALE_")
        || AXIS_ITEMS
            .iter()
            .any(|p| matches!(kw.strip_prefix(p), Some("Z" | "4" | "5")))
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Scaling {
    pub factor: f64,
    pub add: f64,
    pub unit: String,
    pub decimals: u32,
    /// False when the A2L conversion is not supported here (tables, formulas,
    /// non-linear RAT_FUNC...): the values are then raw values, shown and
    /// edited as such, never with the A2L's physical unit.
    pub physical: bool,
    /// The unsupported conversion type (e.g. "TAB_VERB"), else empty.
    pub unsupported: String,
}

impl Scaling {
    fn raw() -> Self {
        Self {
            factor: 1.0,
            add: 0.0,
            unit: String::new(),
            decimals: 0,
            physical: true,
            unsupported: String::new(),
        }
    }

    /// Raw values: the conversion `kind` cannot be applied (nor inverted).
    fn unsupported(kind: &str) -> Self {
        Self {
            physical: false,
            unsupported: kind.to_string(),
            ..Self::raw()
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

/// COMPU_METHOD -> scaling (real = raw × factor + add). Only conversions
/// whose inverse is exact are applied (IDENTICAL, LINEAR, linear RAT_FUNC);
/// any other (tables, formulas, non-linear RAT_FUNC, broken coefficients)
/// gives raw values, flagged as such (`physical: false`, no unit).
fn compu_method(b: &Block) -> Scaling {
    let a = &b.args;
    let kind = a.get(2).copied().unwrap_or("");
    let linear = |factor: f64, add: f64| Scaling {
        factor,
        add,
        decimals: a.get(3).map(|f| decimals_of(f)).unwrap_or(0),
        unit: unescape(a.get(4).copied().unwrap_or("")),
        ..Scaling::raw()
    };
    let finite = |v: &[f64]| v.iter().all(|x| x.is_finite());
    match kind {
        "IDENTICAL" => linear(1.0, 0.0),
        "LINEAR" => {
            let coeffs = b.after("COEFFS_LINEAR").unwrap_or(&[]);
            let v: Vec<f64> = coeffs.iter().take(2).filter_map(|t| num(t)).collect();
            match v[..] {
                [f, o] if f != 0.0 && finite(&v) => linear(f, o),
                _ => Scaling::unsupported(kind),
            }
        }
        "RAT_FUNC" => {
            // raw = (a·p² + b·p + c) / (d·p² + e·p + f): linear when a = d = e = 0.
            let v: Vec<f64> = b
                .after("COEFFS")
                .unwrap_or(&[])
                .iter()
                .take(6)
                .filter_map(|t| num(t))
                .collect();
            match v[..] {
                [pa, pb, pc, pd, pe, pf]
                    if pa == 0.0
                        && pd == 0.0
                        && pe == 0.0
                        && pb != 0.0
                        && pf != 0.0
                        && finite(&v) =>
                {
                    linear(pf / pb, -pc / pb)
                }
                _ => Scaling::unsupported(kind),
            }
        }
        _ => Scaling::unsupported(if kind.is_empty() { "unknown" } else { kind }),
    }
}

#[derive(Debug, Clone)]
enum Item {
    NoAxisPts(char, DType),
    AxisPts(char, DType),
    FncValues(DType, bool), // column_dir
    Skip(DType),            // item not read (addresses, reserved bytes...)
    FixNoAxisPts(char, usize),
}

#[derive(Debug, Clone, Default)]
struct Layout {
    items: Vec<Item>, // positioned items, in memory order
    fixed: Vec<Item>, // FIX_NO_AXIS_PTS_X / Y (no position)
    /// ALIGNMENT_xxx of the layout itself: overrides MOD_COMMON.
    align: [Option<usize>; 4],
    /// STATIC_RECORD_LAYOUT / STATIC_ADDRESS_OFFSETS: memory is reserved for
    /// the maximum number of axis points.
    static_layout: bool,
    /// An item this import cannot place (rescale axes, unread data type,
    /// pointer addressing, values mixed with the axes...): every item after
    /// it would be misplaced, so the maps using this layout are skipped.
    unsupported: bool,
}

fn record_layout(b: &Block) -> Layout {
    let a = &b.args;
    let mut positioned: Vec<(u32, Item)> = Vec::new();
    let mut layout = Layout {
        align: read_alignments(a),
        ..Default::default()
    };
    let mut i = 1; // a[0] = name
    while i < a.len() {
        let kw = a[i];
        let pos = a.get(i + 1).and_then(|t| t.parse::<u32>().ok());
        let dtype = a.get(i + 2).and_then(|t| DType::parse(t));
        let axis = kw.chars().last().unwrap_or('X');
        // Positioned item (None: cannot be placed) and its number of tokens.
        let (item, len) = match kw {
            "FNC_VALUES" => {
                let mode = a.get(i + 3).copied();
                let column_dir = mode == Some("COLUMN_DIR");
                // ALTERNATE_xxx (values mixed with the axes) and pointer
                // addressing are not read.
                let ok = matches!(mode, Some("ROW_DIR" | "COLUMN_DIR"))
                    && a.get(i + 4) == Some(&"DIRECT");
                let item = dtype.filter(|_| ok).map(|d| Item::FncValues(d, column_dir));
                (item, 5)
            }
            "NO_AXIS_PTS_X" | "NO_AXIS_PTS_Y" => (dtype.map(|d| Item::NoAxisPts(axis, d)), 3),
            "AXIS_PTS_X" | "AXIS_PTS_Y" => {
                // Breakpoints stored backwards (INDEX_DECR) and pointer
                // addressing are not read.
                let ok = a.get(i + 3) == Some(&"INDEX_INCR") && a.get(i + 4) == Some(&"DIRECT");
                (dtype.filter(|_| ok).map(|d| Item::AxisPts(axis, d)), 5)
            }
            "RESERVED" => {
                let size = a.get(i + 2).and_then(|t| reserved_type(t));
                (size.map(Item::Skip), 3)
            }
            "SRC_ADDR_X" | "SRC_ADDR_Y" | "RIP_ADDR_X" | "RIP_ADDR_Y" | "RIP_ADDR_W"
            | "OFFSET_X" | "OFFSET_Y" | "SHIFT_OP_X" | "SHIFT_OP_Y" | "DIST_OP_X" | "DIST_OP_Y"
            | "IDENTIFICATION" => (dtype.map(Item::Skip), 3),
            "FIX_NO_AXIS_PTS_X" | "FIX_NO_AXIS_PTS_Y" => {
                match a.get(i + 1).and_then(|t| num(t)).and_then(point_count) {
                    Some(n) => layout.fixed.push(Item::FixNoAxisPts(axis, n)),
                    None => layout.unsupported = true,
                }
                i += 2;
                continue;
            }
            "STATIC_RECORD_LAYOUT" | "STATIC_ADDRESS_OFFSETS" => {
                layout.static_layout = true;
                i += 1;
                continue;
            }
            _ => {
                // Another item with a position and a data type: not read,
                // so its size is unknown.
                let typed = a
                    .get(i + 2)
                    .is_some_and(|t| DType::parse(t).is_some() || OTHER_DATA_TYPES.contains(t));
                if is_unread_item(kw) || (pos.is_some() && typed) {
                    layout.unsupported = true;
                }
                i += 1;
                continue;
            }
        };
        match (pos, item) {
            (Some(p), Some(it)) => positioned.push((p, it)),
            _ => layout.unsupported = true,
        }
        i += len;
    }
    positioned.sort_by_key(|(p, _)| *p);
    layout.items = positioned.into_iter().map(|(_, it)| it).collect();
    layout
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
    /// Base not given and several bases place the maps equally well (at
    /// different offsets): nothing is placed (`entries` empty), the user
    /// chooses one of these and imports again with it. Empty otherwise.
    pub base_candidates: Vec<u64>,
    /// EPK (software version string) of MOD_PAR checked against the dump;
    /// None when the A2L declares no EPK / ADDR_EPK.
    pub epk: Option<EpkCheck>,
}

/// The A2L names the software it describes (EPK at ADDR_EPK): the dump
/// holds the same text there when A2L and dump belong together.
#[derive(Debug, Clone, Serialize)]
pub struct EpkCheck {
    pub epk: String,
    pub address: u64,
    /// File offset of ADDR_EPK at the base used (None: outside the file).
    pub offset: Option<usize>,
    /// The dump holds the EPK at `offset`.
    pub matches: bool,
    /// What the dump holds at `offset` (non-printable bytes as '.').
    pub found: String,
    /// Offset where the dump holds the EPK, when not at `offset`.
    pub found_at: Option<usize>,
}

/// Longest EPK read (they are under 100 characters).
const MAX_EPK_LEN: usize = 256;

/// EPK and ADDR_EPK of MOD_PAR.
fn read_epk(root: &Block) -> Option<(String, u64)> {
    let mut pars = Vec::new();
    collect(root, "MOD_PAR", &mut pars);
    let mp = pars.first()?;
    let epk = *mp.after("EPK")?.first()?;
    let address = addr(mp.after("ADDR_EPK")?.first()?)?;
    (!epk.is_empty() && epk.len() <= MAX_EPK_LEN).then(|| (epk.to_string(), address))
}

/// Most occurrences of the EPK in the dump taken as bases: a flash can hold
/// it twice (a copy in another block); more is not an identifier any more.
const MAX_EPK_HITS: usize = 4;

/// Bases the EPK gives: ADDR_EPK minus each of its occurrences in the dump
/// (empty when absent or found too often).
fn epk_bases(buf: &[u8], epk: &[u8], address: u64) -> Vec<u64> {
    let hits: Vec<usize> = buf
        .windows(epk.len())
        .enumerate()
        .filter(|(_, w)| *w == epk)
        .map(|(at, _)| at)
        .take(MAX_EPK_HITS + 1)
        .collect();
    if hits.len() > MAX_EPK_HITS {
        return Vec::new();
    }
    hits.into_iter()
        .filter_map(|at| address.checked_sub(at as u64))
        .collect()
}

fn check_epk(epk: &str, address: u64, buf: &[u8], base: u64) -> EpkCheck {
    let want = epk.as_bytes();
    let offset = address
        .checked_sub(base)
        .and_then(|o| usize::try_from(o).ok())
        .filter(|&o| o < buf.len());
    let here = offset.map(|o| &buf[o..(o + want.len()).min(buf.len())]);
    let matches = here == Some(want);
    let found = here
        .unwrap_or_default()
        .iter()
        .map(|&b| {
            if (0x20..0x7F).contains(&b) {
                b as char
            } else {
                '.'
            }
        })
        .collect();
    let found_at = if matches {
        None
    } else {
        buf.windows(want.len()).position(|w| w == want)
    };
    EpkCheck {
        epk: epk.to_string(),
        address,
        offset,
        matches,
        found,
        found_at,
    }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

struct Ctx<'a, 'b> {
    buf: &'b [u8],
    base: u64,
    big_endian: bool,
    align: [usize; 4], // MOD_COMMON alignments, see ALIGN_KEYWORDS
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

    /// `cur` moved to the alignment of `d` (the layout's own, else MOD_COMMON's).
    fn aligned(&self, layout: &Layout, address: u64, cur: usize, d: DType) -> usize {
        let k = d.align_class();
        let a = layout.align[k].unwrap_or(self.align[k]);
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
        if layout.unsupported {
            return None;
        }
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
                    cur = self.aligned(layout, address, cur, *d);
                    // A count that does not fit the A2L (wrong base address,
                    // other software): the axis is not guessed.
                    n = point_count(d.read(self.buf, start + cur, big)?)
                        .filter(|v| max == 0 || *v <= max)?;
                    cur += d.size();
                }
                Item::AxisPts(_, d) => {
                    if n == 0 || n > MAX_AXIS_PTS {
                        return None;
                    }
                    cur = self.aligned(layout, address, cur, *d);
                    let raw: Option<Vec<f64>> = (0..n)
                        .map(|k| d.read(self.buf, start + cur + k * d.size(), big))
                        .collect();
                    return Some(A2lAxis {
                        name: a.get(3).copied().unwrap_or("").to_string(),
                        raw: raw?,
                        scaling: self.scaling(a.get(6).copied().unwrap_or("")),
                    });
                }
                Item::Skip(d) => cur = self.aligned(layout, address, cur, *d) + d.size(),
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
        if layout.unsupported {
            return None;
        }
        let scaling = self.scaling(a.get(6).copied().unwrap_or(""));
        let big = self.endian_of(b);
        let start = self.offset_of(address)?;

        // Axes described in the characteristic: X then Y. `maxes`: their
        // MaxAxisPoints; `counts`: their number of points when the A2L gives
        // it (shared or fixed axis), else MaxAxisPoints.
        let descr: Vec<&Block> = b
            .children
            .iter()
            .filter(|c| c.kind == "AXIS_DESCR")
            .collect();
        let mut maxes = [0usize; 2];
        let mut counts = [0usize; 2];
        let mut axes: [Option<A2lAxis>; 2] = [None, None];
        for (k, d) in descr.iter().take(2).enumerate() {
            let da = &d.args;
            maxes[k] = da
                .get(3)
                .and_then(|t| num(t))
                .and_then(point_count)
                .unwrap_or(0);
            counts[k] = maxes[k];
            let ax_scaling = self.scaling(da.get(2).copied().unwrap_or(""));
            let ax_name = da.get(1).copied().unwrap_or("").to_string();
            let axis_with = |raw: Vec<f64>| A2lAxis {
                name: ax_name.clone(),
                raw,
                scaling: ax_scaling.clone(),
            };
            axes[k] = Some(match da.first().copied() {
                // Shared axis: its number of points is the map's size along
                // this axis. Unreadable: the map would only be guessed.
                Some("COM_AXIS" | "RES_AXIS") => {
                    let r = d.after("AXIS_PTS_REF")?.first()?;
                    let mut ax = self.shared_axis(r)?;
                    counts[k] = ax.raw.len();
                    if ax.name.is_empty() || ax.name == "NO_INPUT_QUANTITY" {
                        ax.name = ax_name.clone();
                    }
                    ax
                }
                Some("FIX_AXIS") => {
                    if let Some(p) = d.after("FIX_AXIS_PAR") {
                        let v: Vec<f64> = p.iter().take(3).filter_map(|t| num(t)).collect();
                        let [first, shift, count] = v[..] else {
                            return None;
                        };
                        counts[k] = point_count(count)?;
                        let step = 2f64.powf(shift);
                        axis_with((0..counts[k]).map(|i| first + i as f64 * step).collect())
                    } else if let Some(p) = d.after("FIX_AXIS_PAR_DIST") {
                        let v: Vec<f64> = p.iter().take(3).filter_map(|t| num(t)).collect();
                        let [first, dist, count] = v[..] else {
                            return None;
                        };
                        counts[k] = point_count(count)?;
                        axis_with((0..counts[k]).map(|i| first + i as f64 * dist).collect())
                    } else {
                        // FIX_AXIS_PAR_LIST (not read): MaxAxisPoints points.
                        axis_with(Vec::new())
                    }
                }
                // Breakpoints in the characteristic's own record: read below
                // with the layout.
                Some("STD_AXIS") => axis_with(Vec::new()),
                // CURVE_AXIS (breakpoints in another curve) or unknown: the
                // number of points is not known here.
                _ => return None,
            });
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
                        m.iter()
                            .take(3)
                            .filter_map(|t| t.parse::<usize>().ok())
                            .filter(|v| *v > 0)
                            .try_fold(1usize, |acc, v| acc.checked_mul(v))
                    })
                    .filter(|n| (1..=MAX_ITEMS).contains(n))?;
                (n, 1)
            }
            _ => return None,
        };

        let mut cur = 0usize;
        let mut values: Option<(usize, DType, bool)> = None;
        for it in &layout.items {
            match it {
                Item::NoAxisPts(ax, d) => {
                    cur = self.aligned(layout, address, cur, *d);
                    let (n, max) = if *ax == 'X' {
                        (&mut nx, maxes[0])
                    } else {
                        (&mut ny, maxes[1])
                    };
                    // A count that does not fit the A2L (wrong base address,
                    // other software): the map is not guessed.
                    *n = point_count(d.read(self.buf, start + cur, big)?)
                        .filter(|v| max == 0 || *v <= max)?;
                    cur += d.size();
                }
                Item::AxisPts(ax, d) => {
                    cur = self.aligned(layout, address, cur, *d);
                    let (k, n) = if *ax == 'X' { (0, nx) } else { (1, ny) };
                    if n > MAX_AXIS_PTS {
                        return None;
                    }
                    let raw: Option<Vec<f64>> = (0..n)
                        .map(|i| d.read(self.buf, start + cur + i * d.size(), big))
                        .collect();
                    if let Some(axis) = axes[k].as_mut() {
                        axis.raw = raw?;
                    }
                    cur += n * d.size();
                }
                Item::FncValues(d, column_dir) => {
                    cur = self.aligned(layout, address, cur, *d);
                    values = Some((cur, *d, *column_dir));
                    let items = nx.checked_mul(ny).filter(|n| *n <= MAX_ITEMS)?;
                    cur += items * d.size();
                }
                Item::Skip(d) => cur = self.aligned(layout, address, cur, *d) + d.size(),
                Item::FixNoAxisPts(..) => {}
            }
        }
        let (vcur, dtype, column_dir) = values?;
        if nx == 0 || ny == 0 || start + cur > self.buf.len() {
            return None;
        }
        // Static layout: memory is reserved for the maximum number of points;
        // with fewer points, the items are not where they are computed here.
        let axes_used = match kind {
            "CURVE" => 1,
            "MAP" => 2,
            _ => 0,
        };
        if layout.static_layout && (0..axes_used).any(|k| [nx, ny][k] != maxes[k]) {
            return None;
        }
        // A masked value is a few bits of a byte / word (codeword flags):
        // shown and edited as the whole value, the other bits would change
        // too. Skipped, unless the mask covers the whole value.
        if let Some(m) = b.after("BIT_MASK") {
            let full = u64::MAX >> (64 - 8 * dtype.size());
            if m.first()
                .and_then(|t| addr(t))
                .is_none_or(|v| v & full != full)
            {
                return None;
            }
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
            description: unescape(a.get(1).copied().unwrap_or("")),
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

/// Largest number of tied base addresses compared by placing the maps.
const MAX_BASE_CANDIDATES: usize = 128;

/// Most bases of the 64 KB grid added by `best_bases` between the lowest
/// and the highest address.
const MAX_GRID_BASES: u64 = 96;

const GRID: u64 = 0x1_0000;

/// Bases (address of file offset 0) that put the most addresses in the file,
/// lowest first. Several when the addresses fit the file in more than one way.
fn best_bases(addresses: &[u64], len: usize) -> Vec<u64> {
    let mut candidates = vec![0u64];
    for a in addresses.iter().take(4000) {
        for mask in [0xFFFF_0000u64, 0xFFF0_0000, 0xFF00_0000, 0xF000_0000] {
            candidates.push(a & mask);
        }
    }
    // A file much larger than the span of the addresses (only the
    // calibration is described: EDC16 A2L at 0x1C0000, flash read from
    // 0x10000) keeps them all inside for every base of the grid between
    // the two: the masks above do not give those, they are all tried
    // (1st / 99th percentiles: an outlier address would leave none).
    let mut sorted = addresses.to_vec();
    sorted.sort_unstable();
    if let (Some(&lo), Some(&hi)) = (
        sorted.get(sorted.len() / 100),
        sorted
            .len()
            .checked_sub(1 + sorted.len() / 100)
            .map(|k| &sorted[k]),
    ) {
        let first = (hi + 1).saturating_sub(len as u64).div_ceil(GRID) * GRID;
        let last = lo - lo % GRID;
        if first <= last && (last - first) / GRID < MAX_GRID_BASES {
            candidates.extend((first..=last).step_by(GRID as usize));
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
    let scored: Vec<(usize, u64)> = candidates.into_iter().map(|b| (inside(b), b)).collect();
    let best = scored.iter().map(|s| s.0).max().unwrap_or(0);
    scored
        .into_iter()
        .filter(|s| s.0 == best)
        .map(|s| s.1)
        .collect()
}

/// Bases off the 64 KB grid of `best_bases`, for a file that does not start
/// at a round address (a DAMOS .hex / .s19 without the start of the flash, a
/// partial read): 0x80004000, 0x1C2000. The lowest addresses rounded down
/// and the highest ones minus the file length rounded up, on 4-32 KB; the
/// 1st / 99th percentiles too, the extreme address can be an outlier.
fn fine_bases(addresses: &[u64], len: usize) -> Vec<u64> {
    let mut sorted = addresses.to_vec();
    sorted.sort_unstable();
    let n = sorted.len();
    if n == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for step in [0x1000u64, 0x2000, 0x4000, 0x8000] {
        for a in [sorted[0], sorted[n / 100]] {
            out.push(a & !(step - 1));
        }
        for a in [sorted[n - 1], sorted[n - 1 - n / 100]] {
            let first = (a + 1).saturating_sub(len as u64);
            out.push(first.div_ceil(step) * step);
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

/// Reads the A2L text and places its maps in `buf`.
pub fn import(text: &str, buf: &[u8], base: Option<u64>) -> Result<A2lImport, String> {
    let tokens = tokenize(text);
    let root = parse_blocks(&tokens)?;

    // Each MODULE describes one ECU, with its own layouts, conversions and
    // byte order: mixing two would read maps with the other ECU's formats.
    let mut modules = Vec::new();
    collect(&root, "MODULE", &mut modules);
    if modules.len() > 1 {
        return Err(format!(
            "This A2L describes {} ECUs (MODULE blocks). HexRegius imports A2L files \
             with a single module: use the A2L of this ECU only.",
            modules.len()
        ));
    }

    let mut chars = Vec::new();
    collect(&root, "CHARACTERISTIC", &mut chars);
    if chars.is_empty() {
        return Err("No CHARACTERISTIC found: this is not an A2L (ASAP2) file".to_string());
    }

    let mut big_endian = false;
    // ASAP2 defaults: BYTE 1, WORD 2, LONG 4, FLOAT32_IEEE 4.
    let mut align = [1, 2, 4, 4];
    let mut commons = Vec::new();
    collect(&root, "MOD_COMMON", &mut commons);
    if let Some(mc) = commons.first() {
        if let Some(t) = mc.after("BYTE_ORDER").and_then(|t| t.first()) {
            big_endian = matches!(*t, "MSB_FIRST" | "BIG_ENDIAN");
        }
        for (k, v) in read_alignments(&mc.args).into_iter().enumerate() {
            if let Some(v) = v {
                align[k] = v;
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

    let epk = read_epk(&root);
    // Bases the EPK gives: one of its occurrences in the dump is at ADDR_EPK.
    let epk_bases = epk
        .as_ref()
        .map(|(text, address)| epk_bases(buf, text.as_bytes(), *address))
        .unwrap_or_default();

    let addresses: Vec<u64> = chars
        .iter()
        .filter_map(|c| c.args.get(3).and_then(|t| addr(t)))
        .collect();
    let base_detected = base.is_none();
    let mut ctx = Ctx {
        buf,
        base: base.unwrap_or(0),
        big_endian,
        align,
        layouts,
        methods,
        axis_pts,
    };
    let place = |ctx: &Ctx| -> Vec<A2lEntry> {
        chars.iter().filter_map(|c| ctx.characteristic(c)).collect()
    };

    let mut base_candidates = Vec::new();
    let mut entries = if base.is_some() {
        place(&ctx)
    } else {
        // Bases tied on addresses inside the file: the one that places the
        // most maps (point counts read from the dump must be plausible).
        let mut best: Vec<(u64, Vec<A2lEntry>)> = Vec::new();
        for b in best_bases(&addresses, buf.len())
            .into_iter()
            .take(MAX_BASE_CANDIDATES)
        {
            ctx.base = b;
            let placed = place(&ctx);
            match best.first().map(|x| x.1.len()) {
                Some(n) if placed.len() < n => {}
                Some(n) if placed.len() == n => best.push((b, placed)),
                _ => best = vec![(b, placed)],
            }
        }
        // A base off the 64 KB grid only when it places clearly more than
        // every round one (1 %, at least 10): a few values more is chance
        // (scalars read anywhere look plausible), the round base is likely.
        let tried: Vec<u64> = best.iter().map(|x| x.0).collect();
        let round_best = best.first().map_or(0, |x| x.1.len());
        let mut fine_best: Option<(u64, Vec<A2lEntry>)> = None;
        for b in fine_bases(&addresses, buf.len()) {
            if tried.contains(&b) {
                continue;
            }
            ctx.base = b;
            let placed = place(&ctx);
            let to_beat = fine_best
                .as_ref()
                .map_or(round_best + (round_best / 100).max(10), |x| x.1.len());
            if placed.len() > to_beat {
                fine_best = Some((b, placed));
            }
        }
        if let Some(f) = fine_best {
            best = vec![f];
        }
        // The EPK found in the dump settles a tie, or wins when it places
        // as many maps as the best base: it is the address the software
        // itself was built for. Two copies of the EPK both giving a tied
        // base: the user chooses between those two only.
        if !epk_bases.is_empty() {
            let n = best.first().map_or(0, |x| x.1.len());
            if best.iter().any(|x| epk_bases.contains(&x.0)) {
                best.retain(|x| epk_bases.contains(&x.0));
            } else if n > 0 {
                let mut win: Option<(u64, Vec<A2lEntry>)> = None;
                for &eb in &epk_bases {
                    ctx.base = eb;
                    let placed = place(&ctx);
                    if placed.len() >= n && win.as_ref().is_none_or(|w| placed.len() > w.1.len()) {
                        win = Some((eb, placed));
                    }
                }
                if let Some(w) = win {
                    best = vec![w];
                }
            }
        }
        if best.len() > 1 && !best[0].1.is_empty() {
            // Still tied: each base puts the maps at other offsets, all inside
            // the file. Guessing could edit the wrong bytes: the user chooses.
            base_candidates = best.iter().map(|x| x.0).collect();
            ctx.base = best[0].0;
            Vec::new()
        } else {
            // One best base (or none places anything: the lowest).
            let (b, placed) = best.into_iter().next().unwrap_or((0, Vec::new()));
            ctx.base = b;
            placed
        }
    };
    entries.sort_by_key(|e| e.name.to_lowercase());
    Ok(A2lImport {
        skipped: if base_candidates.is_empty() {
            chars.len() - entries.len()
        } else {
            0
        },
        characteristics: chars.len(),
        entries,
        base: ctx.base,
        base_detected,
        epk: epk.map(|(text, address)| check_epk(&text, address, buf, ctx.base)),
        base_candidates,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Manual check on real A2L files: `HEXREGIUS_A2L_PAIRS` lists one pair
    /// per line, "flash <tab> a2l <tab> expected base (0x...)"; prints the
    /// base found and the maps placed.
    /// `HEXREGIUS_A2L_PAIRS=pairs.tsv cargo test real_a2l_pairs -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_a2l_pairs() {
        let list = std::env::var("HEXREGIUS_A2L_PAIRS").expect("set HEXREGIUS_A2L_PAIRS");
        for line in std::fs::read_to_string(list).unwrap().lines() {
            let f: Vec<&str> = line.split('\t').collect();
            if f.len() < 3 {
                continue;
            }
            let (Ok(buf), Ok(raw)) = (std::fs::read(f[0]), std::fs::read(f[1])) else {
                continue;
            };
            let expected = u64::from_str_radix(f[2].trim_start_matches("0x"), 16).unwrap();
            let t = std::time::Instant::now();
            let r = import(&decode_text(raw), &buf, None);
            let maps = |r: &A2lImport| r.entries.iter().filter(|e| e.cols * e.rows > 1).count();
            match r {
                Ok(r) => eprintln!(
                    "{}\t0x{:x}\t0x{:x}\t{}\t{}\t{}\t{}\t{:?}\t{}\t{}",
                    if r.base == expected { "OK" } else { "DIFF" },
                    r.base,
                    expected,
                    r.entries.len(),
                    r.characteristics,
                    maps(&r),
                    r.base_candidates.len(),
                    t.elapsed(),
                    f[1],
                    match &r.epk {
                        None => "epk -".to_string(),
                        Some(e) if e.matches => "epk match".to_string(),
                        Some(e) => format!(
                            "epk NO at {:?} [{}] found_at {:?}",
                            e.offset, e.found, e.found_at
                        ),
                    }
                ),
                Err(e) => eprintln!("ERR\t{e}\t{}", f[1]),
            }
        }
    }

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
    fn absurd_sizes_are_skipped_not_allocated() {
        // Broken A2L: huge fixed axis, huge VAL_BLK, MAP whose counts come from
        // a dump region of 0xFFFF values. None may crash or freeze: skipped.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL_W FNC_VALUES 1 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_MAP
   NO_AXIS_PTS_X 1 UWORD
   NO_AXIS_PTS_Y 2 UWORD
   FNC_VALUES 3 UWORD ROW_DIR DIRECT
 /end RECORD_LAYOUT
 /begin CHARACTERISTIC BIG_AXIS "" CURVE 0x0 RL_W 0 NO 0 1
   /begin AXIS_DESCR FIX_AXIS NQ NO 4000000000000 0 1 FIX_AXIS_PAR 0 1 4000000000000 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC BIG_BLK "" VAL_BLK 0x0 RL_W 0 NO 0 1 MATRIX_DIM 4294967295 4294967295 4294967295 /end CHARACTERISTIC
 /begin CHARACTERISTIC FF_MAP "" MAP 0x0 RL_MAP 0 NO 0 1
   /begin AXIS_DESCR STD_AXIS NQ NO 0 0 1 /end AXIS_DESCR
   /begin AXIS_DESCR STD_AXIS NQ NO 0 0 1 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC OK "" VALUE 0x0 RL_W 0 NO 0 1 /end CHARACTERISTIC
/end MODULE
"#;
        let r = import(a2l, &vec![0xFFu8; 0x400], Some(0)).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["OK"]);
        assert_eq!(r.skipped, 3);
    }

    #[test]
    fn bit_masked_values_are_skipped() {
        // Codeword flag (one bit of a byte): editing it as a byte would also
        // change the other bits. A full mask changes nothing: kept.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL_B FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC CW_FLAG "" VALUE 0x10 RL_B 0 NO 0 1 BIT_MASK 0x04 /end CHARACTERISTIC
 /begin CHARACTERISTIC CW_FULL "" VALUE 0x11 RL_B 0 NO 0 255 BIT_MASK 0xFF /end CHARACTERISTIC
/end MODULE
"#;
        let r = import(a2l, &[0u8; 0x40], Some(0)).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["CW_FULL"]);
        assert_eq!(r.skipped, 1);
    }

    #[test]
    fn doubled_quotes_stay_inside_strings() {
        // "" is a quote inside a string: the arguments after it keep their place.
        let a2l = r#"
/begin MODULE M ""
 /begin COMPU_METHOD CM "Torque ""limited"" value" LINEAR "%6.1" "Nm" COEFFS_LINEAR 0.1 0 /end COMPU_METHOD
 /begin RECORD_LAYOUT RL FNC_VALUES 1 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC ECO "the ""eco"" switch" VALUE 0x10 RL 0 CM 0 100 /end CHARACTERISTIC
/end MODULE
"#;
        let r = import(a2l, &[0u8; 0x40], Some(0)).unwrap();
        assert_eq!(r.entries.len(), 1);
        let e = &r.entries[0];
        assert_eq!(e.description, r#"the "eco" switch"#);
        assert_eq!(e.scaling.unit, "Nm");
        assert!((e.scaling.factor - 0.1).abs() < 1e-12);
    }

    #[test]
    fn layouts_with_unread_items_are_skipped() {
        // Each layout holds an item whose size or meaning is not read here
        // (rescale axis, breakpoints stored backwards, 64-bit float axis,
        // unknown item): the values after it would be misplaced.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL_RESCALE NO_RESCALE_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_DECR NO_AXIS_PTS_X 1 UBYTE AXIS_PTS_X 2 UBYTE INDEX_DECR DIRECT FNC_VALUES 3 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_F64 NO_AXIS_PTS_X 1 UBYTE AXIS_PTS_X 2 FLOAT64_IEEE INDEX_INCR DIRECT FNC_VALUES 3 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_NEW NEW_ITEM_X 1 UWORD FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC A "" CURVE 0x40 RL_RESCALE 0 NO 0 255
   /begin AXIS_DESCR FIX_AXIS NQ NO 4 0 100 FIX_AXIS_PAR 0 0 4 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC B "" CURVE 0x40 RL_DECR 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC C "" CURVE 0x40 RL_F64 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC D "" CURVE 0x40 RL_NEW 0 NO 0 255
   /begin AXIS_DESCR FIX_AXIS NQ NO 4 0 100 FIX_AXIS_PAR 0 0 4 /end AXIS_DESCR
 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0u8; 0x100];
        buf[0x40] = 4; // NO_AXIS_PTS_X of B and C
        let r = import(a2l, &buf, Some(0)).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.is_empty(), "{names:?}");
        assert_eq!(r.skipped, 4);
    }

    #[test]
    fn axis_sizes_are_never_guessed() {
        // Missing shared axis, curve axis, and a point count read from the
        // dump above MaxAxisPoints: skipped, not placed with MaxAxisPoints.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL_V FNC_VALUES 1 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_C NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC COM "" MAP 0x40 RL_V 0 NO 0 65535
   /begin AXIS_DESCR COM_AXIS NQ NO 16 0 8000 AXIS_PTS_REF MISSING_AXIS /end AXIS_DESCR
   /begin AXIS_DESCR FIX_AXIS NQ NO 4 0 100 FIX_AXIS_PAR 0 0 4 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC CRV_AX "" CURVE 0x40 RL_V 0 NO 0 65535
   /begin AXIS_DESCR CURVE_AXIS NQ NO 8 0 100 CURVE_AXIS_REF OTHER /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC TOO_MANY "" CURVE 0x80 RL_C 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC FITS "" CURVE 0x90 RL_C 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0u8; 0x100];
        buf[0x80] = 9; // 9 points, MaxAxisPoints 4
        buf[0x90] = 3;
        let r = import(a2l, &buf, Some(0)).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["FITS"]);
        assert_eq!((r.entries[0].cols, r.entries[0].rows), (3, 1));
    }

    #[test]
    fn record_layout_alignment_overrides_mod_common() {
        // WORD values aligned on 2 bytes by MOD_COMMON, packed by the layout.
        let a2l = r#"
/begin MODULE M ""
 /begin MOD_COMMON "" ALIGNMENT_WORD 2 /end MOD_COMMON
 /begin RECORD_LAYOUT RL_ALIGNED NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RL_PACKED NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UWORD ROW_DIR DIRECT ALIGNMENT_WORD 1 /end RECORD_LAYOUT
 /begin CHARACTERISTIC ALIGNED "" CURVE 0x40 RL_ALIGNED 0 NO 0 65535
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC PACKED "" CURVE 0x50 RL_PACKED 0 NO 0 65535
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0u8; 0x100];
        buf[0x40] = 4;
        buf[0x50] = 4;
        let r = import(a2l, &buf, Some(0)).unwrap();
        let off = |n: &str| r.entries.iter().find(|e| e.name == n).unwrap().offset;
        assert_eq!((off("ALIGNED"), off("PACKED")), (0x42, 0x51));
    }

    #[test]
    fn static_layouts_with_fewer_points_are_skipped() {
        // Memory reserved for MaxAxisPoints (4): with 3 points, the values
        // do not follow the 3 breakpoints.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL_S NO_AXIS_PTS_X 1 UBYTE AXIS_PTS_X 2 UBYTE INDEX_INCR DIRECT FNC_VALUES 3 UBYTE ROW_DIR DIRECT STATIC_RECORD_LAYOUT /end RECORD_LAYOUT
 /begin CHARACTERISTIC FULL "" CURVE 0x40 RL_S 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC SHORT "" CURVE 0x60 RL_S 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 4 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0u8; 0x100];
        buf[0x40] = 4;
        buf[0x60] = 3;
        let r = import(a2l, &buf, Some(0)).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["FULL"]);
    }

    #[test]
    fn unsupported_conversions_are_flagged_raw() {
        // A table (raw 10 -> 50), a non-linear RAT_FUNC and a LINEAR without a
        // factor cannot be applied: raw values, no physical unit.
        let a2l = r#"
/begin MODULE M ""
 /begin COMPU_METHOD CM_TAB "" TAB_INTP "%5.1" "km/h" COMPU_TAB_REF T /end COMPU_METHOD
 /begin COMPU_METHOD CM_RAT2 "" RAT_FUNC "%5.1" "bar" COEFFS 1 0 0 0 0 1 /end COMPU_METHOD
 /begin COMPU_METHOD CM_LIN0 "" LINEAR "%5.1" "Nm" COEFFS_LINEAR 0 3 /end COMPU_METHOD
 /begin COMPU_METHOD CM_LIN "" LINEAR "%5.2" "Nm" COEFFS_LINEAR 0.5 -10 /end COMPU_METHOD
 /begin RECORD_LAYOUT RL FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC TAB "" VALUE 0x10 RL 0 CM_TAB 0 255 /end CHARACTERISTIC
 /begin CHARACTERISTIC RAT2 "" VALUE 0x11 RL 0 CM_RAT2 0 255 /end CHARACTERISTIC
 /begin CHARACTERISTIC LIN0 "" VALUE 0x12 RL 0 CM_LIN0 0 255 /end CHARACTERISTIC
 /begin CHARACTERISTIC LIN "" VALUE 0x13 RL 0 CM_LIN 0 255 /end CHARACTERISTIC
 /begin CHARACTERISTIC NONE "" VALUE 0x14 RL 0 NO_COMPU_METHOD 0 255 /end CHARACTERISTIC
/end MODULE
"#;
        let r = import(a2l, &[0u8; 0x40], Some(0)).unwrap();
        let s = |n: &str| &r.entries.iter().find(|e| e.name == n).unwrap().scaling;
        for (name, kind) in [
            ("TAB", "TAB_INTP"),
            ("RAT2", "RAT_FUNC"),
            ("LIN0", "LINEAR"),
        ] {
            let sc = s(name);
            assert!(!sc.physical, "{name}");
            assert_eq!(sc.unsupported, kind);
            assert_eq!((sc.factor, sc.add, sc.unit.as_str()), (1.0, 0.0, ""));
        }
        let lin = s("LIN");
        assert!(lin.physical && lin.unsupported.is_empty());
        assert_eq!((lin.factor, lin.add, lin.unit.as_str()), (0.5, -10.0, "Nm"));
        assert!(
            s("NONE").physical,
            "no conversion: raw values are the real ones"
        );
    }

    #[test]
    fn multi_module_files_are_refused() {
        let a2l = r#"
/begin PROJECT P ""
 /begin MODULE ECU1 ""
  /begin RECORD_LAYOUT RL FNC_VALUES 1 UWORD ROW_DIR DIRECT /end RECORD_LAYOUT
  /begin CHARACTERISTIC A "" VALUE 0x10 RL 0 NO 0 1 /end CHARACTERISTIC
 /end MODULE
 /begin MODULE ECU2 ""
  /begin RECORD_LAYOUT RL FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
  /begin CHARACTERISTIC B "" VALUE 0x20 RL 0 NO 0 1 /end CHARACTERISTIC
 /end MODULE
/end PROJECT
"#;
        let err = import(a2l, &[0u8; 0x40], Some(0)).unwrap_err();
        assert!(err.contains("2 ECUs"), "{err}");
    }

    #[test]
    fn ambiguous_base_is_not_guessed() {
        // 0x20000-byte dump, one value at 0x80010040: bases 0x80000000 and
        // 0x80010000 both put it inside the file, at offsets 0x10040 / 0x40.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC V "" VALUE 0x80010040 RL 0 NO 0 255 /end CHARACTERISTIC
/end MODULE
"#;
        let buf = vec![0u8; 0x20000];
        let r = import(a2l, &buf, None).unwrap();
        assert_eq!(r.base_candidates, vec![0x8000_0000, 0x8001_0000]);
        assert!(
            r.entries.is_empty(),
            "nothing placed before the user chooses"
        );
        // The chosen base places it.
        let r = import(a2l, &buf, Some(0x8001_0000)).unwrap();
        assert!(r.base_candidates.is_empty());
        assert_eq!(r.entries[0].offset, 0x40);
    }

    #[test]
    fn tied_bases_are_settled_by_the_maps_they_place() {
        // A curve whose point count is read from the dump: only the right
        // base finds a plausible count (3 points; 0xFF elsewhere).
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC C "" CURVE 0x80010040 RL 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 8 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0xFFu8; 0x20000];
        buf[0x40] = 3;
        let r = import(a2l, &buf, None).unwrap();
        assert!(r.base_candidates.is_empty());
        assert_eq!(r.base, 0x8001_0000);
        assert_eq!(r.entries[0].offset, 0x41);
    }

    #[test]
    fn base_off_the_64k_grid_when_it_places_clearly_more() {
        // A DAMOS flash that starts at 0x1C2000 (MED9.1.2): 20 curves whose
        // point count is plausible (3) only there; the round base 0x1C0000
        // reads 0xFF counts 8 KB lower.
        let mut a2l = String::from(
            "/begin MODULE M \"\"\n /begin RECORD_LAYOUT RL NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT\n",
        );
        let mut buf = vec![0xFFu8; 0x4000];
        for k in 0..20u64 {
            let address = 0x1C_2100 + k * 0x10;
            a2l.push_str(&format!(
                " /begin CHARACTERISTIC C{k} \"\" CURVE 0x{address:X} RL 0 NO 0 255\n   /begin AXIS_DESCR STD_AXIS NQ NO 8 0 100 /end AXIS_DESCR\n /end CHARACTERISTIC\n"
            ));
            buf[(address - 0x1C_2000) as usize] = 3;
        }
        a2l.push_str("/end MODULE\n");
        let r = import(&a2l, &buf, None).unwrap();
        assert_eq!(r.base, 0x1C_2000);
        assert_eq!(r.entries.len(), 20);
        assert!(r.base_candidates.is_empty());
    }

    #[test]
    fn grid_base_below_the_addresses_in_a_larger_file() {
        // EDC16: calibration at 0x1C2100.., flash read from 0x10000 into a
        // 2 MB file. Every base from 0 to 0x1C0000 keeps the addresses
        // inside; only 0x10000 reads plausible point counts.
        let mut a2l = String::from(
            "/begin MODULE M \"\"\n /begin RECORD_LAYOUT RL NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT\n",
        );
        let mut buf = vec![0xFFu8; 0x20_0000];
        for k in 0..20u64 {
            let address = 0x1C_2100 + k * 0x10;
            a2l.push_str(&format!(
                " /begin CHARACTERISTIC C{k} \"\" CURVE 0x{address:X} RL 0 NO 0 255\n   /begin AXIS_DESCR STD_AXIS NQ NO 8 0 100 /end AXIS_DESCR\n /end CHARACTERISTIC\n"
            ));
            buf[(address - 0x1_0000) as usize] = 3;
        }
        a2l.push_str("/end MODULE\n");
        let r = import(&a2l, &buf, None).unwrap();
        assert_eq!(r.base, 0x1_0000);
        assert_eq!(r.entries.len(), 20);
        assert!(r.base_candidates.is_empty());
    }

    #[test]
    fn latin1_and_utf8_descriptions() {
        assert_eq!(decode_text(b"f\xfcr".to_vec()), "für");
        assert_eq!(decode_text("für".as_bytes().to_vec()), "für");
    }

    #[test]
    fn epk_checked_against_the_dump_and_settles_the_base() {
        let a2l = r#"
/begin MODULE M ""
 /begin MOD_PAR "" ADDR_EPK 0x80020000 EPK "40/1/MED17/1/TEST//X/Y/010101/" /end MOD_PAR
 /begin RECORD_LAYOUT RV FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC V "" VALUE 0x80010100 RV 0 NO 0 255 /end CHARACTERISTIC
/end MODULE
"#;
        let epk = b"40/1/MED17/1/TEST//X/Y/010101/";
        let mut buf = vec![0xFFu8; 0x40000];
        // Without the EPK in the dump, a value alone fits several bases.
        let r = import(a2l, &buf, None).unwrap();
        assert!(r.base_candidates.len() > 1);
        // The EPK found at 0x20000 gives base 0x80000000.
        buf[0x20000..0x20000 + epk.len()].copy_from_slice(epk);
        let r = import(a2l, &buf, None).unwrap();
        assert!(r.base_candidates.is_empty());
        assert_eq!(r.base, 0x8000_0000);
        let e = r.epk.unwrap();
        assert!(e.matches);
        assert_eq!(e.offset, Some(0x20000));
        // A copy of the EPK elsewhere in the flash (Jaguar J_B8N42): its
        // occurrence at ADDR_EPK still settles the base.
        let mut twice = buf.clone();
        twice[0x3F000..0x3F000 + epk.len()].copy_from_slice(epk);
        let r = import(a2l, &twice, None).unwrap();
        assert!(r.base_candidates.is_empty());
        assert_eq!(r.base, 0x8000_0000);
        assert!(r.epk.unwrap().matches);
        // Two copies that both give a tied base: no guess, those two only.
        twice[0x30000..0x30000 + epk.len()].copy_from_slice(epk);
        let r = import(a2l, &twice, None).unwrap();
        assert_eq!(r.base_candidates, vec![0x7FFF_0000, 0x8000_0000]);
        // Base given: the EPK is elsewhere, its offset is reported.
        let e = import(a2l, &buf, Some(0x8001_0000)).unwrap().epk.unwrap();
        assert!(!e.matches);
        assert_eq!((e.offset, e.found_at), (Some(0x10000), Some(0x20000)));
        // Another software version: other text at ADDR_EPK.
        buf[0x20000 + 11] = b'2';
        let r = import(a2l, &buf, Some(0x8000_0000)).unwrap();
        let e = r.epk.unwrap();
        assert!(!e.matches && e.found_at.is_none());
        assert!(e.found.starts_with("40/1/MED17/2/TEST"), "{}", e.found);
    }

    #[test]
    fn saved_base_places_the_maps_again_at_the_same_offsets() {
        // Projects keep the base in use, detected or not: importing again
        // with it gives the same offsets and sizes. A new detection would
        // not: it depends on the dump (point counts), which the project's
        // edits change.
        let a2l = r#"
/begin MODULE M ""
 /begin RECORD_LAYOUT RL NO_AXIS_PTS_X 1 UBYTE FNC_VALUES 2 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin RECORD_LAYOUT RV FNC_VALUES 1 UBYTE ROW_DIR DIRECT /end RECORD_LAYOUT
 /begin CHARACTERISTIC C "" CURVE 0x80010040 RL 0 NO 0 255
   /begin AXIS_DESCR STD_AXIS NQ NO 8 0 100 /end AXIS_DESCR
 /end CHARACTERISTIC
 /begin CHARACTERISTIC V "" VALUE 0x80010100 RV 0 NO 0 255 /end CHARACTERISTIC
/end MODULE
"#;
        let mut buf = vec![0xFFu8; 0x20000];
        buf[0x40] = 3;
        let first = import(a2l, &buf, None).unwrap();
        assert!(first.base_detected);
        let key = |r: &A2lImport| {
            r.entries
                .iter()
                .map(|e| (e.name.clone(), e.offset, e.cols, e.rows))
                .collect::<Vec<_>>()
        };
        let again = import(a2l, &buf, Some(first.base)).unwrap();
        assert_eq!(key(&again), key(&first));
        assert_eq!(again.base, first.base);

        // Count byte edited to an implausible value: detection finds no
        // curve at this base any more and picks another; the saved base
        // still places the value at the same offset.
        buf[0x40] = 0xFF;
        let detected = import(a2l, &buf, None).unwrap();
        let kept = import(a2l, &buf, Some(first.base)).unwrap();
        assert_eq!(kept.base, first.base);
        let v = |r: &A2lImport| r.entries.iter().find(|e| e.name == "V").map(|e| e.offset);
        assert_eq!(v(&kept), v(&first));
        assert_ne!(
            key(&detected),
            key(&first),
            "a new detection moves the maps"
        );
    }

    #[test]
    fn deeply_nested_blocks_are_refused() {
        // The block tree is walked and dropped recursively: a crafted file
        // must give an error, not a stack overflow (the whole app would close).
        let text = "/begin X ".repeat(100_000);
        assert!(import(&text, &[0u8; 16], None).is_err());
    }

    #[test]
    fn tokenizer_handles_strings_and_comments() {
        let t = tokenize(
            r#"/begin X "a b" // c
 0x10 /* d */ /end X"#,
        );
        assert_eq!(t, vec!["/begin", "X", "a b", "0x10", "/end", "X"]);
        // "" and \" inside a string, empty string.
        let t = tokenize(r#"X "a ""b"" \"c\"" "" Y"#);
        assert_eq!(t, vec!["X", r#"a ""b"" \"c\""#, "", "Y"]);
    }
}
