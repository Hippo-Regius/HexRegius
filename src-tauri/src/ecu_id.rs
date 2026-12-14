//! ECU dump identification: ECU type, HW / SW references.
//!
//! Heuristics based on the ASCII strings found in flash files:
//! - Bosch EDC17/MED17/MD1/MG1: ident string `34/1/EDC17_C46/5/P643//C643X5LA///`,
//!   software number `1037xxxxxx`, hardware number `0281xxxxxx` / `0261xxxxxx`.
//! - Bosch Motronic, 8-bit (M1.5, M3.8, M4.4): the references are glued
//!   (`02612048061037359157`), or written backwards (`86300216206146537621` =
//!   0261200368 1267356416).
//! - VAG: block `03L907309R ... 03L906018GN  9970  R4 2,0L EDC   CLCA`
//!   (907 = hardware, 906 = software + version, engine description, engine code).
//! - PSA: references `96xxxxxx80` / `98xxxxxx80`, calibration `CB PSA_...`.
//! - Renault: references `8201xxxxxx` and `23710xxxxR`.
//! - Continental (Renault SID310): ident block `HW ref, ContiBoot-xxx, SW
//!   ref`, part number `A2C...`; the model itself is not written in the flash.
//! - File name: reading tools write the ECU model in it
//!   (`renault_continental_sid310_obd_full_intflash_...`). It completes the
//!   type when the bytes give none or a less precise one, never replaces it.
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
    /// Where the value was found; None when it comes from the file name.
    pub offset: Option<usize>,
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

const MAKERS: [&str; 9] = [
    "BOSCH",
    "SIEMENS",
    "CONTINENTAL",
    "DELPHI",
    "MARELLI",
    "TEMIC",
    "DENSO",
    "VALEO",
    "VISTEON",
];

/// Comparison key of an ECU type: alphanumeric runs, split between letters
/// and digits, upper case, without the maker name. "Bosch EDC17_C46",
/// "EDC17C46" and "edc17 c46" all give "EDC.17.C.46"; "MED17_5_2" and
/// "MED17.5.2" give "MED.17.5.2". Same rule as familyKey in ecu.js.
pub fn family_key(ecu_type: &str) -> String {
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

/// Maker named in an ECU type. Siemens VDO became Continental: one maker.
fn maker(ecu_type: &str) -> Option<&'static str> {
    let upper = ecu_type.to_uppercase();
    let found = upper
        .split(|c: char| !c.is_ascii_alphabetic())
        .find_map(|w| MAKERS.iter().find(|m| **m == w))?;
    Some(if *found == "SIEMENS" {
        "CONTINENTAL"
    } else {
        found
    })
}

/// Two ECU types (with their `family_key`) that can be the same ECU. A type
/// that only names the maker ("Continental": the bytes of a SID310 do not give
/// the model) has no family: the model is unknown, so only two different
/// makers tell the types apart. Same rule as sameEcuType in utils.js.
pub fn same_ecu_type(x: &str, family_x: &str, y: &str, family_y: &str) -> bool {
    if family_x.is_empty() || family_y.is_empty() {
        return match (maker(x), maker(y)) {
            (Some(a), Some(b)) => a == b,
            _ => true,
        };
    }
    same_family(family_x, family_y)
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("invalid ECU regex")
}

