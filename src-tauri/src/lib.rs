mod a2l;
mod ecu_id;
mod engine;
mod extensions;
mod hexfile;
mod maps;
mod maps8;
mod patch;
mod xdf;

use engine::{AppState, CompareSummary, EditorStatus, LoadedFiles, analyze_buffers};
use std::path::Path;
use tauri::ipc::{InvokeBody, Response};
use tauri::{AppHandle, Emitter, Manager, State};

// ---------------------------------------------------------------------------
// Commands used by the UI (main.js).
//
// The UI is the source of truth for edits (edit, undo, redo, replace,
// fill). Rust only loads, analyzes, saves and exports; it receives the
// edited buffer through cmd_sync_target_buffer.
// ---------------------------------------------------------------------------

fn lock_err<T>(_: T) -> String {
    "State lock poisoned".to_string()
}

/// Runs CPU / disk heavy work on the blocking thread pool, so the async
/// runtime that serves the other commands is never held up.
async fn blocking<T, F>(work: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("Background task failed: {}", e))?
}

/// Returns a buffer already loaded in AppState (avoids reading the disk again).
#[tauri::command]
fn cmd_get_loaded_buffer(which: String, state: State<'_, AppState>) -> Result<Response, String> {
    let buf = state.0.lock().map_err(lock_err)?;
    if !buf.loaded {
        return Err("No binary loaded".to_string());
    }
    let data = if which == "file1" {
        buf.file1_bytes.clone()
    } else {
        buf.target_bytes.clone()
    };
    Ok(Response::new(data))
}

/// Loads one or two files and analyzes them.
// Async and lock-free while reading / analyzing: the UI and the other
// commands are never blocked.
#[tauri::command]
async fn cmd_load_binaries(
    file1_path: String,
    file2_path: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CompareSummary, String> {
    // Stages sent to the UI loading bar (load-progress.js).
    let _ = app.emit("load-progress", "read");
    let (files, summary) = blocking(move || {
        let files = LoadedFiles::read(&file1_path, file2_path.as_deref())?;
        let _ = app.emit("load-progress", "analyze");
        let summary = files.analyze();
        Ok((files, summary))
    })
    .await?;
    state.0.lock().map_err(lock_err)?.install(files);
    Ok(summary)
}

/// Re-analyzes the edited buffer (sent just before through cmd_sync_target_buffer).
#[tauri::command]
async fn cmd_reanalyze_buffer(state: State<'_, AppState>) -> Result<CompareSummary, String> {
    let ((f1, target, single), (p1, p2)) = {
        let buf = state.0.lock().map_err(lock_err)?;
        (buf.analysis_input()?, buf.file_paths())
    };
    blocking(move || {
        let mut summary = analyze_buffers(&f1, &target, single);
        engine::name_ecus(&mut summary, &p1, &p2);
        Ok(summary)
    })
    .await
}

/// Receives the edited buffer from the UI (raw binary body, no JSON) and
/// replaces the Rust copy. Called before every save / re-analysis / export.
#[tauri::command]
fn cmd_sync_target_buffer(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<EditorStatus, String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Expected raw binary body".to_string());
    };
    let mut buf = state.0.lock().map_err(lock_err)?;
    buf.sync_target(data.clone())
}

/// Saves the edited buffer. The body is the raw snapshot of the UI buffer to
/// write, the `x-save-path` header the destination (percent-encoded). Bytes
/// and path come in one call: what is written is exactly the snapshot the UI
/// then records as saved, whatever other command runs in the meantime.
/// The write waits for the disk (fsync): it runs outside the lock and off
/// the main thread, so the window never freezes.
#[tauri::command]
async fn cmd_save_edited_file(
    request: tauri::ipc::Request<'_>,
    state: State<'_, AppState>,
) -> Result<EditorStatus, String> {
    let InvokeBody::Raw(snapshot) = request.body() else {
        return Err("Expected raw binary body".to_string());
    };
    let save_path = request
        .headers()
        .get("x-save-path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing save path".to_string())
        .and_then(percent_decode)?;
    let (data, generation) = {
        let mut buf = state.0.lock().map_err(lock_err)?;
        buf.sync_target(snapshot.clone())?;
        buf.save_data(&save_path)?
    };
    let path = save_path.clone();
    let data =
        blocking(move || engine::write_file_safely(Path::new(&path), &data).map(|()| data)).await?;
    Ok(state
        .0
        .lock()
        .map_err(lock_err)?
        .saved(&save_path, data, generation))
}

