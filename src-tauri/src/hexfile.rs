//! Intel HEX and Motorola S-record files, converted to a flat image.
//!
//! The image starts at the lowest address rounded down to 64 KB (a flash
//! read from 0x80004000 starts at 0x80000000) and gaps are filled with 0xFF,
//! the value of erased flash. The input is untrusted: its size, the image
//! span and every record are checked.

/// Largest text file converted. A record holds 2 characters per data byte
/// plus its header: 128 MB of data is about 300 MB of text.
pub const MAX_TEXT_BYTES: u64 = 400 * 1024 * 1024;

/// Extensions always read as text images (a parse error is then reported).
const TEXT_IMAGE_EXTENSIONS: [&str; 7] = ["hex", "ihex", "s19", "s28", "s37", "mot", "srec"];

const ALIGN: u64 = 0x1_0000;

pub struct Image {
    /// Address of byte 0 of `bytes` (checked by the tests: the A2L import
    /// finds it again from the content).
    #[cfg_attr(not(test), allow(dead_code))]
    pub base: u64,
    pub bytes: Vec<u8>,
    /// The last data is followed by an end record (Intel HEX type 01,
    /// S7 / S8 / S9). False: the file may be cut short.
    pub complete: bool,
}

pub fn has_text_image_extension(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|e| TEXT_IMAGE_EXTENSIONS.contains(&e.as_str()))
}

/// Line without its blanks and DOS end-of-file marks (Ctrl+Z, 0x1A, often
/// written after the last record), or None for a line that holds no record:
/// empty, or a comment (";" lines written by some DAMOS tools).
fn record_line(raw: &[u8]) -> Option<&[u8]> {
    let line = raw.trim_ascii();
    let start = line.iter().position(|&b| b != 0x1A)?;
    let end = line.iter().rposition(|&b| b != 0x1A)? + 1;
    let line = line[start..end].trim_ascii();
    (!line.is_empty() && line[0] != b';').then_some(line)
}

/// First line of the file that holds a record (see `record_line`).
fn first_record_line(data: &[u8]) -> Option<&[u8]> {
    data.split(|&b| b == b'\n' || b == b'\r')
        .find_map(record_line)
}

/// True when the file starts like an Intel HEX or S-record file: its first
/// line is a complete record with a valid checksum.
pub fn looks_like_text_image(data: &[u8]) -> bool {
    match first_record_line(data) {
        Some(line) if line[0] == b':' => parse_ihex_record(line).is_ok(),
        Some(line) if line[0] == b'S' => parse_srec_record(line).is_ok(),
        _ => false,
    }
}

/// Converts an Intel HEX or S-record file to a flat image of at most
/// `max_span` bytes.
pub fn parse(data: &[u8], max_span: u64) -> Result<Image, String> {
    let first = first_record_line(data).map(|l| l[0]);
    let (format, srec) = match first {
        Some(b':') => ("Intel HEX", false),
        Some(b'S') => ("S-record", true),
        _ => return Err("Not an Intel HEX or S-record file".to_string()),
    };

    // Data records: address, then range in `payload`.
    let mut records: Vec<(u64, usize, usize)> = Vec::new();
    let mut payload: Vec<u8> = Vec::new();
    let mut upper: u64 = 0; // Intel HEX: extended linear / segment address
    let mut complete = false;
    for (n, raw) in data.split(|&b| b == b'\n').enumerate() {
        let Some(line) = record_line(raw) else {
            continue;
        };
        let at = |e: String| format!("{} line {}: {}", format, n + 1, e);
        if srec {
            let rec = parse_srec_record(line).map_err(at)?;
            if let Some(addr) = rec.address {
                let start = payload.len();
                payload.extend_from_slice(&rec.data);
                records.push((addr, start, rec.data.len()));
                complete = false;
            } else if matches!(line[1], b'7' | b'8' | b'9') {
                complete = true;
            }
        } else {
            let rec = parse_ihex_record(line).map_err(at)?;
            match rec.kind {
                0x00 => {
                    let start = payload.len();
                    payload.extend_from_slice(&rec.data);
                    records.push((upper + rec.offset as u64, start, rec.data.len()));
                    complete = false;
                }
                // End of file: some files are several files put end to end.
                0x01 => {
                    upper = 0;
                    complete = true;
                }
                0x02 | 0x04 => {
                    if rec.data.len() != 2 {
                        return Err(at("bad extended address record".to_string()));
                    }
                    let v = u16::from_be_bytes([rec.data[0], rec.data[1]]) as u64;
                    upper = if rec.kind == 0x02 { v << 4 } else { v << 16 };
                }
                0x03 | 0x05 => {} // start address: not part of the image
                k => return Err(at(format!("unknown record type {:02X}", k))),
            }
        }
    }

    // Records without data place nothing (one below the base would wrap).
    records.retain(|r| r.2 > 0);
    let lowest = records.iter().map(|r| r.0).min();
    let Some(lowest) = lowest else {
        return Err(format!("This {} file holds no data", format));
    };
    let highest = records
        .iter()
        .map(|r| r.0 + r.2 as u64)
        .max()
        .unwrap_or(lowest);
    let base = lowest - lowest % ALIGN;
    let span = highest - base;
    if span > max_span {
        return Err(format!(
            "This {} file spans {} MB (0x{:X} to 0x{:X}): HexRegius opens images up to {} MB. \
             Convert the flash area you need to a .bin file.",
            format,
            span.div_ceil(1024 * 1024),
            lowest,
            highest - 1,
            max_span / (1024 * 1024)
        ));
    }
    let mut bytes = vec![0xFF; span as usize];
    for &(addr, start, len) in &records {
        let off = (addr - base) as usize;
        bytes[off..off + len].copy_from_slice(&payload[start..start + len]);
    }
    Ok(Image {
        base,
        bytes,
        complete,
    })
}