// `(?-u)`: we work on raw bytes, not on UTF-8.
// The guards `(?:^|[^0-9])` / `(?:[^0-9]|$)` avoid picking a number from the
// middle of a long run of digits.
static BOSCH_IDENT: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)[0-9]{2}/[0-9]/((?:EDC|MEDC|MED|MEVD|MD|MG|ME|DCU)[0-9A-Za-z_.]{1,14})/[0-9]{1,3}/([0-9A-Za-z_]{0,20})//([0-9A-Za-z_]{1,32})///",
    )
});
// No guard after the number: it is often glued to the project, sometimes
// numeric (`10375598171100700I` = SW 1037559817 + project 1100...).
// `10SW017935`: newer format.
static BOSCH_SW: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(10(?:37|39)[0-9]{6}|10SW[0-9]{6})"));
static BOSCH_HW: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(02(?:81|61)[0-9]{6})(?:[^0-9]|$)"));
// 8-bit Motronic: hardware and software numbers glued ("02612044491037357519").
static BOSCH_GLUED: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(02(?:81|61)[0-9]{6})((?:1037|1267|2227|2537)[0-9]{6})"));
// The same written backwards: 0261200368 1267356416 is "8630021620" "6146537621".
static BOSCH_REVERSED: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)(?:^|[^0-9])([0-9]{6}1620)([0-9]{6}(?:7621|7301|7222|7352))(?:[^0-9]|[0-9]{8}[A-Z]{2}|$)",
    )
});
// GM part number, backwards too: 90351650 GG is "05615309GG".
static GM_REVERSED: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)([0-9]{6}09)([A-Z]{2})(?:[^A-Z]|$)"));
// Model in clear in the program: "0000000M1.5 ".
static MOTRONIC: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)0000(M[1-5]\.[0-9](?:\.[0-9])?)(?:[^0-9A-Za-z.]|$)"));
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
static VAG_HW_GLUED: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)([0-9][0-9A-Z]{2}907[0-9]{3}[A-Z]{1,3})(?:[^0-9A-Z]|$)"));
// Ford: 12A650 = ECU, 12K532 = software / calibration.
static FORD_PART: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)([0-9A-Z]{4}-(12A650|12K532|14C204|12B684)-[A-Z]{1,3})"));
static PSA_REF: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(9[68][0-9]{6}80)(?:[^0-9]|$)"));
static PSA_CAL: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)CB (PSA_[0-9A-Za-z_.]{3,30})"));
static RENAULT_REF: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(8201[0-9]{6})"));
static RENAULT_REF2: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(2371[0-9]{5}[A-Z])(?:[^0-9A-Z]|$)"));
// Continental (Renault SID310...): ident block "HW ref, ContiBoot-xxx, SW
// ref, SW ref, CONTINENTAL_ENGINE_SYSTEM" at the start of the flash.
static CONTI_BOOT: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)ContiBoot-[0-9A-Za-z_-]{2,20}"));
static CONTI_SYSTEM: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)CONTINENTAL_ENGINE_SYSTEM"));
// Continental part number of the ECU (label "A2C...").
static CONTI_PART: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9A-Z])(A2C[0-9]{8,12})(?:[^0-9A-Z]|$)"));
static GENERIC_FAMILY: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)(EDC1[5-7][A-Z]{1,2}[0-9]{1,2}|EDC1[5-7]|EDC7[A-Z]{1,2}[0-9]{1,2}|MED1[5-7](?:\.[0-9]{1,2})*|MEVD1[5-7](?:\.[0-9A-Z]{1,2})*|MD1[A-Z]{2}[0-9]{3}|MG1[A-Z]{2}[0-9]{3}|ME7\.[0-9.]{1,6}|MED?9\.[0-9]{1,2}(?:\.[0-9]{1,2})?|ME2\.[0-9](?:\.[0-9])?|SIMOS ?[0-9][0-9.]{0,5}|SID ?[0-9]{3}|PCR2\.1|DCM ?[0-9]\.[0-9]{1,2}[A-Z]?|CRD[0-9][0-9.]{0,4}|DQ[2-5][0-9]{2})",
    )
});
// Older Bosch ident (ME7, MED9, M4.4, EDC7): "44/1/ME71/05/6001_01//prog16d/
// dat16d/180797/", "55/1/MED91/5/4420.01//D9156_41W200/...",
// "58/1/EDC7C1 C-Sample/0/P365/Truck/...".
static BOSCH_IDENT_OLD: LazyLock<Regex> = LazyLock::new(|| {
    re(
        r"(?-u)[0-9]{2}/1/((?:EDC|MEDC|MED|ME|M)[0-9][0-9A-Za-z.]{0,10})[^/]{0,12}/[0-9]{1,3}/[ -~]{0,24}/",
    )
});
// BMW Siemens / Continental DME: "#DME__MSD87#C1#DST##...", "DME-MSD85DSTB...".
static BMW_DME: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)DME[-_]{1,2}(MS[A-Z]{0,2}[0-9]{2,3})"));
// Valeo (PSA VD46): "VD46_EB_DT-ProtoC-V9-4-0".
static VALEO_VD: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u)(VD[0-9]{2})_[A-Z]{2}_"));
// Siemens part number (hardware): "5WK90014", "5WS40262".
static SIEMENS_PART: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9A-Z])(5W[KS][0-9]{4,5})(?:[^0-9]|$)"));
// Continental / Siemens VDO software block: "10412942AA      ", "10354244AA----".
static CONTI_BLOCK: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?-u)(?:^|[^0-9])(1[0-9]{7}AA)(?: {4}|-{4})"));

/// "ME71" -> "ME7.1", "MED91" -> "MED9.1" (old Bosch idents drop the dot).
fn bosch_old_name(name: &str) -> String {
    let digits: Vec<char> = name.chars().filter(|c| c.is_ascii_digit()).collect();
    let letters = name.trim_end_matches(|c: char| c.is_ascii_digit());
    // Generations 2-9 only: "MED17" is not "MED1.7".
    if digits.len() == 2 && letters.len() + 2 == name.len() && digits[0] >= '2' {
        format!("{letters}{}.{}", digits[0], digits[1])
    } else {
        name.to_string()
    }
}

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