/// Exports a text comparison report of the loaded buffers (File 1 vs
/// File 2 as it is in the editor, edits included).
#[tauri::command]
async fn export_comparison_report(
    output_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let is_txt = Path::new(&output_path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("txt"));
    if !is_txt {
        return Err("The report file must have the .txt extension".to_string());
    }
    let (f1, target, file1_path, file2_path, edited, saved_path) = {
        let buf = state.0.lock().map_err(lock_err)?;
        if !buf.loaded || buf.single_file_mode {
            return Err("Load two files to export a comparison report".to_string());
        }
        (
            buf.file1_bytes.clone(),
            buf.target_bytes.clone(),
            buf.file1_path.clone(),
            buf.file2_path.clone(),
            buf.target_bytes != buf.base_target_bytes,
            buf.saved_path.clone(),
        )
    };
    let (p1, p2) = (file1_path.clone(), file2_path.clone());
    let (summary, target) = blocking(move || {
        let mut summary = analyze_buffers(&f1, &target, false);
        engine::name_ecus(&mut summary, &p1, &p2);
        Ok((summary, target))
    })
    .await?;

    let name_of = |p: &str| {
        Path::new(p)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| p.to_string())
    };

    // The compared File 2 is the editor buffer: flag it if it was modified.
    let file2_label = if !edited {
        name_of(&file2_path)
    } else if !saved_path.is_empty() && target_matches_disk(&saved_path, &target) {
        format!(
            "{} (edited, saved as {})",
            name_of(&file2_path),
            name_of(&saved_path)
        )
    } else {
        format!("{} (with unsaved edits)", name_of(&file2_path))
    };

    let mut out = String::new();
    out.push_str(concat!(
        "HexRegius v",
        env!("CARGO_PKG_VERSION"),
        " - Comparison report\n"
    ));
    out.push_str("=============================\n\n");
    out.push_str(&format!(
        "File 1: {} ({} bytes)\n",
        name_of(&file1_path),
        summary.file1_size
    ));
    out.push_str(&format!(
        "File 2: {} ({} bytes)\n",
        file2_label, summary.file2_size
    ));
    let ecu_line = |info: &ecu_id::EcuInfo| {
        let or_dash = |v: &Option<String>| v.clone().unwrap_or_else(|| "-".to_string());
        format!(
            "ECU {} | HW {} | SW {}",
            or_dash(&info.ecu_type),
            or_dash(&info.hw),
            or_dash(&info.sw)
        )
    };
    out.push_str(&format!("File 1 ECU: {}\n", ecu_line(&summary.file1_ecu)));
    if let Some(f2_ecu) = &summary.file2_ecu {
        out.push_str(&format!("File 2 ECU: {}\n", ecu_line(f2_ecu)));
        let mismatches = ecu_id::ecu_mismatches(&summary.file1_ecu, f2_ecu);
        if !mismatches.is_empty() {
            out.push_str("\n!!! WARNING: ECU MISMATCH between File 1 and File 2 !!!\n");
            for (label, v1, v2) in &mismatches {
                out.push_str(&format!(
                    "    {:<4} File 1: {:<24} File 2: {}\n",
                    label, v1, v2
                ));
            }
            out.push('\n');
        }
    }
    out.push_str(&format!("Different bytes: {}\n", summary.total_diff_bytes));
    out.push_str(&format!("Similarity: {:.2} %\n", summary.similarity_pct));
    out.push_str(&format!("Diff blocks: {}\n", summary.total_blocks));
    out.push_str(&format!(
        "Modified maps: {}\n\n",
        summary.map_candidates.len()
    ));
    out.push_str("Offset      Size     File 1 -> File 2   (max diff %; \"no %\": from 0)\n");
    out.push_str("--------------------------------------------------------------\n");
    for b in &summary.blocks {
        out.push_str(&format!(
            "0x{:06X}  {:>7}  {}  ->  {}  ({}){}\n",
            b.offset,
            b.length,
            b.file1_hex,
            b.file2_hex,
            pct_text(b.max_diff_pct),
            if b.is_map_candidate {
                format!("  [map {}x{}]", b.suggested_rows, b.suggested_cols)
            } else {
                String::new()
            }
        ));
    }
    if summary.total_blocks > summary.blocks.len() {
        out.push_str(&format!(
            "... {} more difference block(s) not listed (first {} only).\n",
            summary.total_blocks - summary.blocks.len(),
            summary.blocks.len()
        ));
    }

    blocking(move || engine::write_file_safely(Path::new(&output_path), out.as_bytes())).await
}

/// Max change of a block in the report. None: no percentage exists (the
/// changed bytes start from 0, or are past the end of one file).
fn pct_text(pct: Option<f64>) -> String {
    match pct {
        Some(p) => format!("{:.1} %", p),
        None => "no %".to_string(),
    }
}