fn hex_bytes(text: &[u8]) -> Result<Vec<u8>, String> {
    if !text.len().is_multiple_of(2) {
        return Err("odd number of hex digits".to_string());
    }
    let digit = |c: u8| -> Result<u8, String> {
        (c as char)
            .to_digit(16)
            .map(|d| d as u8)
            .ok_or_else(|| format!("invalid character '{}'", c.escape_ascii()))
    };
    text.chunks(2)
        .map(|p| Ok(digit(p[0])? << 4 | digit(p[1])?))
        .collect()
}

struct IhexRecord {
    kind: u8,
    offset: u16,
    data: Vec<u8>,
}

fn parse_ihex_record(line: &[u8]) -> Result<IhexRecord, String> {
    if line.first() != Some(&b':') {
        return Err("a record starts with ':'".to_string());
    }
    let b = hex_bytes(&line[1..])?;
    if b.len() < 5 || b.len() != 5 + b[0] as usize {
        return Err("bad record length".to_string());
    }
    if b.iter().fold(0u8, |s, &x| s.wrapping_add(x)) != 0 {
        return Err("bad checksum".to_string());
    }
    Ok(IhexRecord {
        kind: b[3],
        offset: u16::from_be_bytes([b[1], b[2]]),
        data: b[4..b.len() - 1].to_vec(),
    })
}

struct SrecRecord {
    /// Data records only (S1, S2, S3).
    address: Option<u64>,
    data: Vec<u8>,
}

