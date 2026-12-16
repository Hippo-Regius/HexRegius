//! Demo extension: proposes to write a short text in an unused area (0xFF)
//! of the dump. Harmless, and a starting point to write another one: only
//! `propose` is specific to this extension.

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// What HexRegius sends and expects (see extensions/README.md)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct Request {
    file_name: String,
    ecu: Ecu,
}

/// Read from the dump by HexRegius: each one may be missing.
#[derive(Deserialize)]
struct Ecu {
    r#type: Option<String>,
    sw: Option<String>,
}

#[derive(Serialize, Default)]
struct Answer {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    summary: String,
    warnings: Vec<String>,
    changes: Vec<Change>,
}

#[derive(Serialize)]
struct Change {
    offset: usize,
    data: String,
    name: String,
    description: String,
}

// ---------------------------------------------------------------------------
// The extension itself
// ---------------------------------------------------------------------------

const TEXT: &[u8] = b"HEXREGIUS DEMO";
/// Only an area this long, filled with 0xFF, is considered unused.
const FREE_AREA: usize = 64;

fn propose(request: &Request, dump: &[u8]) -> Result<Answer, String> {
    let mut run = 0;
    let free = dump.iter().position(|&b| {
        run = if b == 0xFF { run + 1 } else { 0 };
        run == FREE_AREA
    });
    let Some(last) = free else {
        return Err(format!(
            "No free area of {FREE_AREA} bytes in {}",
            request.file_name
        ));
    };
    let ecu = request.ecu.r#type.as_deref().unwrap_or("unknown ECU");
    let sw = request.ecu.sw.as_deref().unwrap_or("unknown");
    Ok(Answer {
        summary: format!("{ecu}, software {sw}: free area found."),
        warnings: vec!["Demo: do not flash the result.".to_string()],
        changes: vec![Change {
            // In the middle of the area, away from the data around it.
            offset: last + 1 - FREE_AREA / 2 - TEXT.len() / 2,
            data: TEXT.iter().map(|b| format!("{b:02X}")).collect(),
            name: "Demo text".to_string(),
            description: "Writes \"HEXREGIUS DEMO\" in an unused area".to_string(),
        }],
        ..Default::default()
    })
}

// ---------------------------------------------------------------------------
// Entry points called by HexRegius. One call per instance: the memory given
// here is never freed, the whole instance is dropped after the answer.
// ---------------------------------------------------------------------------

#[unsafe(no_mangle)]
pub extern "C" fn hx_alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}

/// # Safety
/// Both buffers were allocated by `hx_alloc` with these lengths.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hx_run(
    request: *const u8,
    request_len: usize,
    dump: *const u8,
    dump_len: usize,
) -> u64 {
    let (request, dump) = unsafe {
        (
            std::slice::from_raw_parts(request, request_len),
            std::slice::from_raw_parts(dump, dump_len),
        )
    };
    let answer = serde_json::from_slice::<Request>(request)
        .map_err(|e| format!("Request not understood: {e}"))
        .and_then(|request| propose(&request, dump))
        .unwrap_or_else(|error| Answer {
            error: Some(error),
            ..Default::default()
        });
    let json = serde_json::to_vec(&answer).unwrap_or_default().leak();
    ((json.as_ptr() as u64) << 32) | json.len() as u64
}
