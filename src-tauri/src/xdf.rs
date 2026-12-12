//! TunerPro XDF import: the calibration items (tables, constants, flags) an
//! XDF definition file describes, placed in the loaded BIN. Read only: the
//! import never changes the BIN, and the UI shows XDF maps without editing.
//!
//! XDF files are XML (TunerPro "XDF format" 1.50 to 1.80, root XDFFORMAT,
//! usually no XML declaration, Windows-1252 text). Read here:
//! - XDFHEADER: title, description, base offset (`<BASEOFFSET offset
//!   subtract>` from format 1.60, `<baseoffset>` text before), REGION (size
//!   of the BIN the XDF was made for), CATEGORY names;
//! - XDFTABLE: Z data (EMBEDDEDDATA: address, element size, flags, rows,
//!   columns, strides) and its conversion (MATH); X / Y axes read from the
//!   BIN (embedinfo type 1), linked to another table's data (type 3), or
//!   static labels (no embedinfo);
//! - XDFCONSTANT (one value), XDFFLAG (bits of a value, `<mask>`);
//! - XDFFUNCTION, XDFPATCH, XDFCHECKSUM: listed in the report, never used
//!   (patches are never applied, checksums never computed).
//!
//! EMBEDDEDDATA flags (mmedtypeflags): 0x01 signed, 0x02 LSB first (little
//! endian), 0x04 Z data stored column by column, 0x10000 IEEE float.
//! TunerPro writes the attribute only when it is not 0: absent = unsigned,
//! MSB first. (The header's DEFAULTS are the editor's settings for new
//! items, not a fallback when reading: real files mix explicit 0x04 and
//! absent flags under DEFAULTS lsbfirst="1".) CATEGORYMEM numbers the
//! categories from 1.
//!
//! Conversions (MATH equations) are read by a small expression compiler
//! (`expr`): nothing from the file is ever executed. An equation linear in X
//! becomes factor / offset; another supported one (e.g. "655.36 / X") a
//! short stack program the UI evaluates for display only; an unsupported one
//! gives raw values, flagged as such, never a guess.
//!
//! Equation variables other than X (VAR type "address", or "link" to a
//! constant) are read once, at import, and noted on the item.
//!
//! Not supported (reported per item): strided or backward (negative stride)
//! data, element sizes other than 8 / 16 / 32-bit and 32-bit float,
//! "normalized" linked axes (embedinfo type 2), equation variables linked to
//! tables, functions other than if / abs / min / max in equations, the ^
//! operator (XOR in TunerPro, a power elsewhere: refused rather than
//! guessed), values shown as text (output type 4: raw values), tables of more
//! than 65,536 values and axes of more than 1,024 points. Not read at all:
//! TunerPro's old text format (XDF 1.1x) and protected (encrypted) XDF files.
//!
//! Addresses are checked (no overflow, every value inside the BIN), but an
//! XDF can fit the addresses of a BIN without describing it: `Compat`
//! compares the BIN with what the XDF expects (file size, items inside the
//! file, axes read from the BIN in order).

use quick_xml::XmlVersion;
use quick_xml::events::{BytesRef, BytesStart, Event};
use quick_xml::reader::Reader;
use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashMap;

// ---------------------------------------------------------------------------
// Limits (XDF files are untrusted input)
// ---------------------------------------------------------------------------

/// Largest XDF read. Real ones stay under a few MB (a complete ME7 XDF is
/// about 600 KB).
pub const MAX_XDF_BYTES: usize = 32 * 1024 * 1024;
/// Largest XDF text kept in a project (projects are limited to 64 MB).
pub const MAX_EMBED_BYTES: usize = 16 * 1024 * 1024;
/// Deepest element nesting. Real XDFs use 5 levels (XDFFORMAT > XDFTABLE >
/// XDFAXIS > MATH > VAR).
const MAX_DEPTH: usize = 32;
/// Most elements in the file, and in one item.
const MAX_ELEMENTS: usize = 2_000_000;
const MAX_ITEM_ELEMENTS: usize = 50_000;
/// Most items (tables, constants, flags...).
const MAX_ITEMS: usize = 100_000;
/// Most attributes of an element.
const MAX_ATTRS: usize = 64;
/// Longest text or attribute value kept (longer ones are cut).
const MAX_TEXT: usize = 8 * 1024;
const MAX_TITLE: usize = 256;
const MAX_DESCRIPTION: usize = 4096;
const MAX_UNIT: usize = 64;
const MAX_LABEL: usize = 64;
/// Most values of a table (same as the A2L import).
const MAX_CELLS: u64 = 65_536;
/// Most points of an axis.
const MAX_AXIS_PTS: usize = 1024;
/// Most categories, and categories of one item.
const MAX_CATEGORIES: usize = 4096;
const MAX_ITEM_CATEGORIES: usize = 64;
/// Equations: longest text, most tokens, deepest nesting (parentheses,
/// signs, functions), longest stack program, longest chain of links.
const MAX_EQ_LEN: usize = 1024;
const MAX_EQ_TOKENS: usize = 256;
const MAX_EQ_DEPTH: usize = 32;
const MAX_PROGRAM: usize = 256;
const MAX_LINK_DEPTH: usize = 8;
/// Longest step between two axis values (interleaved data).
const MAX_STRIDE_BYTES: u64 = 4096;

// EMBEDDEDDATA flags (mmedtypeflags).
const SIGNED: u64 = 0x01;
const LSB_FIRST: u64 = 0x02;
const COLUMN_MAJOR: u64 = 0x04;
const FLOAT: u64 = 0x1_0000;
const KNOWN_FLAGS: u64 = SIGNED | LSB_FIRST | COLUMN_MAJOR | FLOAT;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn hex(v: u64) -> String {
    format!("0x{v:X}")
}

/// `s` cut to at most `max` bytes, on a character boundary.
fn cut(mut s: String, max: usize) -> String {
    if s.len() > max {
        let mut end = max;
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        s.truncate(end);
    }
    s
}

/// One line of text: control characters (tabs, line breaks) as spaces.
fn one_line(s: &str, max: usize) -> String {
    let t: String = s
        .trim()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cut(t, max)
}

/// Text of several lines (descriptions): CR LF and CR as LF.
fn lines(s: &str, max: usize) -> String {
    cut(s.trim().replace("\r\n", "\n").replace('\r', "\n"), max)
}

/// Unsigned number: decimal, or hexadecimal with 0x.
fn uint(s: &str) -> Option<u64> {
    let t = s.trim();
    match t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        Some(h) => u64::from_str_radix(h, 16).ok(),
        None => t.parse().ok(),
    }
}

/// Signed number: an optional minus sign before a decimal or 0x number.
fn int(s: &str) -> Option<i64> {
    let t = s.trim();
    let (negative, magnitude) = match t.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, t),
    };
    let v = i64::try_from(uint(magnitude)?).ok()?;
    Some(if negative { -v } else { v })
}

/// A number for notes: up to 6 decimals, without trailing zeros.
fn fmt_num(v: f64) -> String {
    format!("{}", (v * 1e6).round() / 1e6)
}

fn size_text(n: u64) -> String {
    if n >= 1024 && n.is_multiple_of(1024) {
        format!("{} KB", n / 1024)
    } else {
        format!("{n}-byte")
    }
}

// ---------------------------------------------------------------------------
// File text
// ---------------------------------------------------------------------------

/// Characters of bytes 0x80..=0x9F in Windows-1252 (the other bytes are the
/// same as in Latin-1). The five undefined bytes keep their Latin-1 control.
const CP1252_80: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

fn cp1252(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&b| match b {
            0x80..=0x9F => CP1252_80[usize::from(b - 0x80)],
            _ => char::from(b),
        })
        .collect()
}

fn utf8_or_cp1252(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| cp1252(e.as_bytes()))
}