fn parse_srec_record(line: &[u8]) -> Result<SrecRecord, String> {
    if line.len() < 4 || line[0] != b'S' {
        return Err("a record starts with 'S' and its type".to_string());
    }
    let kind = line[1];
    let addr_len = match kind {
        b'0' | b'1' | b'5' | b'9' => 2,
        b'2' | b'6' | b'8' => 3,
        b'3' | b'7' => 4,
        _ => return Err(format!("unknown record type S{}", kind.escape_ascii())),
    };
    let b = hex_bytes(&line[2..])?;
    if b.is_empty() || b.len() != 1 + b[0] as usize || (b[0] as usize) < addr_len + 1 {
        return Err("bad record length".to_string());
    }
    if b.iter().fold(0u8, |s, &x| s.wrapping_add(x)) != 0xFF {
        return Err("bad checksum".to_string());
    }
    let address = b[1..1 + addr_len]
        .iter()
        .fold(0u64, |a, &x| a << 8 | x as u64);
    let data = b[1 + addr_len..b.len() - 1].to_vec();
    let is_data = matches!(kind, b'1' | b'2' | b'3');
    Ok(SrecRecord {
        address: is_data.then_some(address),
        data: if is_data { data } else { Vec::new() },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ihex_line(kind: u8, offset: u16, data: &[u8]) -> String {
        let mut b = vec![data.len() as u8, (offset >> 8) as u8, offset as u8, kind];
        b.extend_from_slice(data);
        let sum = b.iter().fold(0u8, |s, &x| s.wrapping_add(x));
        b.push(sum.wrapping_neg());
        format!(
            ":{}",
            b.iter().map(|x| format!("{:02X}", x)).collect::<String>()
        )
    }

    fn srec_line(kind: u8, addr: u32, data: &[u8]) -> String {
        let alen = match kind {
            b'1' | b'9' | b'0' => 2,
            b'2' | b'8' => 3,
            _ => 4,
        };
        let mut b = vec![(alen + data.len() + 1) as u8];
        b.extend_from_slice(&addr.to_be_bytes()[4 - alen..]);
        b.extend_from_slice(data);
        let sum = b.iter().fold(0u8, |s, &x| s.wrapping_add(x));
        b.push(!sum);
        format!(
            "S{}{}",
            kind as char,
            b.iter().map(|x| format!("{:02X}", x)).collect::<String>()
        )
    }

    #[test]
    fn intel_hex_with_linear_address_and_gap() {
        let text = [
            ihex_line(0x04, 0, &[0x80, 0x00]),
            ihex_line(0x00, 0x4000, &[1, 2, 3, 4]),
            ihex_line(0x00, 0x4010, &[5, 6]),
            ihex_line(0x05, 0, &[0x80, 0, 0, 0]),
            ihex_line(0x01, 0, &[]),
        ]
        .join("\r\n");
        assert!(looks_like_text_image(text.as_bytes()));
        let img = parse(text.as_bytes(), 1 << 20).unwrap();
        assert_eq!(img.base, 0x8000_0000);
        assert_eq!(img.bytes.len(), 0x4012);
        assert_eq!(&img.bytes[0x4000..0x4004], &[1, 2, 3, 4]);
        assert_eq!(img.bytes[0x4004], 0xFF);
        assert_eq!(&img.bytes[0x4010..], &[5, 6]);
        assert!(img.bytes[..0x4000].iter().all(|&b| b == 0xFF));
    }

    #[test]
    fn intel_hex_segment_address() {
        let text = [
            ihex_line(0x02, 0, &[0x10, 0x00]), // 0x10000
            ihex_line(0x00, 0x0002, &[0xAA]),
            ihex_line(0x01, 0, &[]),
        ]
        .join("\n");
        let img = parse(text.as_bytes(), 1 << 20).unwrap();
        assert_eq!(img.base, 0x10000);
        assert_eq!(img.bytes, vec![0xFF, 0xFF, 0xAA]);
    }

    #[test]
    fn s_records_of_every_width() {
        let text = [
            srec_line(b'0', 0, b"HDR"),
            srec_line(b'3', 0x0002_0010, &[1, 2]),
            srec_line(b'2', 0x02_0000, &[9]),
            srec_line(b'1', 0x0004, &[7]), // below: the base moves down to 0
            srec_line(b'7', 0, &[]),
        ]
        .join("\n");
        assert!(looks_like_text_image(text.as_bytes()));
        let img = parse(text.as_bytes(), 1 << 20).unwrap();
        assert_eq!(img.base, 0);
        assert_eq!(img.bytes.len(), 0x2_0012);
        assert_eq!(img.bytes[4], 7);
        assert_eq!(img.bytes[0x2_0000], 9);
        assert_eq!(&img.bytes[0x2_0010..], &[1, 2]);
    }

    #[test]
    fn comments_dos_eof_mark_and_empty_records() {
        // As in DAMOS files: ";" comment lines first, Ctrl+Z after the end
        // record, an empty data record below the data.
        let text = format!(
            "; File > C:\\VS100\\FLASH.HEX\r\n;\r\n{}\r\n{}\r\n{}\r\n{}\r\n\x1A",
            ihex_line(0x04, 0, &[0x00, 0x80]),
            ihex_line(0x00, 0x0010, &[1, 2]),
            ihex_line(0x00, 0x0000, &[]),
            ihex_line(0x01, 0, &[]),
        );
        assert!(looks_like_text_image(text.as_bytes()));
        let img = parse(text.as_bytes(), 1 << 20).unwrap();
        assert_eq!(img.base, 0x80_0000);
        assert_eq!(img.bytes.len(), 0x12);
        assert_eq!(&img.bytes[0x10..], &[1, 2]);
        let below = format!(
            "{}\n{}\n{}",
            ihex_line(0x04, 0, &[0x00, 0x80]),
            ihex_line(0x00, 0x0010, &[1]),
            ihex_line(0x04, 0, &[0x00, 0x10]),
        ) + &format!("\n{}\n\x1A\x1A\n", ihex_line(0x00, 0, &[]));
        assert_eq!(parse(below.as_bytes(), 1 << 20).unwrap().base, 0x80_0000);
        // Comments only: no data.
        assert!(parse(b"; nothing\n\x1A", 1 << 20).is_err());
    }

    #[test]
    fn a_missing_end_record_is_noticed() {
        let data = ihex_line(0x00, 0, &[1, 2]);
        let end = ihex_line(0x01, 0, &[]);
        let complete = |text: String| parse(text.as_bytes(), 1 << 20).unwrap().complete;
        assert!(complete(format!("{data}\n{end}\n\x1A")));
        assert!(!complete(format!("{data}\n")));
        // Two files end to end, the second one cut.
        assert!(!complete(format!("{data}\n{end}\n{data}\n")));
        let s = srec_line(b'1', 0, &[1, 2]);
        assert!(complete(format!("{s}\n{}", srec_line(b'9', 0, &[]))));
        assert!(!complete(s));
    }

    #[test]
    fn bad_input_is_refused() {
        let good = ihex_line(0x00, 0, &[1, 2]);
        // Checksum off by one.
        let mut bad = good.clone();
        bad.replace_range(bad.len() - 1.., if good.ends_with('0') { "1" } else { "0" });
        let e = parse(bad.as_bytes(), 1 << 20).err().unwrap();
        assert!(e.contains("line 1") && e.contains("checksum"), "{e}");
        assert!(parse(b":0100", 1 << 20).is_err());
        assert!(parse(b":zz", 1 << 20).is_err());
        assert!(parse(ihex_line(0x01, 0, &[]).as_bytes(), 1 << 20).is_err()); // no data
        // A span beyond the limit is refused before allocating it.
        let wide = [
            ihex_line(0x04, 0, &[0x80, 0x00]),
            ihex_line(0x00, 0, &[1]),
            ihex_line(0x04, 0, &[0xA0, 0x00]),
            ihex_line(0x00, 0, &[2]),
        ]
        .join("\n");
        let e = parse(wide.as_bytes(), 128 << 20).err().unwrap();
        assert!(e.contains("spans 513 MB"), "{e}");
        // Binary data is not taken for a text image.
        assert!(!looks_like_text_image(&[0x3A, 0x00, 0xFF, 0x12]));
        assert!(!looks_like_text_image(b"Some text"));
    }

    #[test]
    fn extensions() {
        assert!(has_text_image_extension(r"C:\d\flash.HEX"));
        assert!(has_text_image_extension("a.s19"));
        assert!(has_text_image_extension("a.mot"));
        assert!(!has_text_image_extension("a.bin"));
    }
}

/// Converts the files of a reference index and compares them with the
/// reference conversions: HEXREGIUS_HEX_INDEX = index.tsv with lines
/// "NNNN <tab> source path <tab> 0xlowest size", next to the NNNN.bin files.
#[cfg(test)]
mod real_files {
    #[test]
    #[ignore]
    fn real_hex_index() {
        let Ok(index) = std::env::var("HEXREGIUS_HEX_INDEX") else {
            return;
        };
        let dir = std::path::Path::new(&index).parent().unwrap().to_path_buf();
        let (mut same, mut refused, mut differ) = (0, 0, 0);
        for line in std::fs::read_to_string(&index).unwrap().lines() {
            let cols: Vec<&str> = line.split('\t').collect();
            if cols.len() < 3 || cols[0] == "-" {
                continue;
            }
            let lo_text = cols[2].split(' ').next().unwrap();
            let Ok(lo) = u64::from_str_radix(lo_text.trim_start_matches("0x"), 16) else {
                continue;
            };
            let Ok(reference) = std::fs::read(dir.join(format!("{}.bin", cols[0]))) else {
                continue;
            };
            let text = std::fs::read(cols[1]).unwrap();
            match super::parse(&text, crate::engine::MAX_DUMP_BYTES) {
                Ok(img) => {
                    let off = (lo - img.base) as usize;
                    if img.bytes.get(off..) == Some(&reference[..])
                        && img.bytes[..off].iter().all(|&b| b == 0xFF)
                    {
                        same += 1;
                    } else {
                        differ += 1;
                        println!("DIFFER {}", cols[1]);
                    }
                }
                Err(e) => {
                    refused += 1;
                    println!("REFUSED {}: {}", cols[1], e);
                }
            }
        }
        println!("same {same}, differ {differ}, refused {refused}");
    }
}