fn reversed(bytes: &[u8]) -> String {
    text(bytes).chars().rev().collect()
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
                offset: Some(offset),
            });
        };

    // --- ECU type -----------------------------------------------------------
    // Model written in clear ("SIMOS19.", "MEVD17.2.G"), except the Bosch
    // boot "ME(D)/EDC17 SB_V...", common to MED17 and EDC17: taking it for
    // the model gave "EDC17" for petrol MED17.
    let generic = GENERIC_FAMILY
        .captures_iter(buf)
        .filter_map(|c| c.get(1))
        .find(|m| !buf[..m.start()].ends_with(b"ME(D)/"))
        .map(|m| {
            (
                text(m.as_bytes()).trim_end_matches('.').to_string(),
                m.start(),
            )
        });
    let parts = |t: &str| family_key(t).split('.').count();
    if let Some(c) = BOSCH_IDENT.captures(buf) {
        let (ecu, project, dataset) = (c.get(1).unwrap(), c.get(2).unwrap(), c.get(3).unwrap());
        let ident_name = text(ecu.as_bytes()).replace('_', "");
        // Some idents do not give the whole model ("43/1/MEVD/11/..." on
        // BMW, "MDG1" on Porsche): a more precise one written elsewhere wins.
        let (ecu_name, off) = match &generic {
            Some((g, off)) if parts(&ident_name) <= 2 && parts(g) > parts(&ident_name) => {
                (g.clone(), *off)
            }
            _ => (ident_name.clone(), ecu.start()),
        };
        info.ecu_type = Some(format!("Bosch {}", ecu_name));
        push(&mut info, "type", "ECU", format!("Bosch {}", ecu_name), off);
        if ecu_name != ident_name {
            push(&mut info, "info", "Bosch ident", ident_name, ecu.start());
        }
        // Empty on some PSA EDC17: "48/1/EDC17_C60/14///P1110_PSA_.../// ".
        if !project.is_empty() {
            push(
                &mut info,
                "info",
                "Project",
                text(project.as_bytes()),
                project.start(),
            );
        }
        push(
            &mut info,
            "info",
            "Dataset",
            text(dataset.as_bytes()),
            dataset.start(),
        );
    } else if let Some(m) = BMW_DME.captures(buf).and_then(|c| c.get(1)) {
        let name = format!("Siemens {}", text(m.as_bytes()));
        info.ecu_type = Some(name.clone());
        push(&mut info, "type", "ECU", name, m.start());
    } else if let Some(m) = BOSCH_IDENT_OLD
        .captures_iter(buf)
        .filter_map(|c| c.get(1))
        // The 15-17 generation (MED17, MEVD17) has the newer ident; an old
        // one there is less precise than the model written in clear.
        .find(|m| {
            let n = m.as_bytes();
            let first_digit = n.iter().find(|c| c.is_ascii_digit());
            !(n.starts_with(b"ME") && first_digit == Some(&b'1'))
        })
    {
        let ident_name = bosch_old_name(&text(m.as_bytes()));
        let (ecu_name, off) = match &generic {
            // "ME7.1" in the ident, "ME7.1.1" in clear: same ECU, more precise.
            Some((g, off))
                if parts(g) > parts(&ident_name)
                    && same_family(&family_key(&ident_name), &family_key(g)) =>
            {
                (g.clone(), *off)
            }
            _ => (ident_name.clone(), m.start()),
        };
        info.ecu_type = Some(format!("Bosch {}", ecu_name));
        push(&mut info, "type", "ECU", format!("Bosch {}", ecu_name), off);
        if ecu_name != ident_name {
            push(&mut info, "info", "Bosch ident", ident_name, m.start());
        }
    } else if let Some((name, off)) = generic {
        info.ecu_type = Some(name.clone());
        push(&mut info, "type", "ECU", name, off);
    } else if let Some(m) = VALEO_VD.captures(buf).and_then(|c| c.get(1)) {
        let name = format!("Valeo {}", text(m.as_bytes()));
        info.ecu_type = Some(name.clone());
        push(&mut info, "type", "ECU", name, m.start());
    } else if let Some(m) = MOTRONIC.captures(buf).and_then(|c| c.get(1)) {
        let name = format!("Bosch {}", text(m.as_bytes()));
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

    // 8-bit Motronic: both numbers glued, or written backwards.
    if info.hw.is_none() && info.sw.is_none() {
        let glued = BOSCH_GLUED.captures(buf).map(|c| (c, false));
        let found = glued.or_else(|| BOSCH_REVERSED.captures(buf).map(|c| (c, true)));
        if let Some((c, backwards)) = found {
            let (hw, sw) = (c.get(1).unwrap(), c.get(2).unwrap());
            let read = |b: &[u8]| if backwards { reversed(b) } else { text(b) };
            let (hw_no, sw_no) = (read(hw.as_bytes()), read(sw.as_bytes()));
            info.hw = Some(hw_no.clone());
            info.sw = Some(sw_no.clone());
            push(&mut info, "hw", "Bosch HW", hw_no, hw.start());
            push(&mut info, "sw", "Bosch SW", sw_no, sw.start());
            if info.ecu_type.is_none() {
                info.ecu_type = Some("Bosch".to_string());
                info.ecu_family = Some(family_key("Bosch"));
            }
            if backwards && let Some(c) = GM_REVERSED.captures(buf) {
                let (no, letters) = (c.get(1).unwrap(), c.get(2).unwrap());
                let part = format!(
                    "{} {}",
                    reversed(no.as_bytes()),
                    reversed(letters.as_bytes())
                );
                push(&mut info, "info", "GM part", part, no.start());
            }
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
    // SIMOS18: the hardware reference is glued to digits
    // ("...04430443044306K907425B"); with a letter suffix, it is still a
    // reliable reference.
    if info.hw.is_none()
        && let Some(m) = VAG_HW_GLUED.captures(buf).and_then(|c| c.get(1))
    {
        let hw = text(m.as_bytes());
        info.hw = Some(hw.clone());
        push(&mut info, "hw", "VAG HW part", hw, m.start());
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

    // --- Continental ----------------------------------------------------------
    // The Renault refs of the ident block: the one just before "ContiBoot-"
    // is the hardware, the one just after the software (the most frequent
    // one in the file, so the generic Renault search below took it for HW).
    if let Some(boot) = CONTI_BOOT.find(buf) {
        if info.ecu_type.is_none() {
            info.ecu_type = Some("Continental".to_string());
            push(
                &mut info,
                "type",
                "ECU",
                "Continental".to_string(),
                boot.start(),
            );
        }
        push(
            &mut info,
            "info",
            "Boot",
            text(boot.as_bytes()),
            boot.start(),
        );
        let from = boot.start().saturating_sub(32);
        if let Some(m) = RENAULT_REF2
            .captures_iter(&buf[from..boot.start()])
            .last()
            .and_then(|c| c.get(1))
        {
            let hw = text(m.as_bytes());
            info.hw.get_or_insert_with(|| hw.clone());
            push(&mut info, "hw", "Renault HW ref", hw, from + m.start());
        }
        let to = buf.len().min(boot.end() + 64);
        if let Some(m) = RENAULT_REF2
            .captures(&buf[boot.end()..to])
            .and_then(|c| c.get(1))
        {
            let sw = text(m.as_bytes());
            info.sw.get_or_insert_with(|| sw.clone());
            push(
                &mut info,
                "sw",
                "Renault SW ref",
                sw,
                boot.end() + m.start(),
            );
        }
    } else if let Some(m) = CONTI_SYSTEM.find(buf).filter(|_| info.ecu_type.is_none()) {
        info.ecu_type = Some("Continental".to_string());
        push(
            &mut info,
            "type",
            "ECU",
            "Continental".to_string(),
            m.start(),
        );
    }
    if let Some((p, _, off)) = ranked(captures_at(&CONTI_PART, buf, 1)).first() {
        info.hw.get_or_insert_with(|| p.clone());
        push(&mut info, "hw", "Continental part", p.clone(), *off);
    }
    // Siemens hardware number and Continental software blocks: at least the
    // maker when the model is not written (BMW MS43, Simos, Renault EMS).
    if let Some((p, _, off)) = ranked(captures_at(&SIEMENS_PART, buf, 1)).first() {
        info.hw.get_or_insert_with(|| p.clone());
        push(&mut info, "hw", "Siemens part", p.clone(), *off);
        if info.ecu_type.is_none() {
            info.ecu_type = Some("Siemens".to_string());
        }
    }
    for (p, _, off) in ranked(captures_at(&CONTI_BLOCK, buf, 1)).iter().take(3) {
        push(&mut info, "info", "Continental SW block", p.clone(), *off);
        if info.ecu_type.is_none() {
            info.ecu_type = Some("Continental".to_string());
        }
    }

    // --- Renault ------------------------------------------------------------
    if let Some((r, _, off)) = ranked(captures_at(&RENAULT_REF, buf, 1)).first() {
        info.sw.get_or_insert_with(|| r.clone());
        push(&mut info, "sw", "Renault ref", r.clone(), *off);
    }
    // Refs already placed by the Continental ident block are not repeated.
    let known: Vec<String> = info.fields.iter().map(|f| f.value.clone()).collect();
    if let Some((r, _, off)) = ranked(captures_at(&RENAULT_REF2, buf, 1))
        .into_iter()
        .find(|(r, _, _)| !known.contains(r))
    {
        info.hw.get_or_insert_with(|| r.clone());
        push(&mut info, "hw", "Renault ECU ref", r, off);
    }

    info
}

// ECU model in a file name, as reading tools write them:
// "renault_continental_sid310_obd_full_intflash_...", "psa_bosch_edc17c10_
// tc1797_bench_...", "vag_temic_dq250-mqb_...". One word between separators.
static NAME_MODEL: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(
        r"^(EDC1[5-7][A-Z]{0,2}[0-9]{0,2}|MEV?D?C?1[5-7][0-9.]*|ME7[0-9.]*|MD1[A-Z]{2}[0-9]{3}|MG1[A-Z]{2}[0-9]{3}|SID[0-9]{3}|SIMOS[0-9][0-9.]*|DCM[0-9]\.?[0-9]{0,2}[A-Z]?|DQ[2-5][0-9]{2}|CRD[0-9][0-9.]*|PCR2\.1)$",
    )
    .expect("invalid file name regex")
});
const NAME_MAKERS: [(&str, &str); 9] = [
    ("BOSCH", "Bosch"),
    ("CONTINENTAL", "Continental"),
    ("SIEMENS", "Siemens"),
    ("DELPHI", "Delphi"),
    ("TEMIC", "Temic"),
    ("DENSO", "Denso"),
    ("MARELLI", "Marelli"),
    ("VALEO", "Valeo"),
    ("VISTEON", "Visteon"),
];

/// ECU type read from a file name ("Continental SID310"), or None.
pub fn type_from_file_name(path: &str) -> Option<String> {
    let name = std::path::Path::new(path)
        .file_stem()?
        .to_string_lossy()
        .to_uppercase();
    let words: Vec<&str> = name
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.'))
        .filter(|w| !w.is_empty())
        .collect();
    let mut model = None;
    for (i, w) in words.iter().enumerate() {
        let w = w.trim_end_matches('.');
        if NAME_MODEL.is_match(w) {
            model = Some(w.to_string());
            break;
        }
        // "MD1_CS004" (WinOLS names): two words.
        if let Some(next) = words.get(i + 1)
            && (w == "MD1" || w == "MG1")
            && NAME_MODEL.is_match(&format!("{w}{next}"))
        {
            model = Some(format!("{w}{next}"));
            break;
        }
    }
    let model = model?;
    let maker = NAME_MAKERS
        .iter()
        .find(|(k, _)| words.contains(k))
        .map(|(_, v)| *v);
    Some(match maker {
        Some(m) => format!("{m} {model}"),
        None => model,
    })
}

/// Completes the type found in the bytes with the one of the file name, when
/// the bytes give none ("Continental": the model is not written in a SID310
/// flash; calibration-only reads) or a less precise one ("EDC17" vs
/// "EDC17C60"). A type found in the bytes is never replaced by a different
/// one: the file name may be wrong.
pub fn refine_with_file_name(info: &mut EcuInfo, path: &str) {
    let Some(named) = type_from_file_name(path) else {
        return;
    };
    let named_family = family_key(&named);
    let better = match info.ecu_family.as_deref() {
        None | Some("") => true,
        // Same model, with the maker the bytes do not give ("DQ250" ->
        // "Temic DQ250"), or a more precise one.
        Some(f) => {
            let (n_named, n_found) = (named_family.split('.').count(), f.split('.').count());
            same_family(f, &named_family)
                && (n_named > n_found
                    || (n_named == n_found
                        && info.ecu_type.as_deref().is_some_and(|t| !t.contains(' '))
                        && named.contains(' ')))
        }
    };
    if !better {
        return;
    }
    info.ecu_type = Some(named.clone());
    info.ecu_family = Some(named_family);
    info.fields.push(EcuField {
        kind: "type",
        label: "ECU (from the file name)".to_string(),
        value: named,
        offset: None,
    });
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
/// family (`same_ecu_type`), not by its displayed text.
pub fn ecu_mismatches(a: &EcuInfo, b: &EcuInfo) -> Vec<(&'static str, String, String)> {
    let mut out = Vec::new();
    if let (Some(x), Some(y)) = (&a.ecu_type, &b.ecu_type) {
        let fx = a.ecu_family.clone().unwrap_or_else(|| family_key(x));
        let fy = b.ecu_family.clone().unwrap_or_else(|| family_key(y));
        if !same_ecu_type(x, &fx, y, &fy) {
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
    fn a_type_without_a_model_is_no_mismatch() {
        let info = |t: &str| EcuInfo {
            ecu_type: Some(t.to_string()),
            ecu_family: Some(family_key(t)),
            ..Default::default()
        };
        let differ = |a: &str, b: &str| !ecu_mismatches(&info(a), &info(b)).is_empty();
        // Same bytes, only one file name gives the model.
        assert!(!differ("Continental SID310", "Continental"));
        assert!(!differ("Continental", "Siemens SID803"));
        assert!(!differ("Continental", "SID310"));
        // Another maker, or another model, is still a difference.
        assert!(differ("Continental", "Bosch EDC17C46"));
        assert!(differ("Continental SID310", "Continental SID305"));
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
        assert_eq!(sw.offset, Some(0x1A));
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
    fn continental_sid310_hw_and_sw() {
        // Ident block of a Renault SID310: HW, boot, SW twice; the SW ref is
        // repeated in the calibration, so it is the most frequent one.
        let mut buf = vec![0u8; 0x3000];
        place(&mut buf, 0xB10, "A2C909338000011 ");
        place(&mut buf, 0x1C00, "237107137R");
        place(&mut buf, 0x1C0C, "ContiBoot-RFZA10");
        place(&mut buf, 0x1C2C, "237103694S");
        place(&mut buf, 0x1C38, "237103694S");
        place(&mut buf, 0x1C44, "CONTINENTAL_ENGINE_SYSTEM");
        place(&mut buf, 0x2480, "237103694S");
        let info = identify_ecu(&buf);
        assert_eq!(info.ecu_type.as_deref(), Some("Continental"));
        assert_eq!(info.hw.as_deref(), Some("237107137R"));
        assert_eq!(info.sw.as_deref(), Some("237103694S"));
        let has = |label: &str, value: &str| {
            info.fields
                .iter()
                .any(|f| f.label == label && f.value == value)
        };
        assert!(has("Boot", "ContiBoot-RFZA10"));
        assert!(has("Continental part", "A2C909338000011"));
        // Each ref is listed once, with its role.
        assert_eq!(
            info.fields
                .iter()
                .filter(|f| f.value == "237103694S")
                .count(),
            1
        );
    }

    #[test]
    fn ecu_model_from_file_names() {
        let t = |p: &str| type_from_file_name(p);
        assert_eq!(
            t(r"C:\d\renault_continental_sid310_obd_full_intflash_4448100a_20260808162353.bin")
                .as_deref(),
            Some("Continental SID310")
        );
        assert_eq!(
            t("fomoco_siemens_sid206_obd_maps_20260818190736.bin").as_deref(),
            Some("Siemens SID206")
        );
        assert_eq!(
            t("renault_delphi_dcm3.4_obd_maps_uu15sd_20260908145534.bin").as_deref(),
            Some("Delphi DCM3.4")
        );
        assert_eq!(
            t("vag_temic_dq250-mqb_bench_intflash_0000_20260309125003.bin").as_deref(),
            Some("Temic DQ250")
        );
        assert_eq!(
            t("psa_bosch_edc17c10_tc1797_bench_intflash_4180_20260722124950.bin").as_deref(),
            Some("Bosch EDC17C10")
        );
        assert_eq!(
            t("psa_bosch_mev17.4.2_tc1767_bench_inteeprom_4100_20260403171403.bin").as_deref(),
            Some("Bosch MEV17.4.2")
        );
        assert_eq!(
            t("WinOLS (VW (rmn_fixed) _Bosch_MD1_CS004 _05L907309M_105598_csnone).bin").as_deref(),
            Some("Bosch MD1CS004")
        );
        assert_eq!(
            t("VAG_CONTINENTAL_SIMOS18.1_INT FLASH_20260830235424.bin").as_deref(),
            Some("Continental SIMOS18.1")
        );
        assert_eq!(t("partner 2019 blanc (1).bin"), None);
        assert_eq!(t("ORG.bin"), None);
    }

    #[test]
    fn file_name_completes_but_never_contradicts_the_bytes() {
        let typed = |t: &str| EcuInfo {
            ecu_type: Some(t.to_string()),
            ecu_family: Some(family_key(t)),
            ..Default::default()
        };
        // No type in the bytes (SID310 flash, calibration-only read).
        let mut a = EcuInfo::default();
        refine_with_file_name(&mut a, "renault_continental_sid310_obd_full_intflash.bin");
        assert_eq!(a.ecu_type.as_deref(), Some("Continental SID310"));
        assert_eq!(a.fields.last().unwrap().offset, None);
        // Less precise in the bytes.
        let mut b = typed("EDC17");
        refine_with_file_name(&mut b, "psa_bosch_edc17c60_obd_full.bin");
        assert_eq!(b.ecu_type.as_deref(), Some("Bosch EDC17C60"));
        // Same model, the name adds the maker.
        let mut c = typed("DQ250");
        refine_with_file_name(&mut c, "vag_temic_dq250-mqb_bench_intflash.bin");
        assert_eq!(c.ecu_type.as_deref(), Some("Temic DQ250"));
        // Another model in the name: the bytes win.
        let mut d = typed("Bosch EDC17C64");
        refine_with_file_name(&mut d, "volkswagen_edc17c54_obd_maps.bin");
        assert_eq!(d.ecu_type.as_deref(), Some("Bosch EDC17C64"));
        assert!(d.fields.is_empty());
    }

    #[test]
    fn bosch_ident_without_project_and_glued_vag_hw() {
        let mut buf = vec![0u8; 1024];
        place(
            &mut buf,
            100,
            "48/1/EDC17_C60/14///P1110_PSA_DS_P1110_C7_2_1///",
        );
        place(&mut buf, 400, "20172017201704430443044306K907425B ");
        let info = identify_ecu(&buf);
        assert_eq!(info.ecu_type.as_deref(), Some("Bosch EDC17C60"));
        assert!(
            info.fields
                .iter()
                .any(|f| f.label == "Dataset" && f.value == "P1110_PSA_DS_P1110_C7_2_1")
        );
        assert!(!info.fields.iter().any(|f| f.label == "Project"));
        assert_eq!(info.hw.as_deref(), Some("06K907425B"));
    }

    #[test]
    fn model_names_seen_in_damos_flashes() {
        let ty = |parts: &[(usize, &str)]| {
            let mut buf = vec![0u8; 4096];
            for (off, s) in parts {
                place(&mut buf, *off, s);
            }
            identify_ecu(&buf).ecu_type
        };
        // The Bosch boot string is not the model (MED17 taken for EDC17).
        assert_eq!(ty(&[(100, "ME(D)/EDC17 SB_V01.00.00/1796")]), None);
        assert_eq!(
            ty(&[(100, "ME(D)/EDC17 SB_V01.00.00/1796"), (900, "MED17.5.2  ")]).as_deref(),
            Some("MED17.5.2")
        );
        // BMW: the ident gives only "MEVD", the model is written elsewhere.
        assert_eq!(
            ty(&[
                (100, "#DME-MEVD17.2.G______#C1#BTL##"),
                (900, "43/1/MEVD/11/MEVD172G_6MC4EE81//6MC4EE81///"),
            ])
            .as_deref(),
            Some("Bosch MEVD17.2.G")
        );
        // Porsche MG1: "MDG1" in the ident, "MG1CS002" elsewhere.
        assert_eq!(
            ty(&[
                (100, "45/1/MDG1/5/P1492//DMG1002AH2C1492_MY19C70///"),
                (900, " X74C MG1CS002 2.6 IFX"),
            ])
            .as_deref(),
            Some("Bosch MG1CS002")
        );
        // A complete ident is kept.
        assert_eq!(
            ty(&[(100, "34/1/EDC17_C46/5/P643//C643X5LA///"), (900, "EDC17")]).as_deref(),
            Some("Bosch EDC17C46")
        );
        assert_eq!(ty(&[(100, "XXXXSIMOS19.XXX")]).as_deref(), Some("SIMOS19"));
    }

    #[test]
    fn older_bosch_siemens_and_valeo_idents() {
        let id = |parts: &[(usize, &str)]| {
            let mut buf = vec![0u8; 4096];
            for (off, s) in parts {
                place(&mut buf, *off, s);
            }
            identify_ecu(&buf)
        };
        let ty = |parts: &[(usize, &str)]| id(parts).ecu_type;
        assert_eq!(
            ty(&[(100, "44/1/ME71/05/6001_01//prog16d/dat16d/180797/")]).as_deref(),
            Some("Bosch ME7.1")
        );
        assert_eq!(
            ty(&[(
                100,
                "55/1/MED91/5/4420.01//D9156_41W200/D9156_41W200/150904/"
            )])
            .as_deref(),
            Some("Bosch MED9.1")
        );
        assert_eq!(
            ty(&[(100, "50/1/M4.4/19/118.28/DAMOS47/4721U/4721MS00/100697/")]).as_deref(),
            Some("Bosch M4.4")
        );
        assert_eq!(
            ty(&[(100, "58/1/EDC7C1 C-Sample/0/P365/Truck/V1.8/21.02.2007")]).as_deref(),
            Some("Bosch EDC7C1")
        );
        // MED17 / MEVD17: the model in clear, not the old ident ("MED1.7").
        assert_eq!(
            ty(&[(100, "44/1/MED17/11/P123//X1/")]).as_deref(),
            Some("MED17")
        );
        assert_eq!(
            ty(&[(100, "MEVD17.2.8  "), (900, "44/1/MED17/11/P123//X1/")]).as_deref(),
            Some("MEVD17.2.8")
        );
        assert_eq!(
            ty(&[(0x1b6, "#DME__MSD87#C1#DST##9SN866#866FAAZA")]).as_deref(),
            Some("Siemens MSD87")
        );
        assert_eq!(
            ty(&[(0x1b6, "DME-MSD85DSTB1791I200S--4D83F130-SWE_3--CAL_DATA")]).as_deref(),
            Some("Siemens MSD85")
        );
        assert_eq!(
            ty(&[(100, "VD46_EB_DT-ProtoC-V9-4-0")]).as_deref(),
            Some("Valeo VD46")
        );
        // Maker only: Siemens part number, Continental software block.
        let s = id(&[(100, "5WK90014--0413031552MS4301")]);
        assert_eq!(
            (s.ecu_type.as_deref(), s.hw.as_deref()),
            (Some("Siemens"), Some("5WK90014"))
        );
        assert_eq!(s.ecu_family, None);
        assert_eq!(
            ty(&[(16, "10354244AA----")]).as_deref(),
            Some("Continental")
        );
    }

    #[test]
    fn nothing_found_on_random_data() {
        let info = identify_ecu(&[0x55u8; 4096]);
        assert!(info.ecu_type.is_none() && info.hw.is_none() && info.sw.is_none());
    }

    /// Manual check on a folder of real dumps (recursive; .bin / .ori / .org
    /// / .mod), one line per file, to compare with the file names:
    /// `HEXREGIUS_DUMP_DIR=dir cargo test real_dump_dir -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_dump_dir() {
        fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.extension().and_then(|x| x.to_str()).is_some_and(|x| {
                    ["bin", "ori", "org", "mod"].contains(&x.to_lowercase().as_str())
                }) {
                    out.push(p);
                }
            }
        }
        let dir = std::env::var("HEXREGIUS_DUMP_DIR").expect("set HEXREGIUS_DUMP_DIR");
        let mut files = Vec::new();
        walk(std::path::Path::new(&dir), &mut files);
        files.sort();
        for p in files {
            let Ok(buf) = std::fs::read(&p) else { continue };
            let mut info = identify_ecu(&buf);
            // HEXREGIUS_NO_NAME=1: the bytes only (to see what they give alone).
            if std::env::var_os("HEXREGIUS_NO_NAME").is_none() {
                refine_with_file_name(&mut info, &p.to_string_lossy());
            }
            eprintln!(
                "{}\t{}\t{}\t{}\t{}",
                p.strip_prefix(&dir).unwrap_or(&p).display(),
                buf.len(),
                info.ecu_type.as_deref().unwrap_or("-"),
                info.hw.as_deref().unwrap_or("-"),
                info.sw.as_deref().unwrap_or("-"),
            );
        }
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
                "  [{}] {:<16} {:<24} @{:X?}",
                f.kind, f.label, f.value, f.offset
            );
        }
    }

    fn value(info: &EcuInfo, label: &str) -> Option<String> {
        let f = info.fields.iter().find(|f| f.label == label)?;
        Some(f.value.clone())
    }

    #[test]
    fn motronic_m15_references_are_written_backwards() {
        let mut buf = vec![0u8; 0x8000];
        place(&mut buf, 0x1F1B, "8630021620614653762105615309GG171.23");
        place(&mut buf, 0x5187, "\"0000000M1.5 ");
        let a = identify_ecu(&buf);
        assert_eq!(a.ecu_type.as_deref(), Some("Bosch M1.5"));
        assert_eq!(a.hw.as_deref(), Some("0261200368"));
        assert_eq!(a.sw.as_deref(), Some("1267356416"));
        assert_eq!(value(&a, "GM part").as_deref(), Some("90351650 GG"));

        place(&mut buf, 0x1F1B, "6730021620842653762184615309EG951.29");
        let b = identify_ecu(&buf);
        assert_eq!(b.hw.as_deref(), Some("0261200376"));
        assert_eq!(value(&b, "GM part").as_deref(), Some("90351648 GE"));
        assert_eq!(ecu_mismatches(&a, &b).len(), 2, "HW and SW differ");
    }

    #[test]
    fn motronic_references_glued_together() {
        let mut buf = vec![0xFFu8; 0x1000];
        place(&mut buf, 0x7BA, "026120444910373575199155757   ");
        let info = identify_ecu(&buf);
        assert_eq!(info.hw.as_deref(), Some("0261204449"));
        assert_eq!(info.sw.as_deref(), Some("1037357519"));
        assert_eq!(info.ecu_type.as_deref(), Some("Bosch"), "model not written");
    }
}
