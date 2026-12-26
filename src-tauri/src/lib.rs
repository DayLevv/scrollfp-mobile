mod bridge;
mod error;
mod extractor;
mod models;
mod mpv_dyn;
mod mpv_slot;
mod player_pool;
mod prefetch;
mod win_viewport;

use crate::bridge::{BridgeExtractor, ExtensionBridge};
use crate::error::AppResult;
use crate::extractor::{HtmlExtractor, HtmlExtractorConfig, MockExtractor, WebExtractor};
use crate::models::{AspectMode, BridgeStatus, FeedItem, MediaKind, PlayerEvent, PoolSnapshot};
use crate::mpv_slot::MpvSlot;
use crate::player_pool::PlayerPool;
use crate::prefetch::PrefetchQueue;
use crate::win_viewport::WinViewport;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::Mutex;

const PLAYER_EVENT_CHANNEL: &str = "player://event";

struct AppState {
    pool: Arc<Mutex<PlayerPool>>,
    prefetch: Arc<PrefetchQueue>,
    viewport: Arc<WinViewport>,
    bridge: Arc<ExtensionBridge>,
}

fn emit_event(app: &AppHandle, event: PlayerEvent) {
    let _ = app.emit(PLAYER_EVENT_CHANNEL, event);
}

#[tauri::command]
async fn attach_mpv_viewport(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    #[cfg(target_os = "windows")]
    {
        let already_native = state.pool.lock().await.is_native_mpv();
        if already_native {
            state.viewport.sync_geometry();
            return Ok(());
        }

        let Some(window) = app.get_webview_window("main") else {
            return Ok(());
        };
        let main_hwnd_val = window
            .hwnd()
            .map_err(|e| crate::error::AppError::Viewport(e.to_string()))?
            .0 as isize;

        // 1. WAJIB buat host window + 3 child HWND di MAIN GUI THREAD agar antrean pesan
        //    Win32 selalu dipompa dan tidak pernah deadlock (`Not Responding`).
        let viewport = Arc::clone(&state.viewport);
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let res = viewport.init_on_main_thread(main_hwnd_val);
            let _ = tx.send(res);
        })
        .map_err(|e| crate::error::AppError::Viewport(e.to_string()))?;

        let hwnds = rx
            .await
            .map_err(|e| crate::error::AppError::Viewport(e.to_string()))??;

        // 2. Jalankan `mpv_initialize()` di background thread (`spawn_blocking`)
        //    agar main GUI thread bebas melayani pesan Win32 dari thread VO libmpv.
        let (mpv_lib, cache_secs) = {
            let pool = state.pool.lock().await;
            (pool.mpv_lib(), pool.slot_cache_secs())
        };

        if let Some(lib) = mpv_lib {
            let instances = tokio::task::spawn_blocking(move || {
                let mut out = [None, None, None];
                for idx in 0..3 {
                    match MpvSlot::build_native_instance(
                        Arc::clone(&lib),
                        idx,
                        hwnds[idx],
                        cache_secs[idx],
                    ) {
                        Ok(inst) => out[idx] = Some(inst),
                        Err(err) => eprintln!("[libmpv] slot #{idx} gagal init: {err}"),
                    }
                }
                out
            })
            .await
            .map_err(|e| crate::error::AppError::Player(e.to_string()))?;

            let mut pool = state.pool.lock().await;
            pool.attach_native_instances(hwnds, instances);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, state);
    }
    Ok(())
}

#[tauri::command]
async fn fetch_feed_page(
    state: State<'_, AppState>,
    page: u32,
) -> AppResult<Vec<FeedItem>> {
    match state.prefetch.fetch_page(page).await {
        Ok(items) => Ok(items),
        Err(err) => {
            eprintln!("[fetch_feed_page] error halaman {page}: {err}");
            Err(err)
        }
    }
}

