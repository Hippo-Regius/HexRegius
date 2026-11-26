//! ECU dump identification: ECU type, HW / SW references.
//!
//! Heuristics based on the ASCII strings found in flash files:
//! - Bosch EDC17/MED17/MD1/MG1: ident string `34/1/EDC17_C46/5/P643//C643X5LA///`,
//!   software number `1037xxxxxx`, hardware number `0281xxxxxx` / `0261xxxxxx`.
//! - VAG: block `03L907309R ... 03L906018GN  9970  R4 2,0L EDC   CLCA`
//!   (907 = hardware, 906 = software + version, engine description, engine code).
//! - PSA: references `96xxxxxx80` / `98xxxxxx80`, calibration `CB PSA_...`.
//! - Renault: references `8201xxxxxx` and `23710xxxxR`.
//!
//! Nothing is guaranteed: every field gives the offset where it was found so
//! it can be checked in the hex editor.

use regex::bytes::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Serialize, Clone, Debug)]
pub struct EcuField {
    /// "type", "hw", "sw" or "info".
    pub kind: &'static str,
    pub label: String,
    pub value: String,
    pub offset: usize,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct EcuInfo {
    /// ECU type as displayed ("Bosch EDC17C46", "EDC17C46"...).
    pub ecu_type: Option<String>,
    /// Same ECU type as a comparison key, independent of how it was found
    /// and displayed (see `family_key`): "EDC.17.C.46".
    pub ecu_family: Option<String>,
    pub hw: Option<String>,
    pub sw: Option<String>,
    pub fields: Vec<EcuField>,
}

/// Comparison key of an ECU type: alphanumeric runs, split between letters
/// and digits, upper case, without the maker name. "Bosch EDC17_C46",
/// "EDC17C46" and "edc17 c46" all give "EDC.17.C.46"; "MED17_5_2" and
/// "MED17.5.2" give "MED.17.5.2". Same rule as familyKey in ecu.js.
pub fn family_key(ecu_type: &str) -> String {
    const MAKERS: [&str; 5] = ["BOSCH", "SIEMENS", "CONTINENTAL", "DELPHI", "MARELLI"];
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in ecu_type.to_uppercase().chars() {
        let same_kind = cur
            .chars()
            .last()
            .is_none_or(|l| l.is_ascii_digit() == c.is_ascii_digit());
        if (!c.is_ascii_alphanumeric() || !same_kind) && !cur.is_empty() {
            parts.push(std::mem::take(&mut cur));
        }
        if c.is_ascii_alphanumeric() {
            cur.push(c);
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    parts.retain(|p| !MAKERS.contains(&p.as_str()));
    parts.join(".")
}

/// Two ECU families that can be the same ECU: equal, or one is a less
/// precise reading of the other ("EDC.17" vs "EDC.17.C.46": the type was
/// only partly found). "EDC.17.C.6" vs "EDC.17.C.64" differ.
pub fn same_family(a: &str, b: &str) -> bool {
    let (x, y): (Vec<&str>, Vec<&str>) = (a.split('.').collect(), b.split('.').collect());
    let n = x.len().min(y.len());
    n > 0 && x[..n] == y[..n]
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("invalid ECU regex")
}

// `(?-u)`: we work on raw bytes, not on UTF-8.
// The guards `(?:^|[^0-9])` / `(?:[^0-9]|$)` avoid picking a number from the
// middle of a long run of digits.
static BOSCH_IDENT: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)[0-9]{2}/[0-9]/((?:EDC|MEDC|MED|MEVD|MD|MG|ME|DCU)[0-9A-Za-z_.]{1,14})/[0-9]{1,3}/([0-9A-Za-z_]{1,20})//([0-9A-Za-z_]{1,24})///",
    )
});
// No guard after the number: it is often glued to the project, sometimes
// numeric (`10375598171100700I` = SW 1037559817 + project 1100...).
// `10SW017935`: newer format.
static BOSCH_SW: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(10(?:37|39)[0-9]{6}|10SW[0-9]{6})"));
static BOSCH_HW: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(02(?:81|61)[0-9]{6})(?:[^0-9]|$)"));
// VAG software reference (906 = engine, 927 = gearbox) followed by the
// 4-character version, then optionally the engine description and engine code.
static VAG_SW_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)([0-9][0-9A-Z]{2}9(?:06|27)[0-9]{3}[A-Z]{0,3}) {1,4}([0-9A-Z]{4})(?: +([A-Z0-9][ -~]{2,30}?) {2,}([A-Z]{3,4})?|[^0-9A-Z]|$)",
    )
});
static VAG_HW: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)([0-9][0-9A-Z]{2}907[0-9]{3}[A-Z]{0,3})(?:[^0-9A-Z]|$)"));
static VAG_PART: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?-u)(?:^|[^0-9A-Z])([0-9][0-9A-Z]{2}9(?:06|07|27)[0-9]{3}[A-Z]{0,3})(?:[^0-9A-Z]|$)")
});
// Ford: 12A650 = ECU, 12K532 = software / calibration.
static FORD_PART: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)([0-9A-Z]{4}-(12A650|12K532|14C204|12B684)-[A-Z]{1,3})"));
static PSA_REF: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(9[68][0-9]{6}80)(?:[^0-9]|$)"));
static PSA_CAL: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)CB (PSA_[0-9A-Za-z_.]{3,30})"));
static RENAULT_REF: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(8201[0-9]{6})"));
static RENAULT_REF2: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(2371[0-9]{5}[A-Z])(?:[^0-9A-Z]|$)"));
static GENERIC_FAMILY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)(EDC1[5-7][A-Z]{1,2}[0-9]{1,2}|EDC1[5-7]|MED1[5-7](?:\.[0-9]{1,2})*|MEVD1[5-7][.0-9]*|MD1[A-Z]{2}[0-9]{3}|MG1[A-Z]{2}[0-9]{3}|ME7\.[0-9.]{1,6}|SIMOS ?[0-9][0-9.]{0,5}|SID ?[0-9]{3}|PCR2\.1|DCM ?[0-9]\.[0-9]{1,2}[A-Z]?|CRD[0-9][0-9.]{0,4})",
    )
});

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

