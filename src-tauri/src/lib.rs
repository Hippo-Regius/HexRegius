mod engine;

use engine::{
    analyze_buffers, decode_map_3d_from_slices, get_2d_window_from_disk,
    get_2d_window_from_slices, get_hex_window_from_slices, AppState, BatchEditResult,
    CompareSummary, DecodedMap3D, DiffBlock, EditorStatus, HexRow, UndoRedoResult, Window2DData,
};
use std::fs;
use std::path::Path;
use tauri::ipc::{InvokeBody, Response};
use tauri::State;

// ---------------------------------------------------------------------------
// Commandes utilisees par l'interface (main.js)
// ---------------------------------------------------------------------------

/// Lit un fichier binaire et le renvoie tel quel (ArrayBuffer cote JavaScript).
#[tauri::command]
fn read_binary_file(path: String) -> Result<Response, String> {
    let data = fs::read(&path).map_err(|e| format!("Lecture impossible de {} : {}", path, e))?;
    Ok(Response::new(data))
}

/// Renvoie un buffer deja charge dans AppState (evite de relire le disque).
#[tauri::command]
fn cmd_get_loaded_buffer(which: String, state: State<'_, AppState>) -> Result<Response, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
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

/// Detecte les cartographies candidates dans un seul fichier.
// Commande asynchrone : executee hors du thread principal pour ne pas geler l'interface.
#[tauri::command]
async fn scan_single_file_maps(data: Vec<u8>) -> Vec<DiffBlock> {
    analyze_buffers(&[], &data, true).map_candidates
}

/// Compare deux fichiers et renvoie blocs de differences, cartographies et similarite.
// Commande asynchrone : executee hors du thread principal pour ne pas geler l'interface.
#[tauri::command]
async fn compare_binaries(file1_path: String, file2_path: String) -> Result<CompareSummary, String> {
    let f1 = fs::read(&file1_path)
        .map_err(|e| format!("Lecture impossible de {} : {}", file1_path, e))?;
    let f2 = fs::read(&file2_path)
        .map_err(|e| format!("Lecture impossible de {} : {}", file2_path, e))?;
    Ok(analyze_buffers(&f1, &f2, false))
}

/// Enregistre le contenu modifie dans un nouveau fichier.
#[tauri::command]
fn save_binary_file(path: String, data: Vec<u8>) -> Result<(), String> {
    fs::write(&path, &data).map_err(|e| format!("Enregistrement impossible de {} : {}", path, e))
}

/// Exporte un rapport texte de comparaison (utilise les buffers en memoire si disponibles).
// Commande asynchrone : executee hors du thread principal pour ne pas geler l'interface.
#[tauri::command]
async fn export_comparison_report(
    file1_path: String,
    file2_path: String,
    output_path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let summary = {
        let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
        if buf.matches_paths(&file1_path, Some(&file2_path)) {
            analyze_buffers(&buf.file1_bytes, &buf.target_bytes, false)
        } else {
            drop(buf);
            let f1 = fs::read(&file1_path)
                .map_err(|e| format!("Lecture impossible de {} : {}", file1_path, e))?;
            let f2 = fs::read(&file2_path)
                .map_err(|e| format!("Lecture impossible de {} : {}", file2_path, e))?;
            analyze_buffers(&f1, &f2, false)
        }
    };

    let name_of = |p: &str| {
        Path::new(p)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| p.to_string())
    };

    let mut out = String::new();
    out.push_str("HexRegius - Rapport de comparaison\n");
    out.push_str("==================================\n\n");
    out.push_str(&format!("Fichier 1 : {} ({} octets)\n", name_of(&file1_path), summary.file1_size));
    out.push_str(&format!("Fichier 2 : {} ({} octets)\n", name_of(&file2_path), summary.file2_size));
    out.push_str(&format!("Octets differents : {}\n", summary.total_diff_bytes));
    out.push_str(&format!("Similarite : {:.2} %\n", summary.similarity_pct));
    out.push_str(&format!("Blocs de differences : {}\n", summary.blocks.len()));
    out.push_str(&format!("Cartographies candidates : {}\n\n", summary.map_candidates.len()));
    out.push_str("Offset      Taille   Fichier 1 -> Fichier 2   (ecart max %)\n");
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
                format!("  [carto {}x{}]", b.suggested_rows, b.suggested_cols)
            } else {
                String::new()
            }
        ));
    }

    fs::write(&output_path, out)
        .map_err(|e| format!("Export impossible vers {} : {}", output_path, e))
}

// Commande asynchrone : executee hors du thread principal pour ne pas geler l'interface.
#[tauri::command]
async fn cmd_load_binaries(
    file1_path: String,
    file2_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<CompareSummary, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.load_files(&file1_path, file2_path.as_deref())
}

// Commande asynchrone : executee hors du thread principal pour ne pas geler l'interface.
#[tauri::command]
async fn cmd_reanalyze_buffer(state: State<'_, AppState>) -> Result<CompareSummary, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.reanalyze()
}