#[tauri::command]
async fn init_feed(
    app: AppHandle,
    state: State<'_, AppState>,
    items: Vec<FeedItem>,
) -> AppResult<PoolSnapshot> {
    state.bridge.register_items(&items).await;
    let mut pool = state.pool.lock().await;
    pool.init_feed(items)?;
    let prefetch_snap = state.prefetch.snapshot_for(pool.items(), pool.active_index()).await;
    let snapshot = pool.snapshot(prefetch_snap);
    emit_event(&app, PlayerEvent::PoolUpdated { snapshot: snapshot.clone() });
    Ok(snapshot)
}

#[tauri::command]
async fn append_feed_items(
    app: AppHandle,
    state: State<'_, AppState>,
    items: Vec<FeedItem>,
) -> AppResult<PoolSnapshot> {
    state.bridge.register_items(&items).await;
    let mut pool = state.pool.lock().await;
    pool.append_items(items);
    let prefetch_snap = state.prefetch.snapshot_for(pool.items(), pool.active_index()).await;
    let snapshot = pool.snapshot(prefetch_snap);
    emit_event(&app, PlayerEvent::PoolUpdated { snapshot: snapshot.clone() });
    Ok(snapshot)
}

#[tauri::command]
async fn set_active_index(
    app: AppHandle,
    state: State<'_, AppState>,
    index: usize,
) -> AppResult<PoolSnapshot> {
    // Pastikan item aktif memiliki video_url yang sudah ter-resolve bila menggunakan lazy token.
    let target_item = {
        let pool = state.pool.lock().await;
        pool.items().get(index).cloned()
    };

    if let Some(item) = target_item {
        state.bridge.register_items(std::slice::from_ref(&item)).await;
        if !item.is_resolved() {
            if let Ok(resolved) = state.prefetch.resolve_now(&item).await {
                state.bridge.register_items(std::slice::from_ref(&resolved)).await;
                let mut pool = state.pool.lock().await;
                pool.update_resolved_item(&resolved);
                emit_event(&app, PlayerEvent::ItemResolved { item: resolved });
            }
        }
    }

    let (active_item_id, active_slot_id, is_native, is_video, items_copy, keep_ids, snapshot) = {
        let mut pool = state.pool.lock().await;
        let (item_id, slot_id) = pool.activate(index)?;
        let is_native = pool.is_native_mpv();
        let is_video = pool
            .items()
            .get(pool.active_index())
            .map(|i| i.media_kind == MediaKind::Video)
            .unwrap_or(true);
        let items_copy = pool.items().to_vec();
        let keep_ids = pool.keep_window_ids();
        let prefetch_snap = state.prefetch.snapshot_for(&items_copy, pool.active_index()).await;
        let snapshot = pool.snapshot(prefetch_snap);
        (item_id, slot_id, is_native, is_video, items_copy, keep_ids, snapshot)
    };

    // Bersihkan cache prefetch yang jauh di luar jendela aktif.
    state.prefetch.evict_outside(&keep_ids).await;

    // Jadwalkan prefetch N+1..=N+4 di latar belakang.
    let app_for_prefetch = app.clone();
    let pool_for_prefetch = Arc::clone(&state.pool);
    let prefetch_for_cb = Arc::clone(&state.prefetch);
    state.prefetch.schedule_window(items_copy, index, move |resolved| {
        let app_cb = app_for_prefetch.clone();
        let pool_cb = Arc::clone(&pool_for_prefetch);
        let prefetch_cb = Arc::clone(&prefetch_for_cb);
        tokio::spawn(async move {
            let snapshot = {
                let mut pool = pool_cb.lock().await;
                pool.update_resolved_item(&resolved);
                let _ = pool.preload_if_next(&resolved);
                let pf = prefetch_cb.snapshot_for(pool.items(), pool.active_index()).await;
                pool.snapshot(pf)
            };
            emit_event(&app_cb, PlayerEvent::ItemResolved { item: resolved });
            emit_event(&app_cb, PlayerEvent::PoolUpdated { snapshot });
        });
    });

    emit_event(&app, PlayerEvent::PoolUpdated { snapshot: snapshot.clone() });

    if is_native && is_video {
        // Polling ringan (150ms, maks 12s) agar hemat CPU/laptop; deteksi gagal lebih cepat
        // (`idle_active && time_pos < 0`) + retry sekali tanpa Cookie lalu kirim PlaybackError.
        let app_watch = app.clone();
        let pool_watch = Arc::clone(&state.pool);
        let prefetch_watch = Arc::clone(&state.prefetch);
        let item_watch = active_item_id.clone();
        tokio::spawn(async move {
            let mut retried_no_cookie = false;
            let mut retry_tick_floor = 8u32;
            let mut resolved_ready = false;
            for tick in 0..80u32 {
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                let (ready, still_active, snap, failure_msg, did_retry) = {
                    let mut pool = pool_watch.lock().await;
                    let still_active = pool
                        .items()
                        .get(pool.active_index())
                        .map(|i| i.id == item_watch)
                        .unwrap_or(false);
                    if !still_active {
                        break;
                    }
                    let ready = pool.is_current_first_frame_ready(&item_watch);
                    let mut failure_msg = None;
                    let mut did_retry = false;
                    if !ready && tick >= retry_tick_floor {
                        if let Some((failed, diag)) = pool.current_failure_diag(&item_watch) {
                            if failed {
                                if !retried_no_cookie && pool.retry_current_without_cookies(&item_watch) {
                                    did_retry = true;
                                } else {
                                    failure_msg = Some(format!(
                                        "Stream gagal dimuat oleh libmpv ({diag})"
                                    ));
                                }
                            }
                        }
                    }
                    let snap = if ready || failure_msg.is_some() || did_retry || tick % 8 == 0 {
                        let pf = prefetch_watch
                            .snapshot_for(pool.items(), pool.active_index())
                            .await;
                        Some(pool.snapshot(pf))
                    } else {
                        None
                    };
                    (ready, still_active, snap, failure_msg, did_retry)
                };
                if !still_active {
                    break;
                }
                if did_retry {
                    retried_no_cookie = true;
                    retry_tick_floor = tick + 8;
                    if let Some(snapshot) = snap {
                        emit_event(&app_watch, PlayerEvent::PoolUpdated { snapshot });
                    }
                    continue;
                }
                if let Some(snapshot) = snap {
                    emit_event(&app_watch, PlayerEvent::PoolUpdated { snapshot });
                }
                if ready {
                    resolved_ready = true;
                    emit_event(
                        &app_watch,
                        PlayerEvent::FirstFrameReady {
                            item_id: item_watch.clone(),
                            slot_id: active_slot_id,
                        },
                    );
                    break;
                }
                if let Some(message) = failure_msg {
                    eprintln!("[libmpv] playback_error {item_watch}: {message}");
                    emit_event(
                        &app_watch,
                        PlayerEvent::PlaybackError {
                            item_id: item_watch.clone(),
                            message,
                        },
                    );
                    resolved_ready = true;
                    break;
                }
            }
            if !resolved_ready {
                let (still_active, diag) = {
                    let pool = pool_watch.lock().await;
                    let still = pool
                        .items()
                        .get(pool.active_index())
                        .map(|i| i.id == item_watch)
                        .unwrap_or(false);
                    let diag = pool
                        .current_failure_diag(&item_watch)
                        .map(|(_, s)| s)
                        .unwrap_or_default();
                    (still, diag)
                };
                if still_active {
                    let message = format!("Timeout menunggu frame pertama libmpv ({diag})");
                    eprintln!("[libmpv] playback_error {item_watch}: {message}");
                    emit_event(
                        &app_watch,
                        PlayerEvent::PlaybackError {
                            item_id: item_watch.clone(),
                            message,
                        },
                    );
                }
            }
        });
    } else {
        emit_event(
            &app,
            PlayerEvent::FirstFrameReady {
                item_id: active_item_id,
                slot_id: active_slot_id,
            },
        );
    }

    Ok(snapshot)
}

#[tauri::command]
async fn toggle_pause(state: State<'_, AppState>) -> AppResult<bool> {
    let mut pool = state.pool.lock().await;
    pool.toggle_pause()
}

#[tauri::command]
async fn toggle_mute(state: State<'_, AppState>) -> AppResult<bool> {
    let mut pool = state.pool.lock().await;
    pool.toggle_mute()
}

#[tauri::command]
async fn set_aspect_mode(state: State<'_, AppState>, mode: AspectMode) -> AppResult<AspectMode> {
    let mut pool = state.pool.lock().await;
    pool.set_aspect_mode(mode)
}

#[tauri::command]
async fn get_pool_state(state: State<'_, AppState>) -> AppResult<PoolSnapshot> {
    let pool = state.pool.lock().await;
    let prefetch_snap = state.prefetch.snapshot_for(pool.items(), pool.active_index()).await;
    Ok(pool.snapshot(prefetch_snap))
}

#[tauri::command]
async fn get_bridge_status(state: State<'_, AppState>) -> AppResult<BridgeStatus> {
    Ok(state.bridge.status().await)
}

#[tauri::command]
async fn clear_extension_feed(
    app: AppHandle,
    state: State<'_, AppState>,
) -> AppResult<BridgeStatus> {
    state.prefetch.clear().await;
    let pool_snapshot = {
        let mut pool = state.pool.lock().await;
        pool.init_feed(Vec::new())?;
        pool.snapshot(Vec::new())
    };
    let status = state.bridge.clear_session().await;
    emit_event(&app, PlayerEvent::FeedCleared);
    emit_event(&app, PlayerEvent::PoolUpdated { snapshot: pool_snapshot });
    Ok(status)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Fallback extractor opsional via env `FEED_BASE_URL` (mis. `https://situs.example`).
    // Jalur utama sekarang lewat `ExtensionBridge` (browser extension -> 127.0.0.1:47821).
    let fallback_extractor: Arc<dyn WebExtractor> = match std::env::var("FEED_BASE_URL") {
        Ok(base_url) if !base_url.trim().is_empty() => {
            Arc::new(HtmlExtractor::new(HtmlExtractorConfig::for_base_url(base_url)))
        }
        _ => Arc::new(MockExtractor),
    };
    let bridge = ExtensionBridge::from_env();
    let extractor: Arc<dyn WebExtractor> =
        Arc::new(BridgeExtractor::new(Arc::clone(&bridge), fallback_extractor));

    let viewport = Arc::new(WinViewport::new());
    let prefetch =
        Arc::new(PrefetchQueue::new(extractor).expect("gagal membuat HTTP prefetch client"));
    let mut initial_pool =
        PlayerPool::new(Arc::clone(&viewport)).expect("gagal inisialisasi player pool");
    let (proxy_port, proxy_token) = bridge.proxy_config();
    initial_pool.set_video_proxy(proxy_port, proxy_token);
    let pool = Arc::new(Mutex::new(initial_pool));

    let viewport_for_events = Arc::clone(&viewport);
    let bridge_for_setup = Arc::clone(&bridge);
    let pool_for_setup = Arc::clone(&pool);
    let prefetch_for_setup = Arc::clone(&prefetch);

    tauri::Builder::default()
        .manage(AppState {
            pool,
            prefetch,
            viewport,
            bridge,
        })
        .setup(move |app| {
            bridge_for_setup.set_app_handle(app.handle().clone());
            bridge_for_setup.spawn_server(pool_for_setup, prefetch_for_setup);
            Ok(())
        })
        .on_window_event(move |_window, event| match event {
            // Lock-free: aman dipanggil langsung dari main GUI thread tanpa menyentuh Mutex.
            WindowEvent::Resized(_)
            | WindowEvent::Moved(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                viewport_for_events.sync_geometry();
            }
            WindowEvent::Focused(true) => {
                viewport_for_events.sync_z_order();
            }
            WindowEvent::Destroyed => {
                viewport_for_events.destroy_on_main_thread();
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            attach_mpv_viewport,
            fetch_feed_page,
            init_feed,
            append_feed_items,
            set_active_index,
            toggle_pause,
            toggle_mute,
            set_aspect_mode,
            get_pool_state,
            get_bridge_status,
            clear_extension_feed,
        ])
        .run(tauri::generate_context!())
        .expect("gagal menjalankan aplikasi Tauri");
}