/// Most frequent value (on a tie, the one found first), with the offset of
/// its first occurrence, then the other distinct values.
fn ranked(values: Vec<(String, usize)>) -> Vec<(String, usize, usize)> {
    let mut stats: HashMap<String, (usize, usize)> = HashMap::new(); // value -> (count, 1st offset)
    for (v, off) in values {
        let e = stats.entry(v).or_insert((0, off));
        e.0 += 1;
        e.1 = e.1.min(off);
    }
    let mut out: Vec<(String, usize, usize)> =
        stats.into_iter().map(|(v, (n, off))| (v, n, off)).collect();
    out.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    out
}

fn captures_at(regex: &Regex, buf: &[u8], group: usize) -> Vec<(String, usize)> {
    regex
        .captures_iter(buf)
        .filter_map(|c| c.get(group).map(|m| (text(m.as_bytes()), m.start())))
        .collect()
}

pub fn identify_ecu(buf: &[u8]) -> EcuInfo {
    let mut info = EcuInfo::default();
    let push =
        |info: &mut EcuInfo, kind: &'static str, label: &str, value: String, offset: usize| {
            info.fields.push(EcuField {
                kind,
                label: label.to_string(),
                value,
                offset,
            });
        };

    // --- ECU type -----------------------------------------------------------
    if let Some(c) = BOSCH_IDENT.captures(buf) {
        let (ecu, project, dataset) = (c.get(1).unwrap(), c.get(2).unwrap(), c.get(3).unwrap());
        let ecu_name = text(ecu.as_bytes()).replace('_', "");
        info.ecu_type = Some(format!("Bosch {}", ecu_name));
        push(
            &mut info,
            "type",
            "ECU",
            format!("Bosch {}", ecu_name),
            ecu.start(),
        );
        push(
            &mut info,
            "info",
            "Project",
            text(project.as_bytes()),
            project.start(),
        );
        push(
            &mut info,
            "info",
            "Dataset",
            text(dataset.as_bytes()),
            dataset.start(),
        );
    } else if let Some(m) = GENERIC_FAMILY.captures(buf).and_then(|c| c.get(1)) {
        let name = text(m.as_bytes());
        info.ecu_type = Some(name.clone());
        push(&mut info, "type", "ECU", name, m.start());
    }
    info.ecu_family = info.ecu_type.as_deref().map(family_key);

    // --- Bosch: HW 0281/0261, SW 1037/1039 ---------------------------------
    let bosch_hw = ranked(captures_at(&BOSCH_HW, buf, 1));
    if let Some((hw, _, off)) = bosch_hw.first() {
        info.hw = Some(hw.clone());
        push(&mut info, "hw", "Bosch HW", hw.clone(), *off);
    }
    let bosch_sw = ranked(captures_at(&BOSCH_SW, buf, 1));
    for (i, (sw, _, off)) in bosch_sw.iter().take(3).enumerate() {
        if i == 0 {
            info.sw = Some(sw.clone());
            push(&mut info, "sw", "Bosch SW", sw.clone(), *off);
        } else {
            push(&mut info, "sw", "Other SW no.", sw.clone(), *off);
        }
    }

    // --- VAG: 907 (HW), 906 (SW) + version, engine --------------------------
    if let Some(c) = VAG_SW_BLOCK.captures(buf) {
        let part = c.get(1).unwrap();
        let ver = c.get(2).unwrap();
        let sw_part = text(part.as_bytes());
        let sw_ver = text(ver.as_bytes());

        // The hardware reference sits just before, in the same block.
        let from = part.start().saturating_sub(256);
        if let Some(hw) = VAG_HW
            .captures(&buf[from..part.start()])
            .and_then(|h| h.get(1))
        {
            let hw_part = text(hw.as_bytes());
            info.hw.get_or_insert_with(|| hw_part.clone());
            push(&mut info, "hw", "VAG HW part", hw_part, from + hw.start());
        }
        push(
            &mut info,
            "sw",
            "VAG SW part",
            sw_part.clone(),
            part.start(),
        );
        push(&mut info, "sw", "SW version", sw_ver.clone(), ver.start());
        info.sw
            .get_or_insert_with(|| format!("{} {}", sw_part, sw_ver));
        if let Some(d) = c.get(3) {
            push(&mut info, "info", "Engine", text(d.as_bytes()), d.start());
        }
        if let Some(code) = c.get(4) {
            push(
                &mut info,
                "info",
                "Engine code",
                text(code.as_bytes()),
                code.start(),
            );
        }
    }
    // Other VAG references present (previous versions, gearbox, etc.).
    let known: Vec<String> = info.fields.iter().map(|f| f.value.clone()).collect();
    for (p, _, off) in ranked(captures_at(&VAG_PART, buf, 1))
        .into_iter()
        .filter(|(p, _, _)| !known.contains(p))
        .take(3)
    {
        let kind = if p[3..6] == *"907" { "hw" } else { "sw" };
        if kind == "hw" {
            info.hw.get_or_insert_with(|| p.clone());
        } else {
            info.sw.get_or_insert_with(|| p.clone());
        }
        push(&mut info, kind, "Other VAG part", p, off);
    }

    // --- Ford ---------------------------------------------------------------
    let ford = ranked(captures_at(&FORD_PART, buf, 1));
    for (p, _, off) in ford.iter().take(4) {
        let is_hw = p.contains("12A650");
        if is_hw {
            info.hw.get_or_insert_with(|| p.clone());
        } else {
            info.sw.get_or_insert_with(|| p.clone());
        }
        let label = if is_hw {
            "Ford ECU part"
        } else {
            "Ford SW part"
        };
        push(
            &mut info,
            if is_hw { "hw" } else { "sw" },
            label,
            p.clone(),
            *off,
        );
    }

    // --- PSA ----------------------------------------------------------------
    for (i, (r, _, off)) in ranked(captures_at(&PSA_REF, buf, 1))
        .iter()
        .take(2)
        .enumerate()
    {
        if i == 0 {
            info.hw.get_or_insert_with(|| r.clone());
        }
        push(&mut info, "hw", "PSA ref", r.clone(), *off);
    }
    if let Some(m) = PSA_CAL.captures(buf).and_then(|c| c.get(1)) {
        let cal = text(m.as_bytes());
        info.sw.get_or_insert_with(|| cal.clone());
        push(&mut info, "sw", "PSA calibration", cal, m.start());
    }

    // --- Renault ------------------------------------------------------------
    if let Some((r, _, off)) = ranked(captures_at(&RENAULT_REF, buf, 1)).first() {
        info.sw.get_or_insert_with(|| r.clone());
        push(&mut info, "sw", "Renault ref", r.clone(), *off);
    }
    if let Some((r, _, off)) = ranked(captures_at(&RENAULT_REF2, buf, 1)).first() {
        info.hw.get_or_insert_with(|| r.clone());
        push(&mut info, "hw", "Renault ECU ref", r.clone(), *off);
    }

    info
}

