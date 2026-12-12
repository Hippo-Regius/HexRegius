//! Applies the changes between two files (ORI -> MOD) to another file.
//!
//! The changes are grouped into zones (differing bytes less than `GAP` bytes
//! apart). A zone is only written when the target holds exactly the ORI bytes
//! there; a zone that already holds the MOD bytes is counted as already done;
//! any other zone is a conflict and is left untouched.

use crate::ecu_id::{EcuInfo, ecu_mismatches, identify_ecu, refine_with_file_name};
use serde::Serialize;

/// Differing bytes at most this far apart belong to the same zone (a map's
/// changed values stay together, so a map is applied entirely or not at all).
const GAP: usize = 16;
/// Conflicting zones listed in the result (the count is always exact).
const MAX_LISTED: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Zone {
    start: usize,
    end: usize, // exclusive
}

#[derive(Debug, Serialize, Clone)]
pub struct ConflictZone {
    pub offset: usize,
    pub length: usize,
}

#[derive(Debug, Serialize, Clone)]
pub struct PatchPlan {
    /// Zones written into the target.
    pub applied: usize,
    /// Zones whose target bytes already are the MOD bytes.
    pub already: usize,
    /// Zones where the target differs from both ORI and MOD (not written).
    pub conflicts: usize,
    pub conflict_zones: Vec<ConflictZone>,
    /// Bytes changed in the target.
    pub changed_bytes: usize,
    pub target_size: usize,
    /// ECU fields (ECU / HW / SW) that differ between ORI and the target.
    pub ecu_mismatches: Vec<(String, String, String)>,
    pub target_ecu: EcuInfo,
    /// What to tell the user about the target file (see `engine::Dump`).
    pub target_warning: Option<String>,
    /// Fingerprint of ORI + MOD + target: the write is refused if it changed
    /// since the user confirmed this plan.
    pub fingerprint: String,
}

/// Fingerprint of the three buffers (same process only: DefaultHasher::new
/// uses fixed keys, which is all a check between two calls needs).
fn fingerprint(ori: &[u8], modded: &[u8], target: &[u8]) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut h = DefaultHasher::new();
    ori.hash(&mut h);
    modded.hash(&mut h);
    target.hash(&mut h);
    format!("{:016x}", h.finish())
}

fn zones(ori: &[u8], modded: &[u8]) -> Vec<Zone> {
    let mut out: Vec<Zone> = Vec::new();
    for (i, (a, b)) in ori.iter().zip(modded).enumerate() {
        if a == b {
            continue;
        }
        match out.last_mut() {
            Some(z) if i - z.end < GAP => z.end = i + 1,
            _ => out.push(Zone {
                start: i,
                end: i + 1,
            }),
        }
    }
    out
}

/// Applies ORI -> MOD to `target` (same size as ORI and MOD) and returns the
/// patched copy with what was done.
#[cfg(test)]
pub fn apply_diff(
    ori: &[u8],
    modded: &[u8],
    target: &[u8],
) -> Result<(Vec<u8>, PatchPlan), String> {
    apply_diff_named(ori, modded, target, "", "")
}