/// Decodes a percent-encoded UTF-8 string (encodeURIComponent on the JS side:
/// IPC headers only carry ASCII, Windows paths do not).
fn percent_decode(s: &str) -> Result<String, String> {
    let invalid = || "Invalid save path".to_string();
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or_else(invalid)?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| invalid())?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| invalid())
}

fn target_matches_disk(path: &str, target: &[u8]) -> bool {
    std::fs::read(path).map(|d| d == target).unwrap_or(false)
}

/// Writes a map exported from the table (CSV text built by map-table.js) to
/// the path chosen in the save dialog. Only .csv files.
#[tauri::command]
async fn cmd_export_map_csv(output_path: String, contents: String) -> Result<(), String> {
    let is_csv = Path::new(&output_path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("csv"));
    if !is_csv {
        return Err("The export file must have the .csv extension".to_string());
    }
    // UTF-8 BOM: Excel then reads the units (°, λ...) correctly.
    blocking(move || {
        engine::write_file_safely(
            Path::new(&output_path),
            format!("\u{FEFF}{contents}").as_bytes(),
        )
    })
    .await
}

/// Applies the changes File 1 -> File 2 (the editor buffer, edits included)
/// to another file of the same ECU / software. Without `output_path`: only
/// reports what would be done; with it: also writes the patched file there
/// (never over File 1 or File 2). `expected`: fingerprint of the plan the
/// user confirmed; nothing is written if the ORI, the MOD or the target
/// changed since then.
#[tauri::command]
async fn cmd_apply_diff(
    target_path: String,
    output_path: Option<String>,
    expected: Option<String>,
    state: State<'_, AppState>,
) -> Result<patch::PatchPlan, String> {
    let (ori, modded, f1_path, f2_path) = {
        let buf = state.0.lock().map_err(lock_err)?;
        if !buf.loaded || buf.single_file_mode {
            return Err("Compare an ORI (File 1) with its MOD (File 2) first".to_string());
        }
        (
            buf.file1_bytes.clone(),
            buf.target_bytes.clone(),
            buf.file1_path.clone(),
            buf.file2_path.clone(),
        )
    };
    blocking(move || {
        let target = engine::read_dump(&target_path, "The target file")?;
        let (patched, mut plan) =
            patch::apply_diff_named(&ori, &modded, &target.bytes, &f1_path, &target_path)?;
        plan.target_warning = target.warning;
        if let Some(out) = output_path {
            if expected.as_deref().is_some_and(|e| e != plan.fingerprint) {
                return Err(
                    "The files changed since the check: nothing was written. Run Apply again."
                        .to_string(),
                );
            }
            if engine::same_file(&out, &f1_path) || engine::same_file(&out, &f2_path) {
                return Err(
                    "Choose another file name: File 1 and File 2 are never overwritten".to_string(),
                );
            }
            engine::write_file_safely(Path::new(&out), &patched)?;
        }
        Ok(plan)
    })
    .await
}

/// Largest project file read (a project holds paths, definitions and the
/// unsaved edits, never the files themselves).
const MAX_PROJECT_BYTES: u64 = 64 * 1024 * 1024;

fn check_project_ext(path: &str) -> Result<(), String> {
    let ok = Path::new(path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("hxr"));
    if ok {
        Ok(())
    } else {
        Err("A HexRegius project must have the .hxr extension".to_string())
    }
}

/// Reads a project file (.hxr, JSON built by project.js).
#[tauri::command]
async fn cmd_read_project(path: String) -> Result<String, String> {
    check_project_ext(&path)?;
    blocking(move || {
        let size = std::fs::metadata(&path)
            .map_err(|e| format!("Cannot read {}: {}", path, e))?
            .len();
        if size > MAX_PROJECT_BYTES {
            return Err(format!("{} is too large to be a HexRegius project", path));
        }
        std::fs::read_to_string(&path).map_err(|e| format!("Cannot read {}: {}", path, e))
    })
    .await
}