fn norm(v: &str) -> String {
    v.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_uppercase()
}

/// Fields (ECU, HW, SW) found in both files but different.
/// Same rule as the UI (ecu.js, compareEcu): a value missing on one
/// side is not considered a difference, and the ECU type is compared by
/// family (`same_family`), not by its displayed text.
pub fn ecu_mismatches(a: &EcuInfo, b: &EcuInfo) -> Vec<(&'static str, String, String)> {
    let mut out = Vec::new();
    if let (Some(x), Some(y)) = (&a.ecu_type, &b.ecu_type) {
        let fx = a.ecu_family.clone().unwrap_or_else(|| family_key(x));
        let fy = b.ecu_family.clone().unwrap_or_else(|| family_key(y));
        if !same_family(&fx, &fy) {
            out.push(("ECU", x.clone(), y.clone()));
        }
    }
    for (label, x, y) in [("HW", &a.hw, &b.hw), ("SW", &a.sw, &b.sw)] {
        if let (Some(x), Some(y)) = (x, y)
            && norm(x) != norm(y)
        {
            out.push((label, x.clone(), y.clone()));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(buf: &mut [u8], off: usize, s: &str) {
        buf[off..off + s.len()].copy_from_slice(s.as_bytes());
    }

    #[test]
    fn same_ecu_found_two_ways_is_no_mismatch() {
        // Structured Bosch ident in one dump, generic family in the other.
        let mut a = vec![0u8; 4096];
        place(&mut a, 100, "34/1/EDC17_C46/5/P643//C643X5LA///");
        let mut b = vec![0u8; 4096];
        place(&mut b, 200, "EDC17C46");
        let (ia, ib) = (identify_ecu(&a), identify_ecu(&b));
        assert_eq!(ia.ecu_type.as_deref(), Some("Bosch EDC17C46"));
        assert_eq!(ib.ecu_type.as_deref(), Some("EDC17C46"));
        assert!(ecu_mismatches(&ia, &ib).is_empty());

        assert_eq!(family_key("MED17_5_2"), family_key("MED17.5.2"));
        assert!(same_family(
            &family_key("EDC17"),
            &family_key("Bosch EDC17_C46")
        ));
        assert!(!same_family(
            &family_key("EDC17C6"),
            &family_key("EDC17C64")
        ));
        assert!(!same_family(
            &family_key("EDC17C46"),
            &family_key("MED17.5.2")
        ));
    }

    #[test]
    fn bosch_vag_edc17() {
        let mut buf = vec![0xFFu8; 8192];
        place(&mut buf, 0x1A, "1037531635P643X5LA");
        place(&mut buf, 0x400, "1037531635P643X5LA");
        place(&mut buf, 0x800, "1037999999P643X5LA");
        place(&mut buf, 0x1000, "34/1/EDC17_C46/5/P643//C643X5LA///");
        place(
            &mut buf,
            0x1400,
            "03L907309R  EV_ECM20TDI01103L906018GN  003007 03L906018GN  9970                      R4 2,0L EDC          CLCA-",
        );
        let info = identify_ecu(&buf);
        assert_eq!(info.ecu_type.as_deref(), Some("Bosch EDC17C46"));
        assert_eq!(info.sw.as_deref(), Some("1037531635"));
        assert_eq!(info.hw.as_deref(), Some("03L907309R"));
        let get = |l: &str| {
            info.fields
                .iter()
                .find(|f| f.label == l)
                .map(|f| f.value.clone())
        };
        assert_eq!(get("VAG SW part").as_deref(), Some("03L906018GN"));
        assert_eq!(get("SW version").as_deref(), Some("9970"));
        assert_eq!(get("Engine").as_deref(), Some("R4 2,0L EDC"));
        assert_eq!(get("Engine code").as_deref(), Some("CLCA"));
        assert_eq!(get("Dataset").as_deref(), Some("C643X5LA"));
        let sw = info.fields.iter().find(|f| f.label == "Bosch SW").unwrap();
        assert_eq!(sw.offset, 0x1A);
    }

    #[test]
    fn bosch_sw_glued_to_numeric_project_and_new_format() {
        let mut buf = vec![0u8; 1024];
        place(&mut buf, 0x1A, "10375598171100700I");
        assert_eq!(identify_ecu(&buf).sw.as_deref(), Some("1037559817"));
        let mut buf = vec![0u8; 1024];
        place(&mut buf, 0x1A, "10SW017935");
        assert_eq!(identify_ecu(&buf).sw.as_deref(), Some("10SW017935"));
    }

    #[test]
    fn vag_gearbox_and_ford() {
        let mut buf = vec![0u8; 2048];
        place(&mut buf, 0x100, "02E927770AE 0909");
        place(&mut buf, 0x400, "8V21-12A650-EF");
        place(&mut buf, 0x500, "8V21-12K532-EF");
        let info = identify_ecu(&buf);
        let get = |l: &str| {
            info.fields
                .iter()
                .find(|f| f.label == l)
                .map(|f| f.value.clone())
        };
        assert_eq!(get("VAG SW part").as_deref(), Some("02E927770AE"));
        assert_eq!(get("SW version").as_deref(), Some("0909"));
        assert_eq!(info.hw.as_deref(), Some("8V21-12A650-EF"));
        assert_eq!(get("Ford SW part").as_deref(), Some("8V21-12K532-EF"));
    }

    #[test]
    fn mismatch_only_when_both_sides_found() {
        let a = EcuInfo {
            ecu_type: Some("Bosch EDC17C46".into()),
            // Not set: the comparison computes it from ecu_type.
            ecu_family: None,
            hw: Some("03L907309R".into()),
            sw: Some("1037531635".into()),
            fields: vec![],
        };
        let mut b = a.clone();
        assert!(ecu_mismatches(&a, &b).is_empty());
        b.sw = Some("1037561750".into());
        b.hw = None;
        b.ecu_type = Some("bosch  edc17c46".into());
        let m = ecu_mismatches(&a, &b);
        assert_eq!(m.len(), 1);
        assert_eq!(
            m[0],
            ("SW", "1037531635".to_string(), "1037561750".to_string())
        );
    }

    #[test]
    fn renault_refs() {
        let mut buf = vec![0u8; 1024];
        place(&mut buf, 100, "8201552651237100797S");
        let info = identify_ecu(&buf);
        assert_eq!(info.sw.as_deref(), Some("8201552651"));
        assert_eq!(info.hw.as_deref(), Some("237100797S"));
    }

    #[test]
    fn nothing_found_on_random_data() {
        let info = identify_ecu(&[0x55u8; 4096]);
        assert!(info.ecu_type.is_none() && info.hw.is_none() && info.sw.is_none());
    }

    /// Manual check on real dumps:
    /// `HEXREGIUS_DUMP=path.bin cargo test real_dump -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_dump() {
        let path = std::env::var("HEXREGIUS_DUMP").expect("set HEXREGIUS_DUMP");
        let buf = std::fs::read(&path).unwrap();
        let t = std::time::Instant::now();
        let info = identify_ecu(&buf);
        eprintln!("{:?} in {:?}", path, t.elapsed());
        eprintln!("type={:?} hw={:?} sw={:?}", info.ecu_type, info.hw, info.sw);
        for f in &info.fields {
            eprintln!(
                "  [{}] {:<16} {:<24} @0x{:X}",
                f.kind, f.label, f.value, f.offset
            );
        }
    }
}