#[tauri::command]
fn cmd_get_hex_window(
    file1_path: String,
    file2_path: Option<String>,
    start_row: usize,
    row_count: usize,
    state: State<'_, AppState>,
) -> Result<Vec<HexRow>, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    if buf.matches_paths(&file1_path, file2_path.as_deref()) {
        return Ok(get_hex_window_from_slices(
            &buf.file1_bytes,
            &buf.target_bytes,
            &buf.base_target_bytes,
            buf.single_file_mode,
            start_row,
            row_count,
        ));
    }
    drop(buf);

    let f1 = fs::read(file1_path).map_err(|e| e.to_string())?;
    match file2_path {
        Some(p2) if !p2.trim().is_empty() => {
            let f2 = fs::read(p2).map_err(|e| e.to_string())?;
            Ok(get_hex_window_from_slices(
                &f1, &f2, &f2, false, start_row, row_count,
            ))
        }
        _ => Ok(get_hex_window_from_slices(
            &f1, &f1, &f1, true, start_row, row_count,
        )),
    }
}

#[tauri::command]
fn cmd_get_2d_window(
    file1_path: String,
    file2_path: Option<String>,
    start_offset: usize,
    byte_count: usize,
    bit_mode: String,
    endian: String,
    state: State<'_, AppState>,
) -> Result<Window2DData, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    if buf.matches_paths(&file1_path, file2_path.as_deref()) {
        return Ok(get_2d_window_from_slices(
            &buf.file1_bytes,
            &buf.target_bytes,
            buf.single_file_mode,
            start_offset,
            byte_count,
            &bit_mode,
            &endian,
        ));
    }
    drop(buf);

    get_2d_window_from_disk(
        &file1_path,
        file2_path.as_deref(),
        start_offset,
        byte_count,
        &bit_mode,
        &endian,
    )
}

#[tauri::command]
fn cmd_decode_map_3d(
    file1_path: String,
    file2_path: Option<String>,
    offset: usize,
    length: usize,
    bit_mode: String,
    forced_cols: usize,
    state: State<'_, AppState>,
) -> Result<DecodedMap3D, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    if buf.matches_paths(&file1_path, file2_path.as_deref()) {
        return decode_map_3d_from_slices(
            &buf.file1_bytes,
            &buf.target_bytes,
            buf.single_file_mode,
            offset,
            length,
            &bit_mode,
            forced_cols,
        );
    }
    drop(buf);

    let f1 = fs::read(file1_path).map_err(|e| e.to_string())?;
    match file2_path {
        Some(p2) if !p2.trim().is_empty() => {
            let f2 = fs::read(p2).map_err(|e| e.to_string())?;
            decode_map_3d_from_slices(&f1, &f2, false, offset, length, &bit_mode, forced_cols)
        }
        _ => decode_map_3d_from_slices(&f1, &f1, true, offset, length, &bit_mode, forced_cols),
    }
}

#[tauri::command]
fn cmd_edit_byte(
    offset: usize,
    value: u8,
    state: State<'_, AppState>,
) -> Result<EditorStatus, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.edit_byte(offset, value)
}

#[tauri::command]
fn cmd_undo(state: State<'_, AppState>) -> Result<UndoRedoResult, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.undo()
}

#[tauri::command]
fn cmd_redo(state: State<'_, AppState>) -> Result<UndoRedoResult, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.redo()
}

#[tauri::command]
fn cmd_find_bytes(
    pattern: Vec<u8>,
    start_offset: usize,
    backward: bool,
    state: State<'_, AppState>,
) -> Result<Option<usize>, String> {
    let buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.find_bytes(&pattern, start_offset, backward)
}

#[tauri::command]
fn cmd_replace_bytes(
    find_pattern: Vec<u8>,
    replace_pattern: Vec<u8>,
    offset: usize,
    replace_all: bool,
    state: State<'_, AppState>,
) -> Result<BatchEditResult, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.replace_bytes(&find_pattern, &replace_pattern, offset, replace_all)
}

#[tauri::command]
fn cmd_fill_range(
    start_offset: usize,
    end_offset: usize,
    fill_byte: u8,
    state: State<'_, AppState>,
) -> Result<BatchEditResult, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.fill_range(start_offset, end_offset, fill_byte)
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
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.sync_target(data.clone())
}

#[tauri::command]
fn cmd_save_edited_file(
    save_path: String,
    state: State<'_, AppState>,
) -> Result<EditorStatus, String> {
    let mut buf = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
    buf.save_edited_file(&save_path)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_binary_file,
            cmd_get_loaded_buffer,
            scan_single_file_maps,
            compare_binaries,
            save_binary_file,
            export_comparison_report,
            cmd_load_binaries,
            cmd_reanalyze_buffer,
            cmd_get_hex_window,
            cmd_get_2d_window,
            cmd_decode_map_3d,
            cmd_edit_byte,
            cmd_undo,
            cmd_redo,
            cmd_find_bytes,
            cmd_replace_bytes,
            cmd_fill_range,
            cmd_sync_target_buffer,
            cmd_save_edited_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}