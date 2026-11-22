mod ecu_id;
mod engine;
mod maps;

use engine::{AppState, CompareSummary, EditorStatus, LoadedFiles, analyze_buffers};
use std::path::Path;
use tauri::ipc::{InvokeBody, Response};
use tauri::{AppHandle, Emitter, State};

// ---------------------------------------------------------------------------
// Commandes utilisees par l'interface (main.js).
//
// L'interface est la source de verite des modifications (edition, annuler,
// retablir, remplacer, remplir). Le Rust ne fait que charger, analyser,
// enregistrer et exporter ; il recoit le buffer edite via cmd_sync_target_buffer.
// ---------------------------------------------------------------------------

fn lock_err<T>(_: T) -> String {
    "State lock poisoned".to_string()
}

/// Renvoie un buffer deja charge dans AppState (evite de relire le disque).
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

/// Charge un ou deux fichiers et les analyse.
// Asynchrone et sans verrou pendant la lecture / l'analyse : l'interface et
// les autres commandes ne sont jamais bloquees.
#[tauri::command]
async fn cmd_load_binaries(
    file1_path: String,
    file2_path: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<CompareSummary, String> {
    // Etapes envoyees a la barre de chargement de l'interface (load-progress.js).
    let _ = app.emit("load-progress", "read");
    let files = LoadedFiles::read(&file1_path, file2_path.as_deref())?;
    let _ = app.emit("load-progress", "analyze");
    let summary = files.analyze();
    state.0.lock().map_err(lock_err)?.install(files);
    Ok(summary)
}

/// Re-analyse le buffer edite (envoye juste avant par cmd_sync_target_buffer).
#[tauri::command]
async fn cmd_reanalyze_buffer(state: State<'_, AppState>) -> Result<CompareSummary, String> {
    let (f1, target, single) = state.0.lock().map_err(lock_err)?.analysis_input()?;
    Ok(analyze_buffers(&f1, &target, single))
}

/// Recoit le buffer edite de l'interface (corps binaire brut, sans JSON) et
/// remplace la copie Rust. Appele avant chaque sauvegarde / re-analyse / export.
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

#[tauri::command]
fn cmd_save_edited_file(
    save_path: String,
    state: State<'_, AppState>,
) -> Result<EditorStatus, String> {
    let mut buf = state.0.lock().map_err(lock_err)?;
    buf.save_edited_file(&save_path)
}

/// Exporte un rapport texte de comparaison des buffers charges (File 1 vs
/// File 2 tel qu'il est dans l'editeur, modifications comprises).
#[tauri::command]
async fn export_comparison_report(
    output_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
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
    let summary = analyze_buffers(&f1, &target, false);

    let name_of = |p: &str| {
        Path::new(p)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| p.to_string())
    };

    // Le Fichier 2 compare est le buffer de l'editeur : on le signale s'il a ete modifie.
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
    out.push_str(&format!("Diff blocks: {}\n", summary.blocks.len()));
    out.push_str(&format!(
        "Modified maps: {}\n\n",
        summary.map_candidates.len()
    ));
    out.push_str("Offset      Size     File 1 -> File 2   (max diff %)\n");
    out.push_str("--------------------------------------------------------------\n");
    for b in &summary.blocks {
        out.push_str(&format!(
            "0x{:06X}  {:>7}  {}  ->  {}  ({:.1} %){}\n",
            b.offset,
            b.length,
            b.file1_hex,
            b.file2_hex,
            b.max_diff_pct,
            if b.is_map_candidate {
                format!("  [map {}x{}]", b.suggested_rows, b.suggested_cols)
            } else {
                String::new()
            }
        ));
    }

    std::fs::write(&output_path, out)
        .map_err(|e| format!("Cannot export report to {}: {}", output_path, e))
}

fn target_matches_disk(path: &str, target: &[u8]) -> bool {
    std::fs::read(path).map(|d| d == target).unwrap_or(false)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        // Titre de la fenetre avec le numero de version (celui de package.json,
        // repris par tauri.conf.json) : "HexRegius v0.2.0".
        .setup(|app| {
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                let title = format!("HexRegius v{}", app.package_info().version);
                let _ = win.set_title(&title);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd_get_loaded_buffer,
            cmd_load_binaries,
            cmd_reanalyze_buffer,
            cmd_sync_target_buffer,
            cmd_save_edited_file,
            export_comparison_report
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