fn utf16(bytes: &[u8], little_endian: bool) -> Result<String, String> {
    let bad = || "Invalid XDF: broken UTF-16 text".to_string();
    if !bytes.len().is_multiple_of(2) {
        return Err(bad());
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    let units = pairs.iter().map(|&pair| {
        if little_endian {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        }
    });
    char::decode_utf16(units)
        .collect::<Result<String, _>>()
        .map_err(|_| bad())
}

fn too_large() -> String {
    format!(
        "This file is too large for an XDF (more than {} MB)",
        MAX_XDF_BYTES / (1024 * 1024)
    )
}

/// XDF text from the file's bytes. TunerPro writes XDF files without an XML
/// declaration, in the Windows code page (German umlauts as single bytes):
/// a file that is not UTF-8 is read as Windows-1252. UTF-8 and UTF-16 with a
/// byte order mark are read too.
pub fn decode(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.len() > MAX_XDF_BYTES {
        return Err(too_large());
    }
    let text = if let Some(rest) = bytes.strip_prefix(&[0xEF_u8, 0xBB, 0xBF]) {
        utf8_or_cp1252(rest.to_vec())
    } else if let Some(rest) = bytes.strip_prefix(&[0xFF_u8, 0xFE]) {
        utf16(rest, true)?
    } else if let Some(rest) = bytes.strip_prefix(&[0xFE_u8, 0xFF]) {
        utf16(rest, false)?
    } else {
        utf8_or_cp1252(bytes)
    };
    check_text(&text)?;
    Ok(text)
}

/// Refuses what is not an XML XDF, with the reason: TunerPro's old text
/// format, binary content (protected / encrypted XDF, other files).
pub fn check_text(text: &str) -> Result<(), String> {
    if text.len() > MAX_XDF_BYTES {
        return Err(too_large());
    }
    let t = text.trim_start();
    if t.is_empty() {
        return Err("This XDF file is empty".to_string());
    }
    if t.starts_with("XDF") {
        return Err(
            "This XDF uses TunerPro's old text format (XDF 1.1x). HexRegius reads XML XDF \
             files (format 1.50 and later): open it in TunerPro and save it again to convert it."
                .to_string(),
        );
    }
    if text.contains('\0') || !t.starts_with('<') {
        return Err(
            "This is not an XML XDF file (binary content). Protected (encrypted) XDF files \
             cannot be imported: HexRegius only reads plain XML definitions."
                .to_string(),
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

/// An element of one XDF item (or of the header), read in full. Items are
/// converted (`Item`) as soon as they end: the whole file is never kept as
/// a tree.
#[derive(Debug, Default)]
struct Elem {
    name: String,
    attrs: Vec<(String, String)>,
    text: String,
    children: Vec<Elem>,
}

// Names are compared without case: XDF writers use a fixed case, but
// <baseoffset> / <BASEOFFSET> are two forms of one setting, and files are
// edited by hand.
impl Elem {
    fn is(&self, name: &str) -> bool {
        self.name.eq_ignore_ascii_case(name)
    }

    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn child(&self, name: &str) -> Option<&Elem> {
        self.children.iter().find(|c| c.is(name))
    }

    fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Elem> + 'a {
        self.children.iter().filter(move |c| c.is(name))
    }

    /// Text of the first child `name`, trimmed.
    fn text_of(&self, name: &str) -> Option<&str> {
        self.child(name).map(|c| c.text.trim())
    }
}

#[derive(Debug, Default)]
struct Doc {
    /// XDFFORMAT version ("1.80").
    version: String,
    header: Header,
    header_seen: bool,
    items: Vec<Item>,
    /// Top-level elements that are not XDF items (ignored).
    ignored: usize,
}

fn xml_error(reader: &Reader<&[u8]>, e: &quick_xml::Error) -> String {
    format!(
        "Invalid XDF: malformed XML near byte {} ({e})",
        reader.error_position()
    )
}

fn name_of(e: &BytesStart) -> String {
    let name = e.name();
    let name: &str = name.as_ref();
    name.to_string()
}

fn attrs_of(e: &BytesStart) -> Result<Vec<(String, String)>, String> {
    let mut out = Vec::new();
    for a in e.attributes() {
        let a = a.map_err(|err| format!("Invalid XDF: malformed attribute ({err})"))?;
        if out.len() >= MAX_ATTRS {
            return Err("Invalid XDF: an element has too many attributes".to_string());
        }
        let key: &str = a.key.as_ref();
        let key = key.to_string();
        let value = a
            .normalized_value(XmlVersion::Implicit1_0)
            .map_err(|err| format!("Invalid XDF: attribute {}: {err}", one_line(&key, 32)))?;
        out.push((key, cut(value.into_owned(), MAX_TEXT)));
    }
    Ok(out)
}

/// Text of an entity or character reference. Only XML's own entities can
/// appear: a DOCTYPE (the only place declaring others) is refused.
fn reference(r: &BytesRef) -> Result<String, String> {
    match r.resolve_char_ref() {
        Ok(Some(c)) => Ok(c.to_string()),
        Ok(None) => quick_xml::escape::resolve_predefined_entity(r)
            .map(str::to_string)
            .ok_or_else(|| format!("Invalid XDF: unknown entity &{};", one_line(r, 32))),
        Err(e) => Err(format!(
            "Invalid XDF: bad character reference &{}; ({e})",
            one_line(r, 32)
        )),
    }
}

/// Adds text to the element being read. Only elements inside items keep
/// text (title, units, indexcount...), and only so much of it.
fn push_text(stack: &mut [Elem], s: &str) {
    if stack.len() < 3 {
        return;
    }
    if let Some(e) = stack.last_mut() {
        let mut end = s.len().min(MAX_TEXT.saturating_sub(e.text.len()));
        while !s.is_char_boundary(end) {
            end -= 1;
        }
        e.text.push_str(&s[..end]);
    }
}

fn close(stack: &mut Vec<Elem>, doc: &mut Doc, root_done: &mut bool) -> Result<(), String> {
    let done = stack.pop().ok_or("Invalid XDF: unexpected end tag")?;
    match stack.len() {
        0 => {
            doc.version = one_line(done.attr("version").unwrap_or(""), 16);
            *root_done = true;
        }
        1 => top_level(done, doc)?,
        _ => {
            if let Some(parent) = stack.last_mut() {
                parent.children.push(done);
            }
        }
    }
    Ok(())
}

/// Reads the XML: header and items, with the limits above. A DOCTYPE is
/// refused (XDF files never have one; entity declarations could make a
/// small file expand without limit), and quick-xml never loads anything
/// from outside the text.
fn parse(text: &str) -> Result<Doc, String> {
    let mut reader = Reader::from_str(text);
    let cfg = reader.config_mut();
    cfg.check_end_names = true;
    cfg.allow_unmatched_ends = false;
    cfg.expand_empty_elements = false;

    let mut doc = Doc::default();
    let mut stack: Vec<Elem> = Vec::new();
    let mut root_done = false;
    let mut elements = 0usize;
    let mut item_elements = 0usize;
    loop {
        let event = reader.read_event().map_err(|e| xml_error(&reader, &e))?;
        let empty = matches!(event, Event::Empty(_));
        match event {
            Event::Start(e) | Event::Empty(e) => {
                elements += 1;
                if elements > MAX_ELEMENTS {
                    return Err(format!(
                        "This XDF has more than {MAX_ELEMENTS} elements: not imported"
                    ));
                }
                if stack.len() >= MAX_DEPTH {
                    return Err("Invalid XDF: elements nested too deeply".to_string());
                }
                let name = name_of(&e);
                match stack.len() {
                    0 => {
                        if root_done {
                            return Err(
                                "Invalid XDF: content after the end of <XDFFORMAT>".to_string()
                            );
                        }
                        if !name.eq_ignore_ascii_case("XDFFORMAT") {
                            return Err(format!(
                                "This is not a TunerPro XDF file (its root element is <{}>, \
                                 not <XDFFORMAT>)",
                                one_line(&name, 64)
                            ));
                        }
                    }
                    1 => item_elements = 0,
                    _ => {
                        item_elements += 1;
                        if item_elements > MAX_ITEM_ELEMENTS {
                            return Err(format!(
                                "Invalid XDF: an item has more than {MAX_ITEM_ELEMENTS} elements"
                            ));
                        }
                    }
                }
                stack.push(Elem {
                    name,
                    attrs: attrs_of(&e)?,
                    ..Default::default()
                });
                if empty {
                    close(&mut stack, &mut doc, &mut root_done)?;
                }
            }
            Event::End(_) => close(&mut stack, &mut doc, &mut root_done)?,
            Event::Text(t) => push_text(&mut stack, &t.xml10_content()),
            Event::CData(t) => push_text(&mut stack, &t.xml10_content()),
            Event::GeneralRef(r) => {
                let s = reference(&r)?;
                push_text(&mut stack, &s);
            }
            Event::DocType(_) => {
                return Err(
                    "Invalid XDF: it declares a DOCTYPE, which XDF files never do \
                            (refused: entity declarations can make a file expand without limit)"
                        .to_string(),
                );
            }
            Event::Decl(_) | Event::PI(_) | Event::Comment(_) => {}
            Event::Eof => break,
        }
    }
    if let Some(open) = stack.last() {
        return Err(format!(
            "Invalid XDF: the file ends inside <{}> (truncated file?)",
            one_line(&open.name, 64)
        ));
    }
    if !root_done {
        return Err("This is not a TunerPro XDF file (no <XDFFORMAT> element)".to_string());
    }
    Ok(doc)
}

fn top_level(e: Elem, doc: &mut Doc) -> Result<(), String> {
    let kind = match e.name.to_ascii_uppercase().as_str() {
        "XDFHEADER" => {
            if !doc.header_seen {
                doc.header = header_of(&e);
                doc.header_seen = true;
            }
            return Ok(());
        }
        "XDFTABLE" => Kind::Table,
        "XDFCONSTANT" => Kind::Constant,
        "XDFFLAG" => Kind::Flag,
        "XDFFUNCTION" => Kind::Function,
        "XDFPATCH" => Kind::Patch,
        "XDFCHECKSUM" => Kind::Checksum,
        _ => {
            doc.ignored += 1;
            return Ok(());
        }
    };
    if doc.items.len() >= MAX_ITEMS {
        return Err(format!(
            "This XDF has more than {MAX_ITEMS} items: not imported"
        ));
    }
    doc.items.push(item_of(kind, &e));
    Ok(())
}

// ---------------------------------------------------------------------------
// XDF items as written (nothing resolved yet)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct Header {
    title: String,
    description: String,
    author: String,
    file_version: String,
    /// Base offset: file offset = address + base (address - base when
    /// `subtract`).
    base: u64,
    subtract: bool,
    /// The base offset does not read as a number.
    base_error: Option<String>,
    /// Size of the BIN the XDF was made for (REGION), if given.
    region_size: Option<u64>,
    /// (index, name) of each category.
    categories: Vec<(u64, String)>,
}

fn header_of(e: &Elem) -> Header {
    let text = |name: &str| {
        e.text_of(name)
            .map(|t| one_line(t, MAX_TITLE))
            .unwrap_or_default()
    };
    // REGION type 0xFFFFFFFF describes the whole BIN.
    let region = e
        .all("REGION")
        .find(|r| r.attr("type").and_then(uint) == Some(0xFFFF_FFFF))
        .or_else(|| e.child("REGION"));
    let mut h = Header {
        title: text("deftitle"),
        description: e
            .text_of("description")
            .map(|t| lines(t, MAX_DESCRIPTION))
            .unwrap_or_default(),
        author: text("author"),
        file_version: text("fileversion"),
        region_size: region.and_then(|r| r.attr("size")).and_then(uint),
        categories: e
            .all("CATEGORY")
            .filter_map(|c| {
                let index = c.attr("index").and_then(uint)?;
                Some((index, one_line(c.attr("name").unwrap_or(""), MAX_TITLE)))
            })
            .take(MAX_CATEGORIES)
            .collect(),
        ..Default::default()
    };
    // Format 1.60+: <BASEOFFSET offset="..." subtract="0|1"/>; before:
    // <baseoffset>N</baseoffset>.
    let (value, subtract) = match e.all("BASEOFFSET").find(|b| b.attr("offset").is_some()) {
        Some(b) => (
            b.attr("offset").unwrap_or(""),
            b.attr("subtract").and_then(uint).is_some_and(|s| s != 0),
        ),
        None => (e.text_of("BASEOFFSET").unwrap_or(""), false),
    };
    if !value.trim().is_empty() {
        // A negative offset (older files) subtracts too.
        let parsed = match value.trim().strip_prefix('-') {
            Some(magnitude) => uint(magnitude).map(|v| (v, true)),
            None => uint(value).map(|v| (v, false)),
        };
        match parsed {
            Some((v, negative)) => {
                h.base = v;
                h.subtract = subtract != negative;
            }
            None => {
                h.base_error = Some(format!(
                    "its base offset \"{}\" is not a number",
                    one_line(value, 32)
                ))
            }
        }
    }
    h
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Table,
    Constant,
    Flag,
    Function,
    Patch,
    Checksum,
}

/// EMBEDDEDDATA: where and how values are stored.
#[derive(Debug, Clone)]
struct Data {
    address: Option<u64>,
    bits: Option<u64>,
    flags: u64,
    rows: u64,
    cols: u64,
    /// Strides in bits (0: values packed).
    major: i64,
    minor: i64,
    /// First attribute that does not read as a number.
    error: Option<String>,
}

fn num_attr<T>(
    e: &Elem,
    name: &str,
    parse: fn(&str) -> Option<T>,
    error: &mut Option<String>,
) -> Option<T> {
    let v = e.attr(name)?;
    let n = parse(v);
    if n.is_none() && error.is_none() {
        *error = Some(format!(
            "{name}=\"{}\" is not a valid number",
            one_line(v, 24)
        ));
    }
    n
}

fn data_of(e: &Elem) -> Data {
    let mut error = None;
    let address = num_attr(e, "mmedaddress", uint, &mut error);
    let bits = num_attr(e, "mmedelementsizebits", uint, &mut error);
    let flags = num_attr(e, "mmedtypeflags", uint, &mut error).unwrap_or(0);
    let rows = num_attr(e, "mmedrowcount", uint, &mut error).unwrap_or(1);
    let cols = num_attr(e, "mmedcolcount", uint, &mut error).unwrap_or(1);
    let major = num_attr(e, "mmedmajorstridebits", int, &mut error).unwrap_or(0);
    let minor = num_attr(e, "mmedminorstridebits", int, &mut error).unwrap_or(0);
    Data {
        address,
        bits,
        flags,
        rows,
        cols,
        major,
        minor,
        error,
    }
}

/// Where an equation variable takes its value.
#[derive(Debug, Clone)]
enum VarSrc {
    /// The item's own value (X).
    Own,
    /// A value read from the BIN: address, size in bits, flags.
    Address(u64, u64, u64),
    /// The value of another item (its uniqueid).
    Link(u64),
    /// Not usable (why).
    Bad(String),
}

#[derive(Debug, Clone, Default)]
struct Math {
    equation: String,
    vars: Vec<(char, VarSrc)>,
}

fn math_of(e: &Elem) -> Math {
    let vars = e
        .all("VAR")
        .filter_map(|v| {
            let mut id = v.attr("id")?.trim().chars();
            let c = id.next()?.to_ascii_uppercase();
            if id.next().is_some() || !c.is_ascii_alphabetic() {
                return None;
            }
            let kind = v.attr("type").unwrap_or("").trim().to_ascii_lowercase();
            let src = match kind.as_str() {
                "" => VarSrc::Own,
                "address" => match v.attr("address").and_then(uint) {
                    Some(a) => VarSrc::Address(
                        a,
                        v.attr("sizeinbits").and_then(uint).unwrap_or(8),
                        v.attr("flags").and_then(uint).unwrap_or(0),
                    ),
                    None => VarSrc::Bad(format!("variable {c} has no valid address")),
                },
                "link" => match v.attr("linkid").and_then(uint) {
                    Some(id) => VarSrc::Link(id),
                    None => VarSrc::Bad(format!("variable {c} has no valid link")),
                },
                other => VarSrc::Bad(format!(
                    "variable {c} of type \"{}\" is not supported",
                    one_line(other, 24)
                )),
            };
            Some((c, src))
        })
        .take(64)
        .collect();
    Math {
        equation: cut(e.attr("equation").unwrap_or("").to_string(), MAX_EQ_LEN + 1),
        vars,
    }
}

#[derive(Debug, Clone, Default)]
struct Axis {
    data: Option<Data>,
    count: Option<u64>,
    units: String,
    decimals: Option<u64>,
    output: Option<u64>,
    /// embedinfo type (None: no embedinfo) and linkobjid.
    embed: Option<u64>,
    link: Option<u64>,
    labels: Vec<(u64, String)>,
    math: Option<Math>,
}

fn axis_of(e: &Elem) -> Axis {
    let info = e.child("embedinfo");
    Axis {
        data: e.child("EMBEDDEDDATA").map(data_of),
        count: e.text_of("indexcount").and_then(uint),
        units: e
            .text_of("units")
            .map(|t| one_line(t, MAX_UNIT))
            .unwrap_or_default(),
        decimals: e.text_of("decimalpl").and_then(uint),
        output: e.text_of("outputtype").and_then(uint),
        embed: info.map(|i| i.attr("type").and_then(uint).unwrap_or(0)),
        link: info.and_then(|i| i.attr("linkobjid")).and_then(uint),
        labels: e
            .all("LABEL")
            .filter_map(|l| {
                let index = l.attr("index").and_then(uint)?;
                Some((index, one_line(l.attr("value").unwrap_or(""), MAX_LABEL)))
            })
            .take(MAX_AXIS_PTS)
            .collect(),
        math: e.child("MATH").map(math_of),
    }
}

/// One XDF item as written in the file.
#[derive(Debug)]
struct Item {
    kind: Kind,
    uid: Option<u64>,
    title: String,
    description: String,
    /// CATEGORYMEM numbers (from 1).
    categories: Vec<u64>,
    /// XDFAXIS x, y, z.
    axes: [Option<Axis>; 3],
    /// Data, conversion, unit... of a constant / flag.
    data: Option<Data>,
    math: Option<Math>,
    units: String,
    decimals: Option<u64>,
    output: Option<u64>,
    mask: Option<String>,
    /// Patch entries, and the address of the first one.
    patch_entries: usize,
    patch_address: Option<u64>,
}

fn item_of(kind: Kind, e: &Elem) -> Item {
    let mut axes: [Option<Axis>; 3] = Default::default();
    for a in e.all("XDFAXIS") {
        let k = match a
            .attr("id")
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("x") => 0,
            Some("y") => 1,
            Some("z") => 2,
            _ => continue,
        };
        if axes[k].is_none() {
            axes[k] = Some(axis_of(a));
        }
    }
    let patches: Vec<&Elem> = e.all("XDFPATCHENTRY").collect();
    Item {
        kind,
        uid: e.attr("uniqueid").and_then(uint),
        title: e
            .text_of("title")
            .map(|t| one_line(t, MAX_TITLE))
            .unwrap_or_default(),
        description: e
            .text_of("description")
            .map(|t| lines(t, MAX_DESCRIPTION))
            .unwrap_or_default(),
        categories: e
            .all("CATEGORYMEM")
            .filter_map(|c| c.attr("category").and_then(uint))
            .take(MAX_ITEM_CATEGORIES)
            .collect(),
        axes,
        data: e.child("EMBEDDEDDATA").map(data_of),
        math: e.child("MATH").map(math_of),
        units: e
            .text_of("units")
            .map(|t| one_line(t, MAX_UNIT))
            .unwrap_or_default(),
        decimals: e.text_of("decimalpl").and_then(uint),
        output: e.text_of("outputtype").and_then(uint),
        mask: e.text_of("mask").map(|m| one_line(m, 32)),
        patch_entries: patches.len(),
        patch_address: patches
            .first()
            .and_then(|p| p.attr("address"))
            .and_then(uint),
    }
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/// A step of a conversion program (see `expr`): a number, or an operation
/// ("x" = the raw value, "+", "neg", "if"...) on a stack. The UI evaluates
/// it to display values (evalProgram in utils.js); nothing is executed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Op {
    Num(f64),
    Code(&'static str),
}

/// Raw value -> physical value: raw × factor + add, or `program`.
#[derive(Debug, Clone, Serialize)]
pub struct Scaling {
    pub factor: f64,
    pub add: f64,
    /// Conversion that is not linear in X (e.g. 655.36 / X): evaluated for
    /// display only (it cannot be inverted to edit values).
    pub program: Option<Vec<Op>>,
    /// The equation as written in the XDF ("" = none).
    pub equation: String,
    pub unit: String,
    pub decimals: u32,
    /// Shown in hexadecimal (XDF output type 3).
    pub hex: bool,
    /// False: the conversion cannot be applied here; the values are raw,
    /// shown as such (never converted with a guess).
    pub physical: bool,
    /// Why the values are raw (when `physical` is false).
    pub unsupported: String,
}

impl Scaling {
    fn identity(unit: &str, decimals: u32) -> Self {
        Self {
            factor: 1.0,
            add: 0.0,
            program: None,
            equation: String::new(),
            unit: unit.to_string(),
            decimals,
            hex: false,
            physical: true,
            unsupported: String::new(),
        }
    }

    fn raw(equation: String, reason: &str) -> Self {
        Self {
            equation,
            physical: false,
            unsupported: one_line(reason, 200),
            ..Self::identity("", 0)
        }
    }
}

/// How usable an item is, from best to worst.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Read as the XDF describes it.
    Ok,
    /// Shown, with a limitation (raw values, an axis missing...): see notes.
    Partial,
    /// Uses something HexRegius does not support: listed, not shown.
    Unsupported,
    /// Does not fit this BIN (outside the file).
    Incompatible,
    /// Broken definition (no address, numbers that do not read...).
    Invalid,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum EntryKind {
    Map,
    Curve,
    Value,
    Flag,
    Function,
    Patch,
    Checksum,
}

#[derive(Debug, Clone, Serialize)]
pub struct XdfAxis {
    /// Name of the linked table (linked axes), else empty.
    pub name: String,
    /// Raw breakpoints: read from the BIN at import, or the numbers of the
    /// labels (positions when labels are text).
    pub raw: Vec<f64>,
    /// Static labels written in the XDF, shown as they are (empty when the
    /// breakpoints are read from the BIN).
    pub labels: Vec<String>,
    pub scaling: Scaling,
    /// "data" (read from the BIN), "linked" (another table's values) or
    /// "labels".
    pub source: &'static str,
    /// Where the breakpoints are in the BIN (data and linked axes), so that
    /// the views read them again after an edit; None for labels.
    pub offset: Option<usize>,
    /// Bytes from one breakpoint to the next.
    pub stride: usize,
    /// Format of the breakpoints, as `XdfEntry::format` ("" for labels).
    pub format: &'static str,
    pub big_endian: bool,
    pub signed: bool,
    /// Breakpoints read from the BIN are in order (compatibility check).
    #[serde(skip)]
    ordered: Option<bool>,
}

impl XdfAxis {
    /// Axis whose breakpoints are read from the BIN.
    fn read(name: String, v: Vector, scaling: Scaling, source: &'static str) -> Self {
        Self {
            name,
            raw: v.raw,
            labels: Vec::new(),
            scaling,
            source,
            offset: Some(v.offset),
            stride: v.stride,
            format: v.num.format(),
            big_endian: v.big_endian,
            signed: v.num.signed(),
            ordered: Some(v.ordered),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct XdfEntry {
    /// uniqueid ("0x1A"), "" when absent.
    pub uid: String,
    pub name: String,
    pub description: String,
    /// Indexes in `XdfImport::categories`.
    pub categories: Vec<usize>,
    pub kind: EntryKind,
    pub status: Status,
    /// Why the item is partial / not shown, and values read at import.
    pub notes: Vec<String>,
    /// Address in the XDF, and file offset when it is inside the BIN.
    pub address: Option<u64>,
    pub offset: Option<usize>,
    /// Bytes of the values.
    pub size: usize,
    /// Grid as shown by HexRegius (row-major): columns and rows.
    pub cols: usize,
    pub rows: usize,
    /// HexRegius format: 8-bit, 16-bit, 32-bit, float ("" when unknown).
    pub format: &'static str,
    pub big_endian: bool,
    pub signed: bool,
    pub scaling: Scaling,
    /// Axis along the columns / the rows (swapped for data stored column by
    /// column).
    pub col_axis: Option<XdfAxis>,
    pub row_axis: Option<XdfAxis>,
    /// Bits of a flag.
    pub mask: Option<u64>,
}

impl XdfEntry {
    fn new(it: &Item, kind: EntryKind, categories: Vec<usize>) -> Self {
        Self {
            uid: it.uid.map(hex).unwrap_or_default(),
            name: if it.title.is_empty() {
                "(untitled)".to_string()
            } else {
                it.title.clone()
            },
            description: it.description.clone(),
            categories,
            kind,
            status: Status::Ok,
            notes: Vec::new(),
            address: None,
            offset: None,
            size: 0,
            cols: 1,
            rows: 1,
            format: "",
            big_endian: true,
            signed: false,
            scaling: Scaling::identity("", 0),
            col_axis: None,
            row_axis: None,
            mask: None,
        }
    }

    fn set(&mut self, s: Status) {
        self.status = self.status.max(s);
    }

    /// Shown, with a limitation.
    fn warn(&mut self, note: String) {
        self.set(Status::Partial);
        self.notes.push(note);
    }

    fn fail(&mut self, s: Status, note: String) {
        self.set(s);
        self.notes.push(note);
    }
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Counts {
    pub ok: usize,
    pub partial: usize,
    pub unsupported: usize,
    pub incompatible: usize,
    pub invalid: usize,
}

/// Does the XDF describe this BIN? From the best to the worst evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// Axes read from the BIN are in order, nothing against.
    Good,
    /// Too little to judge.
    Unknown,
    /// Some evidence against: check the maps.
    Doubtful,
    /// Most likely another software version.
    Bad,
}

#[derive(Debug, Clone, Serialize)]
pub struct Compat {
    pub verdict: Verdict,
    pub notes: Vec<String>,
    /// Axes read from the BIN (3 points or more), and how many are in order.
    pub axes_checked: usize,
    pub axes_ordered: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct XdfImport {
    /// XDF format version ("1.80").
    pub version: String,
    pub title: String,
    pub description: String,
    pub author: String,
    pub file_version: String,
    pub base_offset: u64,
    pub base_subtract: bool,
    /// Size of the BIN the XDF was made for (REGION), if given.
    pub region_size: Option<u64>,
    pub bin_size: usize,
    pub categories: Vec<String>,
    /// Every item, sorted by name.
    pub entries: Vec<XdfEntry>,
    pub counts: Counts,
    pub compat: Compat,
    /// Top-level elements that are not XDF items.
    pub ignored: usize,
    /// The XDF text, for projects (reopened without the original file);
    /// None when larger than MAX_EMBED_BYTES. Set by the command.
    pub text: Option<String>,
}

// ---------------------------------------------------------------------------
// Resolution: items placed in the BIN
// ---------------------------------------------------------------------------

/// Number type of stored values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Num {
    U8,
    I8,
    U16,
    I16,
    U32,
    I32,
    F32,
}

impl Num {
    fn of(bits: Option<u64>, flags: u64) -> Result<Self, String> {
        let signed = flags & SIGNED != 0;
        Ok(match (bits, flags & FLOAT != 0) {
            (None, _) => return Err("no element size".to_string()),
            (Some(32), true) => Self::F32,
            (Some(b), true) => {
                return Err(format!(
                    "{b}-bit floating point values are not supported (32-bit only)"
                ));
            }
            (Some(8), _) => {
                if signed {
                    Self::I8
                } else {
                    Self::U8
                }
            }
            (Some(16), _) => {
                if signed {
                    Self::I16
                } else {
                    Self::U16
                }
            }
            (Some(32), _) => {
                if signed {
                    Self::I32
                } else {
                    Self::U32
                }
            }
            (Some(b), _) => {
                return Err(format!(
                    "{b}-bit values are not supported (8, 16 and 32-bit only)"
                ));
            }
        })
    }

    fn size(self) -> usize {
        match self {
            Self::U8 | Self::I8 => 1,
            Self::U16 | Self::I16 => 2,
            _ => 4,
        }
    }

    fn bits(self) -> u64 {
        8 * self.size() as u64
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
        let s = buf.get(off..off.checked_add(self.size())?)?;
        let fold = |v: u64, b: &u8| (v << 8) | u64::from(*b);
        let v = if big_endian {
            s.iter().fold(0, fold)
        } else {
            s.iter().rev().fold(0, fold)
        };
        Some(match self {
            Self::U8 | Self::U16 | Self::U32 => v as f64,
            Self::I8 => f64::from(v as u8 as i8),
            Self::I16 => f64::from(v as u16 as i16),
            Self::I32 => f64::from(v as u32 as i32),
            Self::F32 => f64::from(f32::from_bits(v as u32)),
        })
    }

    /// An unsigned raw value read as signed (two's complement).
    fn as_signed(self, v: f64) -> f64 {
        let full = 2f64.powi(self.bits() as i32);
        if v >= full / 2.0 { v - full } else { v }
    }
}

/// A conversion applied to raw values.
enum Conv {
    Linear(f64, f64),
    Program(Vec<Op>),
}

impl Conv {
    fn apply(&self, raw: f64) -> f64 {
        match self {
            Conv::Linear(f, a) => raw * f + a,
            Conv::Program(p) => expr::eval(p, raw),
        }
    }
}

/// Table values must be packed (one after the other), row by row or column
/// by column: the only layouts HexRegius shows. Strides that leave gaps or
/// go backwards are refused rather than shown wrong.
fn packed(d: &Data, bits: u64, rows: u64, cols: u64, col_major: bool) -> Result<(), String> {
    let b = bits as i64;
    let vector = rows == 1 || cols == 1;
    let inner = if vector {
        (rows * cols) as i64
    } else if col_major {
        rows as i64
    } else {
        cols as i64
    };
    let minor_ok = d.minor == 0 || d.minor == b;
    let major_ok = d.major == 0 || d.major == b * inner || (vector && d.major == b);
    if minor_ok && major_ok {
        Ok(())
    } else {
        Err(format!(
            "values stored with gaps or backwards (strides {} / {} bits): not supported",
            d.major, d.minor
        ))
    }
}

/// Bytes from one axis value to the next: the major stride (TunerPro's step
/// for one-dimensional data), else the value size. Backward or partial-byte
/// steps are refused.
fn vector_step(d: &Data, bits: u64) -> Result<usize, String> {
    let b = bits as i64;
    if d.minor != 0 && d.minor != b {
        return Err(format!(
            "values stored with a minor stride of {} bits: not supported",
            d.minor
        ));
    }
    let s = if d.major == 0 { b } else { d.major };
    if s < 0 {
        return Err("values stored backwards (negative stride): not supported".to_string());
    }
    let s = s as u64;
    if s < bits || !s.is_multiple_of(8) || s / 8 > MAX_STRIDE_BYTES {
        return Err(format!(
            "values stored with a stride of {s} bits: not supported"
        ));
    }
    Ok((s / 8) as usize)
}

/// Values all increasing, or all decreasing (equal neighbours allowed), and
/// not all the same: what the breakpoints of a real axis look like.
fn in_order(v: &[f64]) -> bool {
    let up = v.windows(2).all(|w| w[1] >= w[0]);
    let down = v.windows(2).all(|w| w[1] <= w[0]);
    (up || down) && v.first() != v.last()
}

struct Ctx<'a> {
    buf: &'a [u8],
    base: u64,
    subtract: bool,
    items: &'a [Item],
    by_uid: HashMap<u64, usize>,
    /// Values of the linked constants already computed (see `linked_value`).
    linked: RefCell<HashMap<u64, (f64, String)>>,
}

impl<'a> Ctx<'a> {
    fn file_offset(&self, address: u64) -> Option<usize> {
        let off = if self.subtract {
            address.checked_sub(self.base)
        } else {
            address.checked_add(self.base)
        };
        off.and_then(|o| usize::try_from(o).ok())
    }

    /// File offset of an address when it is inside the BIN (to jump there).
    fn offset_in(&self, address: u64) -> Option<usize> {
        self.file_offset(address).filter(|o| *o < self.buf.len())
    }

    /// File offset of `len` bytes at `address`, all inside the BIN.
    fn place(&self, address: u64, len: usize) -> Result<usize, String> {
        let Some(off) = self.file_offset(address) else {
            return Err(format!(
                "address {} has no place in the file with this XDF's base offset",
                hex(address)
            ));
        };
        if off
            .checked_add(len)
            .is_some_and(|end| end <= self.buf.len())
        {
            Ok(off)
        } else {
            Err(format!(
                "outside the BIN: {len} byte(s) at offset {} (address {}) in a {}-byte file",
                hex(off as u64),
                hex(address),
                self.buf.len()
            ))
        }
    }

    fn item(&self, uid: u64) -> Option<&'a Item> {
        self.by_uid.get(&uid).and_then(|&k| self.items.get(k))
    }

    fn entry(&self, it: &Item, categories: Vec<usize>) -> XdfEntry {
        let kind = match it.kind {
            Kind::Table => EntryKind::Map,
            Kind::Constant => EntryKind::Value,
            Kind::Flag => EntryKind::Flag,
            Kind::Function => EntryKind::Function,
            Kind::Patch => EntryKind::Patch,
            Kind::Checksum => EntryKind::Checksum,
        };
        let mut e = XdfEntry::new(it, kind, categories);
        match it.kind {
            Kind::Table => self.table(it, &mut e),
            Kind::Constant => self.constant(it, &mut e),
            Kind::Flag => self.flag(it, &mut e),
            Kind::Function => {
                e.fail(
                    Status::Unsupported,
                    "XDF function (pairs of lookup values): listed, not shown".to_string(),
                );
                e.address = it
                    .axes
                    .iter()
                    .flatten()
                    .find_map(|a| a.data.as_ref()?.address);
                e.offset = e.address.and_then(|a| self.offset_in(a));
            }
            Kind::Patch => {
                e.fail(
                    Status::Unsupported,
                    format!(
                        "patch ({} entr{}): listed only, HexRegius never applies patches",
                        it.patch_entries,
                        if it.patch_entries == 1 { "y" } else { "ies" }
                    ),
                );
                e.address = it.patch_address;
                e.offset = e.address.and_then(|a| self.offset_in(a));
            }
            Kind::Checksum => e.fail(
                Status::Unsupported,
                "checksum: listed only, HexRegius never computes checksums (the flashing \
                 tool does)"
                    .to_string(),
            ),
        }
        e
    }

    /// Places `cells` values described by `d`: fills the entry's address,
    /// offset, format... Returns their number type, or None (entry marked).
    fn place_values(&self, d: &Data, cells: u64, e: &mut XdfEntry) -> Option<Num> {
        if let Some(err) = &d.error {
            e.fail(Status::Invalid, err.clone());
            return None;
        }
        let Some(address) = d.address else {
            e.fail(Status::Invalid, "no address for the values".to_string());
            return None;
        };
        e.address = Some(address);
        e.offset = self.offset_in(address);
        let num = match Num::of(d.bits, d.flags) {
            Ok(n) => n,
            Err(m) => {
                e.fail(Status::Unsupported, m);
                return None;
            }
        };
        e.format = num.format();
        e.signed = num.signed();
        e.big_endian = d.flags & LSB_FIRST == 0;
        if d.flags & !KNOWN_FLAGS != 0 {
            e.warn(format!(
                "unknown data flags {}: the values may be read wrong",
                hex(d.flags & !KNOWN_FLAGS)
            ));
        }
        // cells <= MAX_CELLS: no overflow.
        let size = usize::try_from(cells).ok()? * num.size();
        e.size = size;
        match self.place(address, size) {
            Ok(off) => {
                e.offset = Some(off);
                Some(num)
            }
            Err(m) => {
                e.fail(Status::Incompatible, m);
                None
            }
        }
    }

    fn table(&self, it: &Item, e: &mut XdfEntry) {
        let Some(z) = it.axes[2].as_ref() else {
            return e.fail(
                Status::Invalid,
                "no Z axis (the table's values)".to_string(),
            );
        };
        let Some(d) = z.data.as_ref() else {
            return e.fail(
                Status::Invalid,
                "no data location (EMBEDDEDDATA) for the values".to_string(),
            );
        };
        let (rows, cols) = (d.rows, d.cols);
        let Some(cells) = rows
            .checked_mul(cols)
            .filter(|n| (1..=MAX_CELLS).contains(n))
        else {
            let status = if rows == 0 || cols == 0 {
                Status::Invalid
            } else {
                Status::Unsupported
            };
            return e.fail(
                status,
                format!("{rows} × {cols} values (at most {MAX_CELLS} are shown)"),
            );
        };
        // HexRegius grids are row-major: data stored column by column shows
        // the X axis along the rows; a single column is shown as one row.
        let col_major = d.flags & COLUMN_MAJOR != 0 && rows > 1 && cols > 1;
        let (shown_cols, shown_rows) = if col_major || cols == 1 {
            (rows, cols)
        } else {
            (cols, rows)
        };
        e.cols = shown_cols as usize;
        e.rows = shown_rows as usize;
        e.kind = if cells == 1 {
            EntryKind::Value
        } else if shown_rows == 1 {
            EntryKind::Curve
        } else {
            EntryKind::Map
        };
        let Some(num) = self.place_values(d, cells, e) else {
            return;
        };
        if let Err(m) = packed(d, num.bits(), rows, cols, col_major) {
            return e.fail(Status::Unsupported, m);
        }
        let scaling = self.scaling(z.math.as_ref(), &z.units, z.decimals, z.output, e, "");
        e.scaling = scaling;
        let x = self.axis(it.axes[0].as_ref(), cols, 'X', e);
        let y = self.axis(it.axes[1].as_ref(), rows, 'Y', e);
        (e.col_axis, e.row_axis) = if col_major {
            (y, x)
        } else if cols == 1 {
            (y, None)
        } else {
            (x, y)
        };
    }

    fn constant(&self, it: &Item, e: &mut XdfEntry) {
        let Some(d) = it.data.as_ref() else {
            return e.fail(
                Status::Invalid,
                "no data location (EMBEDDEDDATA)".to_string(),
            );
        };
        if self.place_values(d, 1, e).is_none() {
            return;
        }
        let scaling = self.scaling(it.math.as_ref(), &it.units, it.decimals, it.output, e, "");
        e.scaling = scaling;
    }

    fn flag(&self, it: &Item, e: &mut XdfEntry) {
        let Some(d) = it.data.as_ref() else {
            return e.fail(
                Status::Invalid,
                "no data location (EMBEDDEDDATA)".to_string(),
            );
        };
        let Some(num) = self.place_values(d, 1, e) else {
            return;
        };
        if num == Num::F32 {
            return e.fail(
                Status::Unsupported,
                "flag on a floating point value".to_string(),
            );
        }
        let full = u64::MAX >> (64 - num.bits());
        match it.mask.as_deref() {
            None => e.fail(Status::Invalid, "no bit mask".to_string()),
            Some(text) => match uint(text) {
                Some(m) if m != 0 && m & !full == 0 => e.mask = Some(m),
                Some(m) => e.fail(
                    Status::Invalid,
                    format!(
                        "bit mask {} does not fit a {}-bit value",
                        hex(m),
                        num.bits()
                    ),
                ),
                None => e.fail(
                    Status::Invalid,
                    format!("bit mask \"{text}\" is not a number"),
                ),
            },
        }
    }

    /// Value read at an address (equation variables).
    fn read_at(&self, address: u64, bits: Option<u64>, flags: u64) -> Result<f64, String> {
        let num = Num::of(bits, flags)?;
        let off = self.place(address, num.size())?;
        num.read(self.buf, off, flags & LSB_FIRST == 0)
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("no number at {}", hex(address)))
    }

    /// Value of a constant an equation links to, and its name. Computed once:
    /// equations that link to several constants, which link to several others,
    /// would otherwise take a time multiplied at each level (a 6 KB file could
    /// take days). Errors are not kept: the first one ends the equation, so
    /// they cost one chain at most, and "too deeply" depends on the start.
    fn linked_value(&self, uid: u64, depth: usize) -> Result<(f64, String), String> {
        if let Some(known) = self.linked.borrow().get(&uid) {
            return Ok(known.clone());
        }
        if depth > MAX_LINK_DEPTH {
            return Err("equations linked too deeply, or in a loop".to_string());
        }
        let it = self
            .item(uid)
            .ok_or_else(|| format!("linked item {} not found", hex(uid)))?;
        if it.kind != Kind::Constant {
            return Err(format!(
                "linked item \"{}\" is not a constant (links to tables are not supported)",
                it.title
            ));
        }
        let d = it
            .data
            .as_ref()
            .ok_or_else(|| format!("linked constant \"{}\" has no data", it.title))?;
        if let Some(err) = &d.error {
            return Err(format!("linked constant \"{}\": {err}", it.title));
        }
        let address = d
            .address
            .ok_or_else(|| format!("linked constant \"{}\" has no address", it.title))?;
        let raw = self.read_at(address, d.bits, d.flags)?;
        let (conv, _) = self.conversion(it.math.as_ref(), depth)?;
        let v = conv.apply(raw);
        if v.is_finite() {
            let value = (v, it.title.clone());
            self.linked.borrow_mut().insert(uid, value.clone());
            Ok(value)
        } else {
            Err(format!("linked constant \"{}\" has no value", it.title))
        }
    }

    /// Conversion of an equation: its variables other than the item's own
    /// value read now (snapshots, noted), then reduced to factor / offset
    /// when linear in X, else compiled to a program. Err: why it cannot be
    /// applied.
    fn conversion(&self, math: Option<&Math>, depth: usize) -> Result<(Conv, Vec<String>), String> {
        let eq = math.map_or("", |m| m.equation.trim());
        if eq.is_empty() {
            return Ok((Conv::Linear(1.0, 0.0), Vec::new()));
        }
        let tree = expr::parse(eq)?;
        let mut used = Vec::new();
        tree.vars(&mut used);
        let mut values = HashMap::new();
        let mut infos = Vec::new();
        for v in used {
            let decl = math
                .and_then(|m| m.vars.iter().find(|(c, _)| *c == v))
                .map(|(_, s)| s);
            match decl {
                None if v == 'X' => {}
                None => return Err(format!("variable {v} is not defined")),
                Some(VarSrc::Own) => {}
                Some(VarSrc::Address(address, bits, flags)) => {
                    let val = self.read_at(*address, Some(*bits), *flags)?;
                    infos.push(format!(
                        "{v} = {} (read at {} when the XDF was imported)",
                        fmt_num(val),
                        hex(*address)
                    ));
                    values.insert(v, val);
                }
                Some(VarSrc::Link(id)) => {
                    let (val, name) = self.linked_value(*id, depth + 1)?;
                    infos.push(format!(
                        "{v} = {} (value of \"{name}\" when the XDF was imported)",
                        fmt_num(val)
                    ));
                    values.insert(v, val);
                }
                Some(VarSrc::Bad(m)) => return Err(m.clone()),
            }
        }
        let tree = tree.substitute(&values);
        match expr::affine(&tree) {
            Some((f, a)) if f != 0.0 => Ok((Conv::Linear(f, a), infos)),
            _ => Ok((Conv::Program(expr::program(&tree)?), infos)),
        }
    }

    /// Scaling of values (`what` names the axis in notes, "" for the item's
    /// values). An unsupported conversion gives raw values and a note.
    fn scaling(
        &self,
        math: Option<&Math>,
        units: &str,
        decimals: Option<u64>,
        output: Option<u64>,
        e: &mut XdfEntry,
        what: &str,
    ) -> Scaling {
        let equation = math
            .map(|m| one_line(&m.equation, MAX_EQ_LEN))
            .unwrap_or_default();
        if output == Some(4) {
            e.warn(format!(
                "{what}values shown as text in TunerPro: raw values shown"
            ));
            return Scaling::raw(equation, "text output");
        }
        match self.conversion(math, 0) {
            Ok((conv, infos)) => {
                e.notes
                    .extend(infos.into_iter().map(|i| format!("{what}{i}")));
                let identity = matches!(conv, Conv::Linear(f, a) if f == 1.0 && a == 0.0);
                let decimals = if output == Some(2) {
                    0
                } else {
                    decimals.map_or(if identity { 0 } else { 2 }, |d| d.min(6) as u32)
                };
                let (factor, add, program) = match conv {
                    Conv::Linear(f, a) => (f, a, None),
                    Conv::Program(p) => (1.0, 0.0, Some(p)),
                };
                Scaling {
                    factor,
                    add,
                    program,
                    equation,
                    unit: units.to_string(),
                    decimals,
                    hex: output == Some(3),
                    physical: true,
                    unsupported: String::new(),
                }
            }
            Err(reason) => {
                e.warn(format!(
                    "{what}equation \"{equation}\" not supported ({reason}): raw values shown"
                ));
                Scaling::raw(equation, &reason)
            }
        }
    }

    /// Axis of `n` points (`letter` X or Y). None: a single point along it,
    /// no such axis, or one that cannot be read (noted: the table shows
    /// indexes instead).
    fn axis(&self, ax: Option<&Axis>, n: u64, letter: char, e: &mut XdfEntry) -> Option<XdfAxis> {
        let ax = ax.filter(|_| n >= 2)?;
        let what = format!("{letter} axis: ");
        let n = usize::try_from(n).ok()?;
        if n > MAX_AXIS_PTS {
            e.warn(format!("{what}{n} points: not shown"));
            return None;
        }
        if let Some(c) = ax.count
            && c != n as u64
        {
            e.warn(format!("{what}{c} points for {n} values: indexes shown"));
            return None;
        }
        match ax.embed.unwrap_or(0) {
            0 => self.label_axis(ax, n, &what, e),
            1 => self.data_axis(ax, n, &what, e),
            3 => self.linked_axis(ax, n, &what, e),
            2 => {
                e.warn(format!(
                    "{what}normalized link (embedinfo type 2) not supported: indexes shown"
                ));
                None
            }
            t => {
                e.warn(format!(
                    "{what}embedinfo type {t} not supported: indexes shown"
                ));
                None
            }
        }
    }

    /// Static labels: shown as written (numbers also serve as breakpoints).
    fn label_axis(&self, ax: &Axis, n: usize, what: &str, e: &mut XdfEntry) -> Option<XdfAxis> {
        if ax.labels.is_empty() {
            return None;
        }
        let mut slots: Vec<Option<String>> = vec![None; n];
        for (i, v) in &ax.labels {
            if let Some(slot) = usize::try_from(*i).ok().and_then(|i| slots.get_mut(i)) {
                *slot = Some(v.clone());
            }
        }
        let Some(labels) = slots.into_iter().collect::<Option<Vec<String>>>() else {
            e.warn(format!("{what}labels missing: indexes shown"));
            return None;
        };
        let numbers: Option<Vec<f64>> = labels
            .iter()
            .map(|l| l.trim().parse::<f64>().ok().filter(|v| v.is_finite()))
            .collect();
        let raw = numbers.unwrap_or_else(|| (0..n).map(|i| i as f64).collect());
        Some(XdfAxis {
            name: String::new(),
            raw,
            labels,
            scaling: Scaling::identity(&ax.units, 0),
            source: "labels",
            offset: None,
            stride: 0,
            format: "",
            big_endian: false,
            signed: false,
            ordered: None,
        })
    }

    /// Breakpoints read from the BIN at the axis's own address.
    fn data_axis(&self, ax: &Axis, n: usize, what: &str, e: &mut XdfEntry) -> Option<XdfAxis> {
        let Some(d) = ax.data.as_ref() else {
            e.warn(format!("{what}no data location: indexes shown"));
            return None;
        };
        match self.read_vector(d, n, false) {
            Ok(v) => {
                let scaling =
                    self.scaling(ax.math.as_ref(), &ax.units, ax.decimals, ax.output, e, what);
                Some(XdfAxis::read(String::new(), v, scaling, "data"))
            }
            Err(m) => {
                e.warn(format!("{what}{m}: indexes shown"));
                None
            }
        }
    }

    /// Axis linked to another table (embedinfo type 3, "linked, scale"): its
    /// breakpoints are that table's values, with that table's conversion.
    fn linked_axis(&self, ax: &Axis, n: usize, what: &str, e: &mut XdfEntry) -> Option<XdfAxis> {
        let Some(id) = ax.link else {
            e.warn(format!("{what}linked axis without a link: indexes shown"));
            return None;
        };
        let Some(target) = self.item(id) else {
            e.warn(format!(
                "{what}linked table {} not found: indexes shown",
                hex(id)
            ));
            return None;
        };
        let z = if target.kind == Kind::Table {
            target.axes[2].as_ref()
        } else {
            None
        };
        let Some((z, d)) = z.and_then(|z| Some((z, z.data.as_ref()?))) else {
            e.warn(format!(
                "{what}linked item \"{}\" holds no table values: indexes shown",
                target.title
            ));
            return None;
        };
        if d.rows.checked_mul(d.cols) != Some(n as u64) || (d.rows > 1 && d.cols > 1) {
            e.warn(format!(
                "{what}linked table \"{}\" has {} × {} values for {n} points: indexes shown",
                target.title, d.rows, d.cols
            ));
            return None;
        }
        match self.read_vector(d, n, true) {
            Ok(v) => {
                let units = if ax.units.is_empty() {
                    &z.units
                } else {
                    &ax.units
                };
                let decimals = ax.decimals.or(z.decimals);
                let scaling = self.scaling(z.math.as_ref(), units, decimals, z.output, e, what);
                Some(XdfAxis::read(target.title.clone(), v, scaling, "linked"))
            }
            Err(m) => {
                e.warn(format!(
                    "{what}linked table \"{}\": {m}: indexes shown",
                    target.title
                ));
                None
            }
        }
    }

    /// `n` values of a vector, where they are, and whether they are in order
    /// (as the XDF reads them, or read as signed: temperatures below zero
    /// declared unsigned). `table`: a table's values (packed), else axis data.
    fn read_vector(&self, d: &Data, n: usize, table: bool) -> Result<Vector, String> {
        if let Some(err) = &d.error {
            return Err(err.clone());
        }
        let address = d.address.ok_or("no address")?;
        let num = Num::of(d.bits, d.flags)?;
        let step = if table {
            packed(d, num.bits(), d.rows, d.cols, false)?;
            num.size()
        } else {
            vector_step(d, num.bits())?
        };
        let span = step
            .checked_mul(n.saturating_sub(1))
            .and_then(|s| s.checked_add(num.size()))
            .ok_or("values spread too far")?;
        let off = self.place(address, span)?;
        let big = d.flags & LSB_FIRST == 0;
        let raw: Vec<f64> = (0..n)
            .map(|k| num.read(self.buf, off + k * step, big))
            .collect::<Option<_>>()
            .ok_or("outside the BIN")?;
        if raw.iter().any(|v| !v.is_finite()) {
            return Err("values that are not numbers".to_string());
        }
        let ordered = in_order(&raw)
            || (!num.signed()
                && num != Num::F32
                && in_order(&raw.iter().map(|v| num.as_signed(*v)).collect::<Vec<_>>()));
        Ok(Vector {
            raw,
            ordered,
            offset: off,
            stride: step,
            num,
            big_endian: big,
        })
    }
}

/// Values of a vector read from the BIN, and where they are.
struct Vector {
    raw: Vec<f64>,
    ordered: bool,
    offset: usize,
    stride: usize,
    num: Num,
    big_endian: bool,
}

/// Compares the BIN with what the XDF expects. Addresses inside the file
/// prove little; the breakpoints of axes do: read from the BIN, they are in
/// order when the XDF describes this software.
fn compat(entries: &[XdfEntry], region: Option<u64>, len: usize) -> Compat {
    let mut notes = Vec::new();
    let mut verdict = Verdict::Good;
    if let Some(r) = region {
        if r == len as u64 {
            notes.push(format!("File size as the XDF expects ({})", size_text(r)));
        } else {
            verdict = verdict.max(Verdict::Doubtful);
            notes.push(format!(
                "This XDF was made for a {} file; this one is {}",
                size_text(r),
                size_text(len as u64)
            ));
        }
    }
    let placed = entries.iter().filter(|e| e.address.is_some()).count();
    let outside = entries
        .iter()
        .filter(|e| e.status == Status::Incompatible)
        .count();
    if outside > 0 {
        verdict = verdict.max(if outside * 5 >= placed {
            Verdict::Bad
        } else {
            Verdict::Doubtful
        });
        notes.push(format!(
            "{outside} of {placed} item(s) lie outside this file"
        ));
    }
    let axes: Vec<bool> = entries
        .iter()
        .filter(|e| e.status <= Status::Partial)
        .flat_map(|e| [&e.col_axis, &e.row_axis])
        .flatten()
        .filter(|a| a.raw.len() >= 3)
        .filter_map(|a| a.ordered)
        .collect();
    let checked = axes.len();
    let ordered = axes.iter().filter(|o| **o).count();
    if checked >= 3 {
        let share = ordered as f64 / checked as f64;
        if share < 0.5 {
            verdict = Verdict::Bad;
            notes.push(format!(
                "Only {ordered} of {checked} axes read from this file are in order: this XDF \
                 most likely describes another software version"
            ));
        } else if share < 0.85 {
            verdict = verdict.max(Verdict::Doubtful);
            notes.push(format!(
                "{ordered} of {checked} axes read from this file are in order: check the maps \
                 before trusting them"
            ));
        } else {
            notes.push(format!(
                "{ordered} of {checked} axes read from this file are in order"
            ));
        }
    } else {
        verdict = verdict.max(Verdict::Unknown);
        notes.push(
            "Too few axes to check this XDF against the file: compare a few known maps \
             before trusting it"
                .to_string(),
        );
    }
    Compat {
        verdict,
        notes,
        axes_checked: checked,
        axes_ordered: ordered,
    }
}

/// Imports an XDF (its text, see `decode`) for the BIN `buf`. Never changes
/// `buf`. Err: the file cannot be read as an XDF at all; items that cannot
/// be used are listed with their status and the reason.
pub fn import(text: &str, buf: &[u8]) -> Result<XdfImport, String> {
    check_text(text)?;
    let doc = parse(text)?;
    let h = &doc.header;
    if let Some(err) = &h.base_error {
        return Err(format!("This XDF cannot be placed in the file: {err}"));
    }
    let mut by_uid = HashMap::new();
    for (k, it) in doc.items.iter().enumerate() {
        if let Some(id) = it.uid {
            by_uid.entry(id).or_insert(k);
        }
    }
    let ctx = Ctx {
        buf,
        base: h.base,
        subtract: h.subtract,
        items: &doc.items,
        by_uid,
        linked: RefCell::new(HashMap::new()),
    };
    // CATEGORYMEM numbers categories from 1: N is the CATEGORY of index N - 1.
    let position: HashMap<u64, usize> = h
        .categories
        .iter()
        .enumerate()
        .map(|(k, (index, _))| (*index, k))
        .collect();
    let mut entries: Vec<XdfEntry> = doc
        .items
        .iter()
        .map(|it| {
            let mut cats: Vec<usize> = it
                .categories
                .iter()
                .filter_map(|n| position.get(&n.checked_sub(1)?).copied())
                .collect();
            cats.sort_unstable();
            cats.dedup();
            ctx.entry(it, cats)
        })
        .collect();
    entries.sort_by_cached_key(|e| e.name.to_lowercase());
    let mut counts = Counts::default();
    for e in &entries {
        match e.status {
            Status::Ok => counts.ok += 1,
            Status::Partial => counts.partial += 1,
            Status::Unsupported => counts.unsupported += 1,
            Status::Incompatible => counts.incompatible += 1,
            Status::Invalid => counts.invalid += 1,
        }
    }
    let compat = compat(&entries, h.region_size, buf.len());
    Ok(XdfImport {
        version: doc.version.clone(),
        title: h.title.clone(),
        description: h.description.clone(),
        author: h.author.clone(),
        file_version: h.file_version.clone(),
        base_offset: h.base,
        base_subtract: h.subtract,
        region_size: h.region_size,
        bin_size: buf.len(),
        categories: h.categories.iter().map(|(_, n)| n.clone()).collect(),
        entries,
        counts,
        compat,
        ignored: doc.ignored,
        text: None,
    })
}

// ---------------------------------------------------------------------------
// Equations
// ---------------------------------------------------------------------------

mod expr {
    //! TunerPro conversion equations (MATH equation="..."), parsed into a
    //! tree, never executed as code. Supported: numbers (decimal, 0x hex,
    //! exponents), variables (one letter; X is the item's own raw value), the
    //! operators `+ - * / % & | << >>`, comparisons (`< > <= >= == != =`),
    //! `&&` and `||`, parentheses, signs, and `if(c; a; b)`, `abs(a)`,
    //! `min(a; b)`, `max(a; b)`. The `^` operator is refused: TunerPro
    //! documents it as a bitwise XOR, other tools as a power; guessing would
    //! show wrong values.

    use super::{MAX_EQ_DEPTH, MAX_EQ_LEN, MAX_EQ_TOKENS, MAX_PROGRAM, Op, one_line};
    use std::collections::HashMap;

    #[derive(Debug, Clone, PartialEq)]
    pub(super) enum Expr {
        Num(f64),
        Var(char),
        Neg(Box<Expr>),
        Bin(&'static str, Box<Expr>, Box<Expr>),
        Call(&'static str, Vec<Expr>),
    }

    #[derive(Debug, Clone, PartialEq)]
    enum Tok {
        Num(f64),
        Name(String),
        Op(&'static str),
        Open,
        Close,
        Sep,
    }

    /// Two-character operators, looked for before the one-character ones.
    const OPS2: [&str; 8] = ["<<", ">>", "<=", ">=", "==", "!=", "&&", "||"];
    const OPS1: [&str; 9] = ["+", "-", "*", "/", "%", "&", "|", "<", ">"];
    /// Binary operators by precedence, lowest first.
    const LEVELS: [&[&str]; 9] = [
        &["||"],
        &["&&"],
        &["|"],
        &["&"],
        &["==", "!="],
        &["<", ">", "<=", ">="],
        &["<<", ">>"],
        &["+", "-"],
        &["*", "/", "%"],
    ];
    const BINARY: [&str; 17] = [
        "+", "-", "*", "/", "%", "&", "|", "<<", ">>", "<", ">", "<=", ">=", "==", "!=", "&&", "||",
    ];

    /// Number starting at byte `i`: decimal (fraction, exponent) or 0x hex.
    fn number(s: &str, i: usize) -> Result<(f64, usize), String> {
        let b = s.as_bytes();
        if b.get(i) == Some(&b'0') && matches!(b.get(i + 1), Some(b'x' | b'X')) {
            let mut j = i + 2;
            while j < b.len() && b[j].is_ascii_hexdigit() {
                j += 1;
            }
            let v = u64::from_str_radix(s.get(i + 2..j).unwrap_or(""), 16)
                .map_err(|_| "bad hexadecimal number".to_string())?;
            return Ok((v as f64, j));
        }
        let mut j = i;
        while j < b.len() && (b[j].is_ascii_digit() || b[j] == b'.') {
            j += 1;
        }
        if j < b.len() && (b[j] == b'e' || b[j] == b'E') {
            let mut k = j + 1;
            if k < b.len() && (b[k] == b'+' || b[k] == b'-') {
                k += 1;
            }
            if k < b.len() && b[k].is_ascii_digit() {
                while k < b.len() && b[k].is_ascii_digit() {
                    k += 1;
                }
                j = k;
            }
        }
        let text = s.get(i..j).unwrap_or("");
        match text.parse::<f64>() {
            Ok(v) if v.is_finite() => Ok((v, j)),
            _ => Err(format!("bad number \"{text}\"")),
        }
    }

    fn lex(s: &str) -> Result<Vec<Tok>, String> {
        let b = s.as_bytes();
        let mut out = Vec::new();
        let mut i = 0;
        while i < b.len() {
            if out.len() >= MAX_EQ_TOKENS {
                return Err("equation too long".to_string());
            }
            let c = b[i];
            if c.is_ascii_whitespace() {
                i += 1;
                continue;
            }
            if c.is_ascii_digit() || (c == b'.' && b.get(i + 1).is_some_and(u8::is_ascii_digit)) {
                let (v, next) = number(s, i)?;
                out.push(Tok::Num(v));
                i = next;
                continue;
            }
            if c.is_ascii_alphabetic() || c == b'_' {
                let start = i;
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                    i += 1;
                }
                out.push(Tok::Name(s.get(start..i).unwrap_or("").to_string()));
                continue;
            }
            if let Some(op) = OPS2.iter().find(|op| b[i..].starts_with(op.as_bytes())) {
                out.push(Tok::Op(op));
                i += 2;
                continue;
            }
            out.push(match c {
                b'(' => Tok::Open,
                b')' => Tok::Close,
                b';' | b',' => Tok::Sep,
                b'=' => Tok::Op("=="),
                b'^' => {
                    return Err(
                        "the ^ operator is ambiguous (bitwise XOR in TunerPro, a power elsewhere)"
                            .to_string(),
                    );
                }
                _ => match OPS1.iter().find(|op| op.as_bytes().first() == Some(&c)) {
                    Some(op) => Tok::Op(op),
                    None => {
                        let ch = s.get(i..).and_then(|r| r.chars().next()).unwrap_or('?');
                        return Err(format!("character '{ch}' is not supported"));
                    }
                },
            });
            i += 1;
        }
        Ok(out)
    }

    struct Parser {
        toks: Vec<Tok>,
        pos: usize,
        depth: usize,
    }

    impl Parser {
        fn next_op(&self, ops: &[&str]) -> Option<&'static str> {
            match self.toks.get(self.pos) {
                Some(Tok::Op(o)) if ops.contains(o) => Some(o),
                _ => None,
            }
        }

        fn nest(&mut self) -> Result<(), String> {
            self.depth += 1;
            if self.depth > MAX_EQ_DEPTH {
                Err("equation nested too deeply".to_string())
            } else {
                Ok(())
            }
        }

        fn binary(&mut self, level: usize) -> Result<Expr, String> {
            let Some(ops) = LEVELS.get(level) else {
                return self.unary();
            };
            let mut lhs = self.binary(level + 1)?;
            while let Some(op) = self.next_op(ops) {
                self.pos += 1;
                let rhs = self.binary(level + 1)?;
                lhs = Expr::Bin(op, Box::new(lhs), Box::new(rhs));
            }
            Ok(lhs)
        }

        fn unary(&mut self) -> Result<Expr, String> {
            let Some(sign) = self.next_op(&["-", "+"]) else {
                return self.primary();
            };
            self.pos += 1;
            self.nest()?;
            let e = self.unary()?;
            self.depth -= 1;
            Ok(if sign == "-" {
                Expr::Neg(Box::new(e))
            } else {
                e
            })
        }

        fn primary(&mut self) -> Result<Expr, String> {
            let tok = self
                .toks
                .get(self.pos)
                .cloned()
                .ok_or("the equation ends too early")?;
            self.pos += 1;
            match tok {
                Tok::Num(v) => Ok(Expr::Num(v)),
                Tok::Open => {
                    self.nest()?;
                    let e = self.binary(0)?;
                    self.depth -= 1;
                    if self.toks.get(self.pos) != Some(&Tok::Close) {
                        return Err("missing \")\"".to_string());
                    }
                    self.pos += 1;
                    Ok(e)
                }
                Tok::Name(name) if self.toks.get(self.pos) == Some(&Tok::Open) => {
                    self.pos += 1;
                    self.call(&name)
                }
                Tok::Name(name) => {
                    let mut cs = name.chars();
                    match (cs.next(), cs.next()) {
                        (Some(c), None) if c.is_ascii_alphabetic() => {
                            Ok(Expr::Var(c.to_ascii_uppercase()))
                        }
                        _ => Err(format!("unknown name \"{}\"", one_line(&name, 24))),
                    }
                }
                Tok::Op(o) => Err(format!("unexpected \"{o}\"")),
                Tok::Close => Err("unexpected \")\"".to_string()),
                Tok::Sep => Err("unexpected separator".to_string()),
            }
        }

        fn call(&mut self, name: &str) -> Result<Expr, String> {
            let (f, arity) = match name.to_ascii_lowercase().as_str() {
                "if" => ("if", 3),
                "abs" => ("abs", 1),
                "min" => ("min", 2),
                "max" => ("max", 2),
                _ => {
                    return Err(format!(
                        "function \"{}\" is not supported",
                        one_line(name, 24)
                    ));
                }
            };
            self.nest()?;
            let mut args = Vec::new();
            loop {
                args.push(self.binary(0)?);
                match self.toks.get(self.pos) {
                    Some(Tok::Sep) if args.len() < arity => self.pos += 1,
                    Some(Tok::Close) => {
                        self.pos += 1;
                        break;
                    }
                    _ => return Err(format!("{f}( ) takes {arity} argument(s)")),
                }
            }
            self.depth -= 1;
            if args.len() != arity {
                return Err(format!("{f}( ) takes {arity} argument(s)"));
            }
            Ok(Expr::Call(f, args))
        }
    }

    pub(super) fn parse(s: &str) -> Result<Expr, String> {
        if s.len() > MAX_EQ_LEN {
            return Err("equation too long".to_string());
        }
        let toks = lex(s)?;
        if toks.is_empty() {
            return Err("empty equation".to_string());
        }
        let mut p = Parser {
            toks,
            pos: 0,
            depth: 0,
        };
        let e = p.binary(0)?;
        if p.pos != p.toks.len() {
            return Err("unexpected text after the equation".to_string());
        }
        Ok(e)
    }

    impl Expr {
        /// Variables used (each once).
        pub(super) fn vars(&self, out: &mut Vec<char>) {
            match self {
                Expr::Num(_) => {}
                Expr::Var(c) => {
                    if !out.contains(c) {
                        out.push(*c);
                    }
                }
                Expr::Neg(a) => a.vars(out),
                Expr::Bin(_, a, b) => {
                    a.vars(out);
                    b.vars(out);
                }
                Expr::Call(_, args) => args.iter().for_each(|a| a.vars(out)),
            }
        }

        /// Variables with a known value replaced by it; the others are the
        /// item's own value (X).
        pub(super) fn substitute(&self, values: &HashMap<char, f64>) -> Expr {
            match self {
                Expr::Num(v) => Expr::Num(*v),
                Expr::Var(c) => values.get(c).map_or(Expr::Var('X'), |v| Expr::Num(*v)),
                Expr::Neg(a) => Expr::Neg(Box::new(a.substitute(values))),
                Expr::Bin(op, a, b) => Expr::Bin(
                    op,
                    Box::new(a.substitute(values)),
                    Box::new(b.substitute(values)),
                ),
                Expr::Call(f, args) => {
                    Expr::Call(f, args.iter().map(|a| a.substitute(values)).collect())
                }
            }
        }
    }

    /// (a, b) when the expression is a·X + b (finite), else None.
    pub(super) fn affine(e: &Expr) -> Option<(f64, f64)> {
        let r = match e {
            Expr::Num(v) => (0.0, *v),
            Expr::Var(_) => (1.0, 0.0),
            Expr::Neg(a) => {
                let (p, q) = affine(a)?;
                (-p, -q)
            }
            Expr::Bin(op, a, b) => {
                let (p1, q1) = affine(a)?;
                let (p2, q2) = affine(b)?;
                match *op {
                    "+" => (p1 + p2, q1 + q2),
                    "-" => (p1 - p2, q1 - q2),
                    "*" if p1 == 0.0 => (q1 * p2, q1 * q2),
                    "*" if p2 == 0.0 => (p1 * q2, q1 * q2),
                    "/" if p2 == 0.0 && q2 != 0.0 => (p1 / q2, q1 / q2),
                    _ if p1 == 0.0 && p2 == 0.0 => (0.0, binary(op, q1, q2)),
                    _ => return None,
                }
            }
            Expr::Call(f, args) => {
                let consts: Option<Vec<f64>> = args
                    .iter()
                    .map(|a| affine(a).filter(|(p, _)| *p == 0.0).map(|(_, q)| q))
                    .collect();
                (0.0, call(f, &consts?))
            }
        };
        (r.0.is_finite() && r.1.is_finite()).then_some(r)
    }

    fn emit(e: &Expr, out: &mut Vec<Op>) {
        match e {
            Expr::Num(v) => out.push(Op::Num(*v)),
            Expr::Var(_) => out.push(Op::Code("x")),
            Expr::Neg(a) => {
                emit(a, out);
                out.push(Op::Code("neg"));
            }
            Expr::Bin(op, a, b) => {
                emit(a, out);
                emit(b, out);
                out.push(Op::Code(op));
            }
            Expr::Call(f, args) => {
                for a in args {
                    emit(a, out);
                }
                out.push(Op::Code(f));
            }
        }
    }

    /// Stack program of the expression (see `eval`).
    pub(super) fn program(e: &Expr) -> Result<Vec<Op>, String> {
        let mut out = Vec::new();
        emit(e, &mut out);
        if out.len() > MAX_PROGRAM {
            return Err("equation too long".to_string());
        }
        Ok(out)
    }

    fn arity(code: &str) -> usize {
        match code {
            "neg" | "abs" => 1,
            "min" | "max" => 2,
            "if" => 3,
            c if BINARY.contains(&c) => 2,
            _ => 0,
        }
    }

    /// Operand of a bitwise operation: a whole number, 0..=2^53 (exact).
    fn whole(v: f64) -> Option<u64> {
        (v.fract() == 0.0 && (0.0..=9_007_199_254_740_992.0).contains(&v)).then_some(v as u64)
    }

    fn truth(b: bool) -> f64 {
        if b { 1.0 } else { 0.0 }
    }

    /// Binary operation. Bitwise operations need whole, non-negative
    /// operands (NaN otherwise: the sign extension is not known).
    pub(super) fn binary(op: &str, a: f64, b: f64) -> f64 {
        if a.is_nan() || b.is_nan() {
            return f64::NAN;
        }
        match op {
            "+" => a + b,
            "-" => a - b,
            "*" => a * b,
            "/" => a / b,
            "%" => a % b,
            "&" | "|" => match (whole(a), whole(b)) {
                (Some(x), Some(y)) => (if op == "&" { x & y } else { x | y }) as f64,
                _ => f64::NAN,
            },
            "<<" | ">>" => match (whole(a), whole(b).filter(|n| *n < 64)) {
                (Some(x), Some(n)) if op == "<<" => x as f64 * 2f64.powi(n as i32),
                (Some(x), Some(n)) => (x >> n) as f64,
                _ => f64::NAN,
            },
            "<" => truth(a < b),
            ">" => truth(a > b),
            "<=" => truth(a <= b),
            ">=" => truth(a >= b),
            "==" => truth(a == b),
            "!=" => truth(a != b),
            "&&" => truth(a != 0.0 && b != 0.0),
            "||" => truth(a != 0.0 || b != 0.0),
            _ => f64::NAN,
        }
    }

    pub(super) fn call(f: &str, args: &[f64]) -> f64 {
        if args.iter().any(|v| v.is_nan()) {
            return f64::NAN;
        }
        match (f, args) {
            ("neg", [a]) => -a,
            ("abs", [a]) => a.abs(),
            ("min", [a, b]) => a.min(*b),
            ("max", [a, b]) => a.max(*b),
            ("if", [c, a, b]) => {
                if *c != 0.0 {
                    *a
                } else {
                    *b
                }
            }
            _ => f64::NAN,
        }
    }

    /// Value of a program for the raw value `x` (NaN: not computable).
    /// Same rules as evalProgram in utils.js, which the UI uses.
    pub(super) fn eval(prog: &[Op], x: f64) -> f64 {
        let mut st: Vec<f64> = Vec::with_capacity(16);
        for op in prog {
            let v = match op {
                Op::Num(v) => *v,
                Op::Code("x") => x,
                Op::Code(code) => {
                    let n = arity(code);
                    if n == 0 || st.len() < n {
                        return f64::NAN;
                    }
                    let args = st.split_off(st.len() - n);
                    match args.as_slice() {
                        [a, b] if BINARY.contains(code) => binary(code, *a, *b),
                        _ => call(code, &args),
                    }
                }
            };
            st.push(v);
        }
        if st.len() == 1 { st[0] } else { f64::NAN }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Manual check on real XDF files: `HEXREGIUS_XDF_PAIRS` lists one file
    /// per line, "xdf <tab> bin" (bin optional: without it, an empty BIN of
    /// the XDF's REGION size); prints the import report. With
    /// `HEXREGIUS_XDF_JSON=<dir>`, also writes each result as the UI receives
    /// it (`<xdf name>.json`).
    /// `HEXREGIUS_XDF_PAIRS=pairs.tsv cargo test real_xdf_pairs -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_xdf_pairs() {
        let json_dir = std::env::var("HEXREGIUS_XDF_JSON").ok();
        let list = std::env::var("HEXREGIUS_XDF_PAIRS").expect("set HEXREGIUS_XDF_PAIRS");
        for line in std::fs::read_to_string(list).unwrap().lines() {
            let f: Vec<&str> = line.split('\t').collect();
            let Ok(raw) = std::fs::read(f[0]) else {
                eprintln!("ERR\tcannot read\t{}", f[0]);
                continue;
            };
            let t = std::time::Instant::now();
            let text = match decode(raw) {
                Ok(t) => t,
                Err(e) => {
                    eprintln!("ERR\t{e}\t{}", f[0]);
                    continue;
                }
            };
            let mut buf = f
                .get(1)
                .and_then(|p| std::fs::read(p).ok())
                .unwrap_or_default();
            if buf.is_empty() {
                let size = parse(&text)
                    .ok()
                    .and_then(|d| d.header.region_size)
                    .unwrap_or(0x10_0000);
                buf = vec![0u8; size.min(64 << 20) as usize];
            }
            match import(&text, &buf) {
                Ok(r) => {
                    if let Some(dir) = &json_dir {
                        let name = std::path::Path::new(f[0])
                            .file_name()
                            .map(|n| n.to_string_lossy().into_owned())
                            .unwrap_or_default();
                        let out = std::path::Path::new(dir).join(format!("{name}.json"));
                        std::fs::write(out, serde_json::to_string(&r).unwrap()).unwrap();
                    }
                    let c = &r.counts;
                    eprintln!(
                        "OK\t{}\tv{}\t{} items: {} ok, {} partial, {} unsupported, {} \
                         incompatible, {} invalid\t{:?} {:?}\t{:?}",
                        f[0],
                        r.version,
                        r.entries.len(),
                        c.ok,
                        c.partial,
                        c.unsupported,
                        c.incompatible,
                        c.invalid,
                        r.compat.verdict,
                        r.compat.notes,
                        t.elapsed()
                    );
                    let mut reasons: HashMap<String, usize> = HashMap::new();
                    for e in &r.entries {
                        for n in &e.notes {
                            let key: String = n.chars().take(60).collect();
                            *reasons.entry(key).or_default() += 1;
                        }
                    }
                    let mut reasons: Vec<_> = reasons.into_iter().collect();
                    reasons.sort_by_key(|r| std::cmp::Reverse(r.1));
                    for (n, k) in reasons.iter().take(12) {
                        eprintln!("\t{k:5}  {n}");
                    }
                }
                Err(e) => eprintln!("ERR\t{e}\t{}", f[0]),
            }
        }
    }

    // -- Fixtures ----------------------------------------------------------

    fn xdf(header: &str, body: &str) -> String {
        format!(
            "<!-- Written by a test -->\n<XDFFORMAT version=\"1.70\">\n<XDFHEADER>\n\
             <deftitle>Test</deftitle>\n<description>Line 1&#013;&#010;Line 2</description>\n\
             {header}\n<CATEGORY index=\"0x0\" name=\"Fuel\" />\n\
             <CATEGORY index=\"0x1\" name=\"&#x00DC;ber &amp; more\" />\n</XDFHEADER>\n\
             {body}\n</XDFFORMAT>\n"
        )
    }

    fn put16le(b: &mut [u8], off: usize, values: &[u16]) {
        for (k, v) in values.iter().enumerate() {
            b[off + 2 * k..off + 2 * k + 2].copy_from_slice(&v.to_le_bytes());
        }
    }

    fn bin() -> Vec<u8> {
        let mut b = vec![0u8; 0x200];
        put16le(&mut b, 0x40, &[1000, 2000, 3000]);
        put16le(&mut b, 0x100, &[1, 2, 3, 0xFFFF, 5, 6]);
        put16le(&mut b, 0x50, &[0x0100]);
        b[0x60] = 0x05;
        b[0x70] = 3;
        b
    }

    const MAP: &str = r#"
<XDFTABLE uniqueid="0x10" flags="0x30">
  <title>Ignition map</title>
  <description>Timing&#013;&#010;base</description>
  <CATEGORYMEM index="0" category="2" />
  <XDFAXIS id="x" uniqueid="0x0">
    <EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x40" mmedelementsizebits="16" mmedmajorstridebits="16" mmedminorstridebits="0" />
    <units>rpm</units><indexcount>3</indexcount><decimalpl>0</decimalpl>
    <embedinfo type="1" />
    <MATH equation="X/4"><VAR id="X" /></MATH>
  </XDFAXIS>
  <XDFAXIS id="y" uniqueid="0x0">
    <EMBEDDEDDATA mmedelementsizebits="16" mmedmajorstridebits="-32" />
    <units>load</units><indexcount>2</indexcount>
    <LABEL index="0" value="Low" /><LABEL index="1" value="High" />
    <MATH equation="X"><VAR id="X" /></MATH>
  </XDFAXIS>
  <XDFAXIS id="z">
    <EMBEDDEDDATA mmedtypeflags="0x03" mmedaddress="0x100" mmedelementsizebits="16" mmedrowcount="2" mmedcolcount="3" mmedmajorstridebits="0" mmedminorstridebits="0" />
    <units>°</units><decimalpl>1</decimalpl><outputtype>1</outputtype>
    <MATH equation="(X*2+40)*5/9-40"><VAR id="X" /></MATH>
  </XDFAXIS>
</XDFTABLE>"#;

    const CONSTANT: &str = r#"
<XDFCONSTANT uniqueid="0x20">
  <title>Injector</title>
  <CATEGORYMEM index="0" category="1" />
  <EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x50" mmedelementsizebits="16" />
  <units>s</units><decimalpl>3</decimalpl>
  <MATH equation="655.36 / X"><VAR id="X" /></MATH>
</XDFCONSTANT>"#;

    const FLAG: &str = r#"
<XDFFLAG uniqueid="0x30">
  <title>Switch</title>
  <EMBEDDEDDATA mmedaddress="0x60" mmedelementsizebits="8" />
  <mask>0x04</mask>
</XDFFLAG>"#;

    fn get<'a>(r: &'a XdfImport, name: &str) -> &'a XdfEntry {
        r.entries.iter().find(|e| e.name == name).unwrap()
    }

    fn close_to(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    /// The one item of `body` imported with `header`.
    fn one(header: &str, body: &str, buf: &[u8]) -> XdfEntry {
        let r = import(&xdf(header, body), buf).unwrap();
        assert_eq!(r.entries.len(), 1, "{:?}", r.entries);
        r.entries.into_iter().next().unwrap()
    }

    fn table(z: &str, axes: &str) -> String {
        format!(
            "<XDFTABLE uniqueid=\"0x1\"><title>T</title>{axes}<XDFAXIS id=\"z\">{z}</XDFAXIS></XDFTABLE>"
        )
    }

    // -- Import ------------------------------------------------------------

    #[test]
    fn tables_constants_and_flags_are_placed() {
        let buf = bin();
        let before = buf.clone();
        let r = import(
            &xdf(
                "<BASEOFFSET offset=\"0\" subtract=\"0\" />",
                &format!("{MAP}{CONSTANT}{FLAG}"),
            ),
            &buf,
        )
        .unwrap();
        assert_eq!(buf, before, "the BIN is never changed");
        assert_eq!(r.version, "1.70");
        assert_eq!(r.title, "Test");
        assert_eq!(r.description, "Line 1\nLine 2");
        assert_eq!(r.categories, ["Fuel", "Über & more"]);
        assert_eq!(r.counts.ok, 3, "{:?}", r.entries);

        let m = get(&r, "Ignition map");
        assert_eq!(m.kind, EntryKind::Map);
        assert_eq!(m.status, Status::Ok, "{:?}", m.notes);
        assert_eq!(m.description, "Timing\nbase");
        assert_eq!(m.categories, [1]);
        assert_eq!((m.offset, m.cols, m.rows, m.size), (Some(0x100), 3, 2, 12));
        assert_eq!((m.format, m.big_endian, m.signed), ("16-bit", false, true));
        // (X*2+40)*5/9-40 = X·10/9 + 200/9 - 40.
        assert!(close_to(m.scaling.factor, 10.0 / 9.0));
        assert!(close_to(m.scaling.add, 200.0 / 9.0 - 40.0));
        assert!(m.scaling.program.is_none() && m.scaling.physical);
        assert_eq!((m.scaling.unit.as_str(), m.scaling.decimals), ("°", 1));
        let x = m.col_axis.as_ref().unwrap();
        assert_eq!(
            (x.raw.as_slice(), x.source),
            (&[1000.0, 2000.0, 3000.0][..], "data")
        );
        assert!(close_to(x.scaling.factor, 0.25));
        assert_eq!(x.scaling.unit, "rpm");
        // Where the breakpoints are: the views read them again after an edit.
        assert_eq!(
            (x.offset, x.stride, x.format, x.big_endian, x.signed),
            (Some(0x40), 2, "16-bit", false, false)
        );
        let y = m.row_axis.as_ref().unwrap();
        assert_eq!(
            (y.labels.as_slice(), y.source),
            (&["Low".to_string(), "High".to_string()][..], "labels")
        );
        assert_eq!(y.raw, [0.0, 1.0]);
        assert_eq!(
            (y.offset, y.format),
            (None, ""),
            "labels are not in the BIN"
        );

        let c = get(&r, "Injector");
        assert_eq!(
            (c.kind, c.offset, c.format),
            (EntryKind::Value, Some(0x50), "16-bit")
        );
        let p = c.scaling.program.as_ref().unwrap();
        assert_eq!(p, &[Op::Num(655.36), Op::Code("x"), Op::Code("/")]);
        assert!(close_to(expr::eval(p, 256.0), 2.56));
        assert_eq!(c.categories, [0]);

        let f = get(&r, "Switch");
        assert_eq!(
            (f.kind, f.offset, f.mask),
            (EntryKind::Flag, Some(0x60), Some(4))
        );
    }

    #[test]
    fn data_stored_by_column_is_shown_transposed() {
        let z = r#"<EMBEDDEDDATA mmedtypeflags="0x04" mmedaddress="0x100" mmedelementsizebits="8" mmedrowcount="2" mmedcolcount="3" />"#;
        let axes = r#"<XDFAXIS id="x"><indexcount>3</indexcount><LABEL index="0" value="1"/><LABEL index="1" value="2"/><LABEL index="2" value="3"/></XDFAXIS>
                      <XDFAXIS id="y"><indexcount>2</indexcount><LABEL index="0" value="10"/><LABEL index="1" value="20"/></XDFAXIS>"#;
        let e = one("", &table(z, axes), &bin());
        assert_eq!((e.cols, e.rows, e.kind), (2, 3, EntryKind::Map));
        assert_eq!(e.col_axis.unwrap().raw, [10.0, 20.0], "Y along the columns");
        assert_eq!(e.row_axis.unwrap().raw, [1.0, 2.0, 3.0], "X along the rows");
    }

    #[test]
    fn a_single_column_is_a_curve() {
        let z = r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedrowcount="4" />"#;
        let axes = r#"<XDFAXIS id="y"><indexcount>4</indexcount><LABEL index="0" value="a"/><LABEL index="1" value="b"/><LABEL index="2" value="c"/><LABEL index="3" value="d"/></XDFAXIS>"#;
        let e = one("", &table(z, axes), &bin());
        assert_eq!((e.cols, e.rows, e.kind), (4, 1, EntryKind::Curve));
        assert_eq!(e.col_axis.unwrap().labels, ["a", "b", "c", "d"]);
        assert!(e.row_axis.is_none());
        let v = one(
            "",
            &table(
                r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" />"#,
                "",
            ),
            &bin(),
        );
        assert_eq!((v.cols, v.rows, v.kind), (1, 1, EntryKind::Value));
    }

    #[test]
    fn base_offsets_are_applied() {
        let body = table(
            r#"<EMBEDDEDDATA mmedaddress="0x1100" mmedelementsizebits="8" />"#,
            "",
        );
        let e = one(
            "<BASEOFFSET offset=\"0x1000\" subtract=\"1\" />",
            &body,
            &bin(),
        );
        assert_eq!(e.offset, Some(0x100));
        let e = one("<baseoffset>-4096</baseoffset>", &body, &bin());
        assert_eq!(e.offset, Some(0x100));
        let body = table(
            r#"<EMBEDDEDDATA mmedaddress="0xF0" mmedelementsizebits="8" />"#,
            "",
        );
        let e = one(
            "<BASEOFFSET offset=\"0x10\" subtract=\"0\" />",
            &body,
            &bin(),
        );
        assert_eq!(e.offset, Some(0x100));
        // Below the base, or past the end of the address space: not placed.
        let e = one(
            "<BASEOFFSET offset=\"0x1000\" subtract=\"1\" />",
            &body,
            &bin(),
        );
        assert_eq!((e.status, e.offset), (Status::Incompatible, None));
        let e = one(
            "<BASEOFFSET offset=\"0xFFFFFFFFFFFFFFFF\" subtract=\"0\" />",
            &body,
            &bin(),
        );
        assert_eq!((e.status, e.offset), (Status::Incompatible, None));
        assert!(import(&xdf("<baseoffset>zz</baseoffset>", &body), &bin()).is_err());
    }

    #[test]
    fn values_outside_the_bin_are_incompatible() {
        let z = r#"<EMBEDDEDDATA mmedaddress="0x1FE" mmedelementsizebits="16" mmedrowcount="2" mmedcolcount="2" />"#;
        let e = one("", &table(z, ""), &bin());
        assert_eq!(e.status, Status::Incompatible, "{:?}", e.notes);
        assert_eq!(
            e.offset,
            Some(0x1FE),
            "the start can still be shown in the hex"
        );
        let z = r#"<EMBEDDEDDATA mmedaddress="0xFFFFFFFFFFFFFFFF" mmedelementsizebits="32" mmedrowcount="65536" mmedcolcount="1" />"#;
        let e = one(
            "<BASEOFFSET offset=\"0x10\" subtract=\"0\" />",
            &table(z, ""),
            &bin(),
        );
        assert_eq!(e.status, Status::Incompatible);
        let e = one(
            "",
            &table(r#"<EMBEDDEDDATA mmedelementsizebits="8" />"#, ""),
            &bin(),
        );
        assert_eq!(e.status, Status::Invalid, "no address");
        let e = one(
            "",
            &table(
                r#"<EMBEDDEDDATA mmedaddress="0xZZ" mmedelementsizebits="8" />"#,
                "",
            ),
            &bin(),
        );
        assert_eq!(e.status, Status::Invalid);
        let z = r#"<EMBEDDEDDATA mmedaddress="0x10" mmedelementsizebits="8" mmedrowcount="0" />"#;
        assert_eq!(one("", &table(z, ""), &bin()).status, Status::Invalid);
        let z = r#"<EMBEDDEDDATA mmedaddress="0x10" mmedelementsizebits="8" mmedrowcount="1000" mmedcolcount="1000" />"#;
        assert_eq!(one("", &table(z, ""), &bin()).status, Status::Unsupported);
    }

    #[test]
    fn number_formats_are_read() {
        let mut buf = bin();
        buf[0x180..0x184].copy_from_slice(&1.5f32.to_be_bytes());
        let z = r#"<EMBEDDEDDATA mmedtypeflags="0x10000" mmedaddress="0x180" mmedelementsizebits="32" />"#;
        let e = one("", &table(z, ""), &buf);
        assert_eq!(
            (e.status, e.format, e.big_endian),
            (Status::Ok, "float", true)
        );
        for (bits, flags, status) in [
            ("64", "0x10000", Status::Unsupported),
            ("24", "0x0", Status::Unsupported),
            ("16", "0x10000", Status::Unsupported),
        ] {
            let z = format!(
                r#"<EMBEDDEDDATA mmedtypeflags="{flags}" mmedaddress="0x10" mmedelementsizebits="{bits}" />"#
            );
            assert_eq!(
                one("", &table(&z, ""), &buf).status,
                status,
                "{bits} {flags}"
            );
        }
        let e = one(
            "",
            &table(r#"<EMBEDDEDDATA mmedaddress="0x10" />"#, ""),
            &buf,
        );
        assert_eq!(e.status, Status::Unsupported, "no element size");
        // Absent flags: unsigned, MSB first (TunerPro writes only non-zero flags).
        let z = r#"<EMBEDDEDDATA mmedaddress="0x10" mmedelementsizebits="16" />"#;
        let e = one(
            "<DEFAULTS datasizeinbits=\"8\" lsbfirst=\"1\" />",
            &table(z, ""),
            &buf,
        );
        assert_eq!((e.big_endian, e.signed), (true, false));
        // Unknown flags: shown, with a warning.
        let z =
            r#"<EMBEDDEDDATA mmedtypeflags="0x80" mmedaddress="0x10" mmedelementsizebits="8" />"#;
        assert_eq!(one("", &table(z, ""), &buf).status, Status::Partial);
        // Values read with each type.
        assert_eq!(Num::I16.read(&[0xFF, 0xFE], 0, true), Some(-2.0));
        assert_eq!(Num::I16.read(&[0xFF, 0xFE], 0, false), Some(-257.0));
        assert_eq!(Num::U32.read(&[1, 0, 0, 0], 0, false), Some(1.0));
        assert_eq!(Num::I8.read(&[0x80], 0, true), Some(-128.0));
        assert_eq!(Num::U16.read(&[1], 0, true), None);
        assert_eq!(Num::U16.read(&[1, 2], usize::MAX, true), None);
    }

    #[test]
    fn strided_layouts_are_refused() {
        for (major, minor) in [("-16", "0"), ("32", "0"), ("0", "16"), ("8", "8")] {
            let z = format!(
                r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedrowcount="2" mmedcolcount="3" mmedmajorstridebits="{major}" mmedminorstridebits="{minor}" />"#
            );
            let e = one("", &table(&z, ""), &bin());
            assert_eq!(e.status, Status::Unsupported, "{major} {minor}");
        }
        // Packed strides written out: accepted.
        let z = r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedrowcount="2" mmedcolcount="3" mmedmajorstridebits="24" mmedminorstridebits="8" />"#;
        assert_eq!(one("", &table(z, ""), &bin()).status, Status::Ok);
        // An axis stored backwards: the table is shown with indexes.
        let axes = r#"<XDFAXIS id="x"><EMBEDDEDDATA mmedaddress="0x40" mmedelementsizebits="16" mmedmajorstridebits="-16" /><indexcount>3</indexcount><embedinfo type="1" /></XDFAXIS>"#;
        let z = r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedcolcount="3" />"#;
        let e = one("", &table(z, axes), &bin());
        assert_eq!(e.status, Status::Partial);
        assert!(e.col_axis.is_none());
        // Interleaved axis values (every other word): read.
        let axes = r#"<XDFAXIS id="x"><EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x40" mmedelementsizebits="16" mmedmajorstridebits="32" /><indexcount>2</indexcount><embedinfo type="1" /></XDFAXIS>"#;
        let z = r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedcolcount="2" />"#;
        let e = one("", &table(z, axes), &bin());
        let x = e.col_axis.unwrap();
        assert_eq!(x.raw, [1000.0, 3000.0]);
        assert_eq!((x.offset, x.stride), (Some(0x40), 4));
    }

    #[test]
    fn axes_are_checked() {
        let z = r#"<EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedcolcount="3" />"#;
        // Count that differs from the table.
        let axes = r#"<XDFAXIS id="x"><EMBEDDEDDATA mmedaddress="0x40" mmedelementsizebits="16" /><indexcount>4</indexcount><embedinfo type="1" /></XDFAXIS>"#;
        let e = one("", &table(z, axes), &bin());
        assert_eq!(e.status, Status::Partial);
        assert!(e.col_axis.is_none());
        // Normalized link (type 2): not supported.
        let axes = r#"<XDFAXIS id="x"><indexcount>3</indexcount><embedinfo type="2" linkobjid="0x5" /></XDFAXIS>"#;
        let e = one("", &table(z, axes), &bin());
        assert!(e.notes.iter().any(|n| n.contains("normalized")));
        // Missing labels.
        let axes =
            r#"<XDFAXIS id="x"><indexcount>3</indexcount><LABEL index="0" value="1"/></XDFAXIS>"#;
        assert_eq!(one("", &table(z, axes), &bin()).status, Status::Partial);
        // No axis element: indexes, nothing to report.
        assert_eq!(one("", &table(z, ""), &bin()).status, Status::Ok);
    }

    #[test]
    fn linked_axes_use_the_linked_table() {
        let target = r#"<XDFTABLE uniqueid="0x50"><title>SNM03</title><XDFAXIS id="z">
            <EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x40" mmedelementsizebits="16" mmedcolcount="3" />
            <units>rpm</units><MATH equation="X/4"><VAR id="X"/></MATH></XDFAXIS></XDFTABLE>"#;
        let map = |link: &str| {
            format!(
                r#"<XDFTABLE uniqueid="0x51"><title>Map</title>
                <XDFAXIS id="x"><EMBEDDEDDATA mmedaddress="0x0" mmedelementsizebits="8" /><indexcount>3</indexcount>
                <embedinfo type="3" linkobjid="{link}" /><MATH equation="X"><VAR id="X"/></MATH></XDFAXIS>
                <XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedcolcount="3" /></XDFAXIS></XDFTABLE>"#
            )
        };
        let r = import(&xdf("", &format!("{target}{}", map("0x50"))), &bin()).unwrap();
        let m = get(&r, "Map");
        assert_eq!(m.status, Status::Ok, "{:?}", m.notes);
        let x = m.col_axis.as_ref().unwrap();
        assert_eq!((x.name.as_str(), x.source), ("SNM03", "linked"));
        assert_eq!(x.raw, [1000.0, 2000.0, 3000.0]);
        assert_eq!(
            (x.offset, x.stride, x.format),
            (Some(0x40), 2, "16-bit"),
            "the linked table's values"
        );
        assert!(close_to(x.scaling.factor, 0.25));
        assert_eq!(x.scaling.unit, "rpm");
        // A link to nothing: indexes, noted (never the axis's own address).
        let r = import(&xdf("", &format!("{target}{}", map("0x99"))), &bin()).unwrap();
        let m = get(&r, "Map");
        assert_eq!(m.status, Status::Partial);
        assert!(m.col_axis.is_none());
    }

    #[test]
    fn equation_variables_are_read_at_import() {
        let var = |v: &str| {
            format!(
                r#"<XDFCONSTANT uniqueid="0x60"><title>V</title><EMBEDDEDDATA mmedaddress="0x60" mmedelementsizebits="8" />
                <MATH equation="X*Y"><VAR id="X"/>{v}</MATH></XDFCONSTANT>"#
            )
        };
        let r = import(
            &xdf(
                "",
                &var(r#"<VAR id="Y" type="address" address="0x70" sizeinbits="8"/>"#),
            ),
            &bin(),
        )
        .unwrap();
        let e = get(&r, "V");
        assert_eq!((e.status, e.scaling.factor), (Status::Ok, 3.0));
        assert!(e.notes.iter().any(|n| n.contains("Y = 3")), "{:?}", e.notes);
        // Linked to a constant: its value (655.36 / 256).
        let body = format!(
            "{CONSTANT}{}",
            var(r#"<VAR id="Y" type="link" linkid="0x20"/>"#)
        );
        let r = import(&xdf("", &body), &bin()).unwrap();
        assert!(close_to(get(&r, "V").scaling.factor, 2.56));
        // Linked to a table, to nothing, undefined, outside the BIN: raw values.
        for v in [
            r#"<VAR id="Y" type="link" linkid="0x10"/>"#,
            r#"<VAR id="Y" type="link" linkid="0x77"/>"#,
            r#"<VAR id="Y" type="address" address="0x5000"/>"#,
            r#"<VAR id="Y" type="register"/>"#,
            "",
        ] {
            let r = import(&xdf("", &format!("{MAP}{}", var(v))), &bin()).unwrap();
            let e = get(&r, "V");
            assert_eq!(e.status, Status::Partial, "{v}");
            assert!(!e.scaling.physical);
        }
        // Constants linked in a loop: refused, no endless recursion.
        let looped = r#"
            <XDFCONSTANT uniqueid="0x1"><title>A</title><EMBEDDEDDATA mmedaddress="0x0" mmedelementsizebits="8" />
            <MATH equation="X+Y"><VAR id="X"/><VAR id="Y" type="link" linkid="0x2"/></MATH></XDFCONSTANT>
            <XDFCONSTANT uniqueid="0x2"><title>B</title><EMBEDDEDDATA mmedaddress="0x1" mmedelementsizebits="8" />
            <MATH equation="X+Y"><VAR id="X"/><VAR id="Y" type="link" linkid="0x1"/></MATH></XDFCONSTANT>"#;
        let r = import(&xdf("", looped), &bin()).unwrap();
        assert!(r.entries.iter().all(|e| !e.scaling.physical));
    }

    #[test]
    fn linked_constants_are_computed_once() {
        // 8 levels of 20 constants, each linked to 20 of the next level:
        // 20^7 evaluations without the cache (it would never end).
        let vars: Vec<char> = ('A'..='Z').filter(|c| *c != 'X').take(20).collect();
        let sum: String = vars.iter().map(|c| format!("+{c}")).collect();
        let mut body = String::new();
        for level in 0..8u64 {
            for k in 0..20u64 {
                let uid = 0x100 * (level + 1) + k;
                let (eq, links) = if level == 7 {
                    ("X*0+1".to_string(), String::new())
                } else {
                    let links = (0u64..)
                        .zip(&vars)
                        .map(|(j, c)| {
                            let to = 0x100 * (level + 2) + j;
                            format!(r#"<VAR id="{c}" type="link" linkid="0x{to:X}"/>"#)
                        })
                        .collect();
                    (format!("X*0+(0{sum})/20"), links)
                };
                body.push_str(&format!(
                    r#"<XDFCONSTANT uniqueid="0x{uid:X}"><title>L{level}K{k}</title><EMBEDDEDDATA mmedaddress="0x0" mmedelementsizebits="8" />
                    <MATH equation="{eq}"><VAR id="X"/>{links}</MATH></XDFCONSTANT>"#
                ));
            }
        }
        // A value linked to the first level: 1 all the way up, so factor 2.
        body.push_str(
            r#"<XDFCONSTANT uniqueid="0x1"><title>V</title><EMBEDDEDDATA mmedaddress="0x0" mmedelementsizebits="8" />
            <MATH equation="X*(Y+1)"><VAR id="X"/><VAR id="Y" type="link" linkid="0x100"/></MATH></XDFCONSTANT>"#,
        );
        let r = import(&xdf("", &body), &bin()).unwrap();
        let e = get(&r, "V");
        assert!(e.scaling.physical, "{:?}", e.notes);
        assert!(close_to(e.scaling.factor, 2.0), "{}", e.scaling.factor);
    }

    #[test]
    fn unsupported_items_are_listed() {
        let body = r#"
            <XDFFUNCTION uniqueid="0x1"><title>F</title><XDFAXIS id="x"><EMBEDDEDDATA mmedaddress="0x20" mmedelementsizebits="8" mmedmajorstridebits="-16" /></XDFAXIS></XDFFUNCTION>
            <XDFPATCH uniqueid="0x2"><title>P</title><XDFPATCHENTRY name="e" address="0x30" datasize="0x2" patchdata="0102" basedata="0000" /></XDFPATCH>
            <XDFCHECKSUM uniqueid="0x3"><title>C</title></XDFCHECKSUM>
            <SOMETHING />
            <XDFFLAG uniqueid="0x4"><title>No mask</title><EMBEDDEDDATA mmedaddress="0x60" mmedelementsizebits="8" /></XDFFLAG>
            <XDFFLAG uniqueid="0x5"><title>Wide mask</title><EMBEDDEDDATA mmedaddress="0x60" mmedelementsizebits="8" /><mask>0x100</mask></XDFFLAG>"#;
        let buf = bin();
        let before = buf.clone();
        let r = import(&xdf("", body), &buf).unwrap();
        assert_eq!(buf, before, "patches are never applied");
        assert_eq!(r.ignored, 1);
        assert_eq!(
            (get(&r, "F").kind, get(&r, "F").status, get(&r, "F").offset),
            (EntryKind::Function, Status::Unsupported, Some(0x20))
        );
        assert_eq!(
            (get(&r, "P").kind, get(&r, "P").offset),
            (EntryKind::Patch, Some(0x30))
        );
        assert_eq!(get(&r, "C").kind, EntryKind::Checksum);
        assert_eq!(get(&r, "No mask").status, Status::Invalid);
        assert_eq!(get(&r, "Wide mask").status, Status::Invalid);
        assert_eq!((r.counts.unsupported, r.counts.invalid), (3, 2));
    }

    #[test]
    fn compatibility_is_judged_on_the_axes() {
        // Three maps with an axis at 0x40 (1000, 2000, 3000: in order).
        let maps: String = (0..3)
            .map(|k| {
                format!(
                    r#"<XDFTABLE uniqueid="0x{k}"><title>M{k}</title>
                    <XDFAXIS id="x"><EMBEDDEDDATA mmedtypeflags="0x02" mmedaddress="0x40" mmedelementsizebits="16" /><indexcount>3</indexcount><embedinfo type="1" /></XDFAXIS>
                    <XDFAXIS id="z"><EMBEDDEDDATA mmedaddress="0x100" mmedelementsizebits="8" mmedcolcount="3" /></XDFAXIS></XDFTABLE>"#
                )
            })
            .collect();
        let region = "<REGION type=\"0xFFFFFFFF\" startaddress=\"0x0\" size=\"0x200\" />";
        let r = import(&xdf(region, &maps), &bin()).unwrap();
        assert_eq!(
            (
                r.compat.verdict,
                r.compat.axes_checked,
                r.compat.axes_ordered
            ),
            (Verdict::Good, 3, 3)
        );
        // Another file size: doubtful.
        let r = import(&xdf(&region.replace("0x200", "0x400"), &maps), &bin()).unwrap();
        assert_eq!(r.compat.verdict, Verdict::Doubtful);
        // Axes not in order: another software.
        let mut other = bin();
        put16le(&mut other, 0x40, &[3000, 1000, 2000]);
        let r = import(&xdf(region, &maps), &other).unwrap();
        assert_eq!(r.compat.verdict, Verdict::Bad);
        // Items outside the file.
        let r = import(&xdf(region, &maps), &bin()[..0x60]).unwrap();
        assert_eq!(r.compat.verdict, Verdict::Bad);
        // Nothing to check: unknown, never "good" on addresses alone.
        let r = import(&xdf("", CONSTANT), &bin()).unwrap();
        assert_eq!(r.compat.verdict, Verdict::Unknown);
        // Signed axis declared unsigned still counts as in order.
        assert!(in_order(&[-40.0, 0.0, 80.0]));
        assert!(!in_order(&[5.0, 5.0, 5.0]));
    }

    // -- Malformed and hostile files ----------------------------------------

    #[test]
    fn malformed_xml_is_refused() {
        for bad in [
            "<XDFFORMAT><XDFTABLE></XDFFORMAT>",
            "<XDFFORMAT><XDFTABLE><title>A",
            "<XDFFORMAT version=\"1.80\">",
            "<root/>",
            "<XDFFORMAT/><XDFFORMAT/>",
            "<XDFFORMAT><XDFTABLE a=\"1\" a=\"2\"/></XDFFORMAT>",
            "<XDFFORMAT><XDFTABLE><title>&foo;</title></XDFTABLE></XDFFORMAT>",
            "<XDFFORMAT><XDFTABLE><title>&#0;</title></XDFTABLE></XDFFORMAT>",
            "<!DOCTYPE x [<!ENTITY a \"aaaa\">]><XDFFORMAT><XDFTABLE><title>&a;</title></XDFTABLE></XDFFORMAT>",
            "<!DOCTYPE x SYSTEM \"file:///etc/passwd\"><XDFFORMAT/>",
            "",
            "   ",
            "XDF\n1.110000\n%%HEADER%%",
            "\u{0}\u{1}binary",
            "garbage",
        ] {
            assert!(import(bad, &bin()).is_err(), "{bad:?}");
        }
        // Entities XML defines are read, in text and attributes.
        let ok = "<XDFFORMAT><XDFTABLE><title>a &lt; b &#x41;</title><XDFAXIS id=\"z\"><EMBEDDEDDATA mmedaddress=\"0x0\" mmedelementsizebits=\"8\"/><MATH equation=\"if(X&lt;5;0;X)\"/></XDFAXIS></XDFTABLE></XDFFORMAT>";
        let r = import(ok, &bin()).unwrap();
        assert_eq!(r.entries[0].name, "a < b A");
        assert!(r.entries[0].scaling.program.is_some());
        assert!(import("<XDFFORMAT/>", &bin()).unwrap().entries.is_empty());
    }

    #[test]
    fn limits_are_enforced() {
        let deep = format!(
            "<XDFFORMAT>{}{}</XDFFORMAT>",
            "<a>".repeat(40),
            "</a>".repeat(40)
        );
        assert!(import(&deep, &bin()).unwrap_err().contains("nested"));
        let many = format!(
            "<XDFFORMAT>{}</XDFFORMAT>",
            "<XDFFLAG/>".repeat(MAX_ITEMS + 1)
        );
        assert!(import(&many, &bin()).unwrap_err().contains("items"));
        let wide = format!(
            "<XDFFORMAT><XDFTABLE>{}</XDFTABLE></XDFFORMAT>",
            "<LABEL/>".repeat(MAX_ITEM_ELEMENTS + 1)
        );
        assert!(import(&wide, &bin()).unwrap_err().contains("elements"));
        let attrs: String = (0..=MAX_ATTRS).map(|k| format!(" a{k}=\"1\"")).collect();
        assert!(
            import(
                &format!("<XDFFORMAT><XDFTABLE{attrs}/></XDFFORMAT>"),
                &bin()
            )
            .is_err()
        );
        // A long description is cut, not refused.
        let long = format!(
            "<XDFFORMAT><XDFTABLE><title>T</title><description>{}</description></XDFTABLE></XDFFORMAT>",
            "é".repeat(MAX_TEXT)
        );
        let r = import(&long, &bin()).unwrap();
        assert!(r.entries[0].description.len() <= MAX_DESCRIPTION);
        assert!(decode(vec![b' '; MAX_XDF_BYTES + 1]).is_err());
    }

    #[test]
    fn broken_files_never_panic() {
        let full = xdf(
            "<BASEOFFSET offset=\"0\" subtract=\"0\" />",
            &format!("{MAP}{CONSTANT}{FLAG}"),
        );
        let bytes = full.as_bytes();
        // Every cut of the file, and bytes replaced here and there.
        for end in 0..bytes.len() {
            let _ = import(&String::from_utf8_lossy(&bytes[..end]), &bin());
        }
        for (k, c) in b"<>\"&0-/x".iter().cycle().enumerate().take(600) {
            let mut b = bytes.to_vec();
            let at = (k * 7919) % b.len();
            b[at] = *c;
            let _ = import(&String::from_utf8_lossy(&b), &bin());
            let _ = import(&String::from_utf8_lossy(&b), &[]);
        }
    }

    #[test]
    fn text_is_decoded() {
        // Windows-1252 (no declaration, not UTF-8): ü and €.
        let mut b = b"<XDFFORMAT><XDFTABLE><title>F".to_vec();
        b.extend([0xFC, b'r', b' ', 0x80]);
        b.extend(b"</title></XDFTABLE></XDFFORMAT>");
        let t = decode(b).unwrap();
        assert_eq!(import(&t, &bin()).unwrap().entries[0].name, "Für €");
        // UTF-8 with BOM, UTF-16 LE / BE with BOM.
        let src = "<XDFFORMAT><XDFTABLE><title>Ä</title></XDFTABLE></XDFFORMAT>";
        let mut b = vec![0xEF, 0xBB, 0xBF];
        b.extend(src.as_bytes());
        assert_eq!(decode(b).unwrap(), src);
        let mut le = vec![0xFF, 0xFE];
        le.extend(src.encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(decode(le).unwrap(), src);
        let mut be = vec![0xFE, 0xFF];
        be.extend(src.encode_utf16().flat_map(u16::to_be_bytes));
        assert_eq!(decode(be).unwrap(), src);
        assert!(decode(vec![0xFF, 0xFE, 0x41]).is_err(), "odd UTF-16 length");
        assert!(
            decode(b"XDF\r\n1.110000\r\n".to_vec())
                .unwrap_err()
                .contains("old text format")
        );
        assert!(
            decode(vec![0x13, 0x00, 0x8F, 0xA2])
                .unwrap_err()
                .contains("Protected")
        );
    }

    // -- Equations ---------------------------------------------------------

    fn linear(eq: &str) -> Option<(f64, f64)> {
        expr::affine(&expr::parse(eq).unwrap().substitute(&HashMap::new()))
    }

    fn value(eq: &str, x: f64) -> f64 {
        let tree = expr::parse(eq).unwrap().substitute(&HashMap::new());
        expr::eval(&expr::program(&tree).unwrap(), x)
    }

    #[test]
    fn linear_equations_become_factor_and_offset() {
        for (eq, f, a) in [
            ("X", 1.0, 0.0),
            ("x", 1.0, 0.0),
            ("32.000000 * X", 32.0, 0.0),
            ("6.000000 * X+ -204.000000", 6.0, -204.0),
            ("X/4", 0.25, 0.0),
            ("(X*-0.351563)+78", -0.351563, 78.0),
            ("14.64 - (X/128*14.64)", -14.64 / 128.0, 14.64),
            ("-X", -1.0, 0.0),
            ("+X - -2", 1.0, 2.0),
            ("1e3*X", 1000.0, 0.0),
            ("0x10*X + 0x0A", 16.0, 10.0),
            ("X*(7%4)", 3.0, 0.0),
            (".5*X", 0.5, 0.0),
        ] {
            let (pf, pa) = linear(eq).unwrap_or_else(|| panic!("{eq}"));
            assert!(close_to(pf, f) && close_to(pa, a), "{eq}: {pf} {pa}");
        }
    }

    #[test]
    fn other_equations_become_programs() {
        assert!(linear("15000000/X").is_none());
        assert!(close_to(value("15000000/X", 3000.0), 5000.0));
        assert!(close_to(value("655.36 / X", 256.0), 2.56));
        assert!(linear("X*X").is_none());
        assert_eq!(value("X*X", 3.0), 9.0);
        assert!(linear("X*(2+3)%4").is_none());
        assert_eq!(value("X*(2+3)%4", 3.0), 3.0);
        assert_eq!(value("if(X>127;X-256;X)", 200.0), -56.0);
        assert_eq!(value("if(X>127, X-256, X)", 100.0), 100.0);
        assert_eq!(value("X & 0x7F", 255.0), 127.0);
        assert_eq!(value("X | 1", 4.0), 5.0);
        assert_eq!(value("X >> 4", 80.0), 5.0);
        assert_eq!(value("X << 2", 3.0), 12.0);
        assert!(value("X & 1", 1.5).is_nan(), "bitwise on a fraction");
        assert!(value("X & 1", -1.0).is_nan(), "bitwise on a negative value");
        assert_eq!(value("abs(X-10)", 4.0), 6.0);
        assert_eq!(value("min(X;5)", 9.0), 5.0);
        assert_eq!(value("max(X,5)", 9.0), 9.0);
        assert_eq!(value("X == 3 || X != 3 && X >= 1", 3.0), 1.0);
        assert_eq!(value("X = 2", 2.0), 1.0);
        assert!(value("X/0", 1.0).is_infinite());
        assert!(value("0/X", 0.0).is_nan());
        // A constant equation (does not use X).
        assert!(linear("2+3").is_some_and(|(f, a)| f == 0.0 && a == 5.0));
        assert!(
            expr::eval(&[Op::Code("+")], 1.0).is_nan(),
            "stack underflow"
        );
        assert!(
            expr::eval(&[Op::Num(1.0), Op::Num(2.0)], 1.0).is_nan(),
            "leftover values"
        );
        assert!(expr::eval(&[Op::Code("??")], 1.0).is_nan());
    }

    #[test]
    fn unsupported_equations_are_refused() {
        for bad in [
            "X^2", "pow(X;2)", "sqrt(X)", "X+", "(X", "X)", "2X", "X**2", "", "X $ 2", "abs(X;1)",
            "if(X;1)", "Xy", "1.2.3*X", "0x*X", "Ä*X",
        ] {
            assert!(expr::parse(bad).is_err(), "{bad:?}");
        }
        let deep = format!(
            "{}X{}",
            "(".repeat(MAX_EQ_DEPTH + 1),
            ")".repeat(MAX_EQ_DEPTH + 1)
        );
        assert!(expr::parse(&deep).is_err());
        let signs = format!("{}X", "-".repeat(MAX_EQ_DEPTH + 1));
        assert!(expr::parse(&signs).is_err());
        let long = format!("{}X", "X+".repeat(MAX_EQ_TOKENS / 2 + 1));
        assert!(expr::parse(&long).is_err());
        assert!(expr::parse(&"1".repeat(MAX_EQ_LEN + 1)).is_err());
        // Through an import: raw values, flagged.
        let body = r#"<XDFCONSTANT><title>K</title><EMBEDDEDDATA mmedaddress="0x0" mmedelementsizebits="8" /><MATH equation="X^2"><VAR id="X"/></MATH></XDFCONSTANT>"#;
        let e = one("", body, &bin());
        assert_eq!((e.status, e.scaling.physical), (Status::Partial, false));
        assert!(e.notes[0].contains("raw values"), "{:?}", e.notes);
    }

    #[test]
    fn programs_serialize_as_numbers_and_codes() {
        let p = vec![Op::Num(655.36), Op::Code("x"), Op::Code("/")];
        assert_eq!(serde_json::to_string(&p).unwrap(), "[655.36,\"x\",\"/\"]");
    }
}