/// A project accepted for writing must open again: same limit as cmd_read_project.
fn check_project_size(len: usize) -> Result<(), String> {
    if len as u64 > MAX_PROJECT_BYTES {
        return Err(format!(
            "the project would be {} MB, more than the {} MB a project can hold \
             (too many unsaved edits). Save the edited binary first, then the project.",
            len.div_ceil(1024 * 1024),
            MAX_PROJECT_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

/// Writes a project file (.hxr), keeping a .bak of the first version.
/// Refused (nothing written) if it could not be read back.
#[tauri::command]
async fn cmd_write_project(path: String, contents: String) -> Result<(), String> {
    check_project_ext(&path)?;
    check_project_size(contents.len())?;
    blocking(move || engine::write_file_safely(Path::new(&path), contents.as_bytes())).await
}

/// Largest A2L file read.
const MAX_A2L_BYTES: u64 = 512 * 1024 * 1024;

/// Imports an A2L (ASAP2) file: its maps placed in the edited buffer.
/// `base`: address of file offset 0 (None = detected).
#[tauri::command]
async fn cmd_import_a2l(
    path: String,
    base: Option<u64>,
    state: State<'_, AppState>,
) -> Result<a2l::A2lImport, String> {
    let buf = {
        let b = state.0.lock().map_err(lock_err)?;
        if !b.loaded {
            return Err("Open the dump first, then import its A2L".to_string());
        }
        b.target_bytes.clone()
    };
    blocking(move || {
        let size = std::fs::metadata(&path)
            .map_err(|e| format!("Cannot read {}: {}", path, e))?
            .len();
        if size > MAX_A2L_BYTES {
            return Err(format!("{} is too large for an A2L file", path));
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("Cannot read {}: {}", path, e))?;
        a2l::import(&a2l::decode_text(bytes), &buf, base)
    })
    .await
}

/// Imports a TunerPro XDF: its tables, constants and flags placed in the
/// edited buffer. Read only: nothing is written, to the BIN or elsewhere.
/// `path`: the XDF file; `text`: an XDF kept in a project (reopened without
/// the original file). The result carries the XDF text for projects.
#[tauri::command]
async fn cmd_import_xdf(
    path: Option<String>,
    text: Option<String>,
    state: State<'_, AppState>,
) -> Result<xdf::XdfImport, String> {
    let buf = {
        let b = state.0.lock().map_err(lock_err)?;
        if !b.loaded {
            return Err("Open the BIN first, then import its XDF".to_string());
        }
        b.target_bytes.clone()
    };
    blocking(move || {
        let text = match (text, path) {
            (Some(text), _) => text,
            (None, Some(path)) => {
                let size = std::fs::metadata(&path)
                    .map_err(|e| format!("Cannot read {}: {}", path, e))?
                    .len();
                if size > xdf::MAX_XDF_BYTES as u64 {
                    return Err(format!("{} is too large for an XDF file", path));
                }
                let bytes =
                    std::fs::read(&path).map_err(|e| format!("Cannot read {}: {}", path, e))?;
                xdf::decode(bytes)?
            }
            (None, None) => return Err("No XDF to import".to_string()),
        };
        let mut r = xdf::import(&text, &buf)?;
        if text.len() <= xdf::MAX_EMBED_BYTES {
            r.text = Some(text);
        }
        Ok(r)
    })
    .await
}

/// Where the installed extensions are kept.
fn extensions_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("extensions"))
        .map_err(|e| format!("Cannot find the folder of the extensions: {}", e))
}

#[tauri::command]
async fn cmd_list_extensions(app: AppHandle) -> Result<Vec<extensions::Installed>, String> {
    let dir = extensions_dir(&app)?;
    blocking(move || extensions::list(&dir)).await
}

/// Installs an extension (.hxe), or replaces its installed version.
#[tauri::command]
async fn cmd_install_extension(
    path: String,
    app: AppHandle,
) -> Result<extensions::Manifest, String> {
    let dir = extensions_dir(&app)?;
    blocking(move || extensions::install(&dir, &path)).await
}

#[tauri::command]
async fn cmd_remove_extension(id: String, app: AppHandle) -> Result<(), String> {
    let dir = extensions_dir(&app)?;
    blocking(move || extensions::remove(&dir, &id)).await
}

/// Makes a patch extension from the comparison: the zones of `draft`, with
/// their bytes in File 1 (ORI) and in the edited buffer (MOD, sent just
/// before through cmd_sync_target_buffer), saved as `output_path` (.hxe).
#[tauri::command]
async fn cmd_create_patch_extension(
    draft: extensions::PatchDraft,
    output_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (ori, modded) = {
        let buf = state.0.lock().map_err(lock_err)?;
        if !buf.loaded || buf.single_file_mode {
            return Err("Compare an ORI (File 1) with its MOD (File 2) first".to_string());
        }
        (buf.file1_bytes.clone(), buf.target_bytes.clone())
    };
    let is_hxe = Path::new(&output_path)
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(extensions::FILE_EXT));
    if !is_hxe {
        return Err("An extension must have the .hxe extension".to_string());
    }
    blocking(move || {
        let package = extensions::create_patch(draft, &ori, &modded)?;
        engine::write_file_safely(Path::new(&output_path), &package)
    })
    .await
}

/// The edited buffer (sent just before through cmd_sync_target_buffer), its
/// file name and its ECU identification, for the extensions.
fn dump_for_extensions(state: &State<'_, AppState>) -> Result<(Vec<u8>, String), String> {
    let buf = state.0.lock().map_err(lock_err)?;
    if !buf.loaded {
        return Err("Open a dump first".to_string());
    }
    let path = if buf.single_file_mode {
        buf.file1_path.clone()
    } else {
        buf.file2_path.clone()
    };
    Ok((buf.target_bytes.clone(), path))
}

fn describe_dump(dump: &[u8], path: &str) -> (String, ecu_id::EcuInfo) {
    let mut ecu = ecu_id::identify_ecu(dump);
    ecu_id::refine_with_file_name(&mut ecu, path);
    let name = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    (name, ecu)
}

/// Runs an installed extension on the edited buffer. Nothing is written: the
/// changes it proposes go back to the UI, which applies the ones the user keeps.
#[tauri::command]
async fn cmd_run_extension(
    id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<extensions::Proposal, String> {
    let dir = extensions_dir(&app)?;
    let (dump, path) = dump_for_extensions(&state)?;
    blocking(move || {
        let (name, ecu) = describe_dump(&dump, &path);
        extensions::run(&dir, &id, &dump, &name, &ecu)
    })
    .await
}

/// Runs an extension file that is not installed (found by a folder scan).
#[tauri::command]
async fn cmd_run_extension_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<extensions::Proposal, String> {
    let (dump, dump_path) = dump_for_extensions(&state)?;
    blocking(move || {
        let (name, ecu) = describe_dump(&dump, &dump_path);
        extensions::run_file(&path, &dump, &name, &ecu)
    })
    .await
}

/// Tries every extension (.hxe) of a folder and of its subfolders on the
/// edited buffer: which ones have changes for it. Nothing is written.
#[tauri::command]
async fn cmd_scan_extensions(
    folder: String,
    state: State<'_, AppState>,
) -> Result<extensions::ScanReport, String> {
    let (dump, path) = dump_for_extensions(&state)?;
    blocking(move || {
        let (name, ecu) = describe_dump(&dump, &path);
        extensions::scan(Path::new(&folder), &dump, &name, &ecu)
    })
    .await
}

/// Address of the official repository, shown on the home screen and in About.
const REPO_URL: &str = "https://github.com/Hippo-Regius/HexRegius";

/// Opens the source repository in the default browser. The URL is fixed
/// here, never taken from the UI, so this cannot be used to launch anything
/// else.
#[tauri::command]
fn cmd_open_repo() -> Result<(), String> {
    #[cfg(windows)]
    let mut cmd = std::process::Command::new("explorer");
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(REPO_URL)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Cannot open the browser: {}", e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        // Window title with the version number (the one from package.json,
        // picked up by tauri.conf.json): "HexRegius v0.2.0".
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let title = format!("HexRegius v{}", app.package_info().version);
                let _ = win.set_title(&title);
            }
            // Updates (updater.js): latest.json of the latest GitHub release,
            // installer checked against the public key of tauri.conf.json.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_loaded_buffer,
            cmd_load_binaries,
            cmd_reanalyze_buffer,
            cmd_sync_target_buffer,
            cmd_save_edited_file,
            export_comparison_report,
            cmd_export_map_csv,
            cmd_apply_diff,
            cmd_read_project,
            cmd_write_project,
            cmd_import_a2l,
            cmd_import_xdf,
            cmd_list_extensions,
            cmd_install_extension,
            cmd_create_patch_extension,
            cmd_remove_extension,
            cmd_run_extension,
            cmd_run_extension_file,
            cmd_scan_extensions,
            cmd_open_repo
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_path_header_is_decoded() {
        assert_eq!(
            percent_decode("C%3A%5CDumps%5Cmo%CC%88d%C3%A9%20v2.bin").unwrap(),
            "C:\\Dumps\\mo\u{308}dé v2.bin"
        );
        assert!(percent_decode("bad%2").is_err());
        assert!(percent_decode("bad%zz").is_err());
        assert!(percent_decode("%FF").is_err(), "not UTF-8");
    }

    #[test]
    fn projects_written_are_projects_readable() {
        assert!(check_project_size(MAX_PROJECT_BYTES as usize).is_ok());
        assert!(check_project_size(MAX_PROJECT_BYTES as usize + 1).is_err());
    }
}