/// `apply_diff` with the paths of the ORI and of the target: the ECU types
/// are completed with the file names (`refine_with_file_name`).
pub fn apply_diff_named(
    ori: &[u8],
    modded: &[u8],
    target: &[u8],
    ori_path: &str,
    target_path: &str,
) -> Result<(Vec<u8>, PatchPlan), String> {
    if ori.len() != modded.len() {
        return Err("ORI and MOD must have the same size".into());
    }
    if target.len() != ori.len() {
        return Err(format!(
            "The target file ({} bytes) does not have the size of the ORI ({} bytes): not the same ECU / software",
            target.len(),
            ori.len()
        ));
    }
    let mut out = target.to_vec();
    let mut plan = PatchPlan {
        applied: 0,
        already: 0,
        conflicts: 0,
        conflict_zones: Vec::new(),
        changed_bytes: 0,
        target_size: target.len(),
        ecu_mismatches: Vec::new(),
        target_ecu: {
            let mut e = identify_ecu(target);
            refine_with_file_name(&mut e, target_path);
            e
        },
        target_warning: None,
        fingerprint: fingerprint(ori, modded, target),
    };
    for z in zones(ori, modded) {
        let range = z.start..z.end;
        if target[range.clone()] == ori[range.clone()] {
            plan.changed_bytes += ori[range.clone()]
                .iter()
                .zip(&modded[range.clone()])
                .filter(|(a, b)| a != b)
                .count();
            out[range.clone()].copy_from_slice(&modded[range]);
            plan.applied += 1;
        } else if target[range.clone()] == modded[range] {
            plan.already += 1;
        } else {
            plan.conflicts += 1;
            if plan.conflict_zones.len() < MAX_LISTED {
                plan.conflict_zones.push(ConflictZone {
                    offset: z.start,
                    length: z.end - z.start,
                });
            }
        }
    }
    let mut ori_ecu = identify_ecu(ori);
    refine_with_file_name(&mut ori_ecu, ori_path);
    plan.ecu_mismatches = ecu_mismatches(&ori_ecu, &plan.target_ecu)
        .into_iter()
        .map(|(label, a, b)| (label.to_string(), a, b))
        .collect();
    Ok((out, plan))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buf(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i * 7 % 251) as u8).collect()
    }

    #[test]
    fn groups_close_changes() {
        let ori = buf(200);
        let mut m = ori.clone();
        m[10] ^= 1;
        m[20] ^= 1; // 10 bytes later: same zone
        m[100] ^= 1; // far: another zone
        assert_eq!(
            zones(&ori, &m),
            vec![
                Zone { start: 10, end: 21 },
                Zone {
                    start: 100,
                    end: 101
                }
            ]
        );
    }

    #[test]
    fn applies_only_where_target_is_ori() {
        let ori = buf(300);
        let mut m = ori.clone();
        m[10] = m[10].wrapping_add(5);
        m[11] = m[11].wrapping_add(5);
        m[100] = m[100].wrapping_add(1);
        m[200] = m[200].wrapping_add(1);
        let mut target = ori.clone();
        target[100] = m[100]; // already done
        target[200] = target[200].wrapping_add(9); // conflict
        target[250] = 0xAA; // unrelated difference: kept

        let (out, plan) = apply_diff(&ori, &m, &target).unwrap();
        assert_eq!((plan.applied, plan.already, plan.conflicts), (1, 1, 1));
        assert_eq!(plan.changed_bytes, 2);
        assert_eq!(&out[10..12], &m[10..12]);
        assert_eq!(out[200], target[200]);
        assert_eq!(out[250], 0xAA);
        assert_eq!(plan.conflict_zones[0].offset, 200);
    }

    #[test]
    fn fingerprint_follows_every_buffer() {
        let ori = buf(64);
        let mut m = ori.clone();
        m[5] ^= 1;
        let (_, a) = apply_diff(&ori, &m, &ori).unwrap();
        let (_, b) = apply_diff(&ori, &m, &ori).unwrap();
        assert_eq!(a.fingerprint, b.fingerprint);
        let mut t = ori.clone();
        t[40] ^= 1;
        let (_, c) = apply_diff(&ori, &m, &t).unwrap();
        assert_ne!(a.fingerprint, c.fingerprint, "target changed");
        let mut m2 = m.clone();
        m2[6] ^= 1;
        let (_, d) = apply_diff(&ori, &m2, &ori).unwrap();
        assert_ne!(a.fingerprint, d.fingerprint, "MOD changed");
    }

    #[test]
    fn refuses_other_sizes() {
        let ori = buf(100);
        assert!(apply_diff(&ori, &ori, &buf(99)).is_err());
        assert!(apply_diff(&ori, &buf(99), &ori).is_err());
    }
}
