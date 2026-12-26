use crate::error::{AppError, AppResult};
use crate::extractor::{
    absolutize_with_base, apply_safe_headers, fetch_cards_url, resolve_detail_url, BoxFuture,
    HtmlExtractorConfig, WebExtractor,
};
use crate::models::{
    BridgeCommand, BridgeCommandResult, BridgePushPayload, BridgeStatus, FeedItem, MediaKind,
    PlayerEvent, PushMode,
};
use crate::player_pool::PlayerPool;
use crate::prefetch::PrefetchQueue;
use reqwest::Client;
use serde_json::json;
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, Hasher};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Mutex, Notify};

pub const DEFAULT_BRIDGE_PORT: u16 = 47821;
const EXTENSION_CONNECTED_WINDOW_MS: u64 = 25_000;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 10 * 1024 * 1024;
const MAX_IMAGE_PROXY_BYTES: usize = 15 * 1024 * 1024;
const COMMAND_TIMEOUT_SECS: u64 = 15;
const MAX_ALLOWED_IMAGES: usize = 1500;
const MAX_ALLOWED_VIDEOS: usize = 500;
const PLAYER_EVENT_CHANNEL: &str = "player://event";

fn is_direct_progressive_video_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let base = lower.split(['?', '#']).next().unwrap_or(&lower);
    base.ends_with(".mp4")
        || base.ends_with(".m4v")
        || base.ends_with(".webm")
        || base.ends_with(".mov")
}

fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut src = err.source();
    while let Some(cause) = src {
        parts.push(cause.to_string());
        src = cause.source();
    }
    parts.join(" | caused by: ")
}

fn log_bridge_error(msg: &str) {
    eprintln!("{msg}");
    let path = std::env::temp_dir().join("scrollfp-bridge.log");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        use std::io::Write;
        let _ = writeln!(f, "[{}] {msg}", now_ms());
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_proxy_token() -> String {
    let mut parts = [0u64; 2];
    for slot in &mut parts {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(now_ms());
        h.write_u32(std::process::id());
        *slot = h.finish();
    }
    format!("{:016x}{:016x}", parts[0], parts[1])
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_allowed_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return false;
    }
    !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
}

fn is_allowed_image_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with("data:image/") {
        return true;
    }
    is_allowed_http_url(trimmed)
}

fn is_extension_origin(origin: &str) -> bool {
    origin.starts_with("chrome-extension://")
        || origin.starts_with("moz-extension://")
        || origin.starts_with("ms-browser-extension://")
        || origin.starts_with("extension://")
}

fn is_tauri_or_dev_origin(origin: &str) -> bool {
    matches!(
        origin,
        "http://tauri.localhost"
            | "https://tauri.localhost"
            | "tauri://localhost"
            | "http://localhost:1420"
            | "http://127.0.0.1:1420"
    )
}

fn is_allowed_host(host: &str, port: u16) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{port}")
        || h == format!("localhost:{port}")
        || h == format!("[::1]:{port}")
}

fn sanitize_headers(raw: Option<HashMap<String, String>>) -> Option<HashMap<String, String>> {
    let map = raw?;
    let mut cleaned = HashMap::new();
    for (k, v) in map {
        let ck = k.replace(['\r', '\n'], "").trim().to_string();
        let cv = v.replace(['\r', '\n'], "").trim().to_string();
        if ck.is_empty() || cv.is_empty() {
            continue;
        }
        let lower = ck.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "host" | "content-length" | "transfer-encoding" | "connection" | "upgrade"
        ) {
            continue;
        }
        cleaned.insert(ck, cv);
    }
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn sanitize_item(
    mut item: FeedItem,
    source_url: &str,
    default_adapter: Option<&str>,
    session_headers: Option<&HashMap<String, String>>,
) -> Option<FeedItem> {
    item.id = item.id.trim().to_string();
    if item.id.is_empty() {
        return None;
    }
    item.title = item.title.trim().to_string();
    if item.title.is_empty() {
        item.title = item.id.clone();
    }

    item.thumbnail_url = item.thumbnail_url.trim().to_string();
    if !item.thumbnail_url.is_empty() && !is_allowed_image_url(&item.thumbnail_url) {
        item.thumbnail_url.clear();
    }

    item.video_url = item.video_url.trim().to_string();
    if !item.video_url.is_empty() && !is_allowed_http_url(&item.video_url) {
        item.video_url.clear();
    }

    item.image_urls = item
        .image_urls
        .into_iter()
        .map(|u| u.trim().to_string())
        .filter(|u| is_allowed_image_url(u))
        .collect();

    item.detail_url = item
        .detail_url
        .map(|u| u.trim().to_string())
        .filter(|u| is_allowed_http_url(u));

    if item.source_url.as_deref().unwrap_or("").is_empty() && is_allowed_http_url(source_url) {
        item.source_url = Some(source_url.to_string());
    }

    if item.adapter.is_none() {
        item.adapter = default_adapter.map(str::to_string);
    }

    // Gabungkan session headers + item headers (item headers meng-override session headers).
    let mut merged = sanitize_headers(session_headers.cloned()).unwrap_or_default();
    if let Some(item_headers) = sanitize_headers(item.headers.take()) {
        for (k, v) in item_headers {
            // Hapus key lama secara case-insensitive agar tidak duplikat.
            merged.retain(|existing, _| !existing.eq_ignore_ascii_case(&k));
            merged.insert(k, v);
        }
    }
    if !merged.is_empty() {
        item.headers = Some(merged);
    }

    // Pastikan item punya sesuatu untuk diputar atau di-resolve.
    let usable = match item.media_kind {
        MediaKind::Video => !item.video_url.is_empty() || item.detail_url.is_some(),
        MediaKind::Gallery => !item.image_urls.is_empty() || item.detail_url.is_some() || !item.thumbnail_url.is_empty(),
    };
    if !usable {
        return None;
    }

    Some(item)
}

fn origin_of(url: &str) -> Option<String> {
    let trimmed = url.trim();
    let scheme_pos = trimmed.find("://")?;
    let rest = &trimmed[scheme_pos + 3..];
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    Some(trimmed[..scheme_pos + 3 + host_end].to_string())
}

struct BridgeInner {
    running: bool,
    extension_name: Option<String>,
    extension_version: Option<String>,
    last_seen_ms: Option<u64>,
    source_url: Option<String>,
    page_title: Option<String>,
    adapter: Option<String>,
    next_page_url: Option<String>,
    page_path_template: Option<String>,
    session_headers: Option<HashMap<String, String>>,
    current_page: u32,
    total_pushed: usize,
    command_queue: VecDeque<BridgeCommand>,
    pending_commands: HashMap<String, oneshot::Sender<BridgeCommandResult>>,
    /// Allowlist URL gambar yang dikirim oleh extension -> header yang dipakai proxy `/api/image`.
    allowed_images: HashMap<String, Option<HashMap<String, String>>>,
    allowed_image_order: VecDeque<String>,
    /// Allowlist URL video yang dikirim oleh extension -> header yang dipakai proxy `/api/video`.
    allowed_videos: HashMap<String, Option<HashMap<String, String>>>,
    allowed_video_order: VecDeque<String>,
}

impl Default for BridgeInner {
    fn default() -> Self {
        Self {
            running: false,
            extension_name: None,
            extension_version: None,
            last_seen_ms: None,
            source_url: None,
            page_title: None,
            adapter: None,
            next_page_url: None,
            page_path_template: None,
            session_headers: None,
            current_page: 1,
            total_pushed: 0,
            command_queue: VecDeque::new(),
            pending_commands: HashMap::new(),
            allowed_images: HashMap::new(),
            allowed_image_order: VecDeque::new(),
            allowed_videos: HashMap::new(),
            allowed_video_order: VecDeque::new(),
        }
    }
}

impl BridgeInner {
    fn is_connected(&self) -> bool {
        self.last_seen_ms
            .map(|ts| now_ms().saturating_sub(ts) <= EXTENSION_CONNECTED_WINDOW_MS)
            .unwrap_or(false)
    }

    fn register_item_images(&mut self, item: &FeedItem) {
        let headers = item.headers.clone().or_else(|| self.session_headers.clone());
        let candidates = std::iter::once(item.thumbnail_url.as_str())
            .chain(item.image_urls.iter().map(String::as_str));
        for url in candidates {
            if !is_allowed_http_url(url) {
                continue;
            }
            if !self.allowed_images.contains_key(url) {
                self.allowed_image_order.push_back(url.to_string());
                while self.allowed_image_order.len() > MAX_ALLOWED_IMAGES {
                    if let Some(evicted) = self.allowed_image_order.pop_front() {
                        self.allowed_images.remove(&evicted);
                    }
                }
            }
            self.allowed_images.insert(url.to_string(), headers.clone());
        }
        if is_allowed_http_url(&item.video_url) {
            let vurl = item.video_url.as_str();
            if !self.allowed_videos.contains_key(vurl) {
                self.allowed_video_order.push_back(vurl.to_string());
                while self.allowed_video_order.len() > MAX_ALLOWED_VIDEOS {
                    if let Some(evicted) = self.allowed_video_order.pop_front() {
                        self.allowed_videos.remove(&evicted);
                    }
                }
            }
            self.allowed_videos.insert(vurl.to_string(), headers);
        }
    }

    fn status_snapshot(&self, port: u16, auth_required: bool, image_proxy_token: &str) -> BridgeStatus {
        BridgeStatus {
            running: self.running,
            bind_addr: format!("127.0.0.1:{port}"),
            port,
            auth_required,
            extension_connected: self.is_connected(),
            extension_name: self.extension_name.clone(),
            extension_version: self.extension_version.clone(),
            last_seen_ms: self.last_seen_ms,
            source_url: self.source_url.clone(),
            page_title: self.page_title.clone(),
            adapter: self.adapter.clone(),
            next_page_url: self.next_page_url.clone(),
            current_page: self.current_page,
            total_pushed: self.total_pushed,
            image_proxy_token: image_proxy_token.to_string(),
        }
    }
}

pub struct ExtensionBridge {
    port: u16,
    auth_token: Option<String>,
    image_proxy_token: String,
    video_client: Client,
    inner: Mutex<BridgeInner>,
    notify: Notify,
    next_req_id: AtomicU64,
    app: OnceLock<AppHandle>,
}

impl ExtensionBridge {
    pub fn from_env() -> Arc<Self> {
        let port = std::env::var("SCROLLFP_BRIDGE_PORT")
            .ok()
            .and_then(|s| s.trim().parse::<u16>().ok())
            .filter(|&p| p > 0)
            .unwrap_or(DEFAULT_BRIDGE_PORT);
        let auth_token = std::env::var("SCROLLFP_BRIDGE_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let video_client = Client::builder()
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(6)
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("gagal membuat video proxy HTTP client");

        Arc::new(Self {
            port,
            auth_token,
            image_proxy_token: generate_proxy_token(),
            video_client,
            inner: Mutex::new(BridgeInner::default()),
            notify: Notify::new(),
            next_req_id: AtomicU64::new(1),
            app: OnceLock::new(),
        })
    }

    pub fn proxy_config(&self) -> (u16, String) {
        (self.port, self.image_proxy_token.clone())
    }

    pub async fn register_items(&self, items: &[FeedItem]) {
        let mut guard = self.inner.lock().await;
        for it in items {
            guard.register_item_images(it);
        }
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    #[allow(dead_code)]
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn auth_required(&self) -> bool {
        self.auth_token.is_some()
    }

    fn emit_event(&self, event: PlayerEvent) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(PLAYER_EVENT_CHANNEL, event);
        }
    }

    pub async fn status(&self) -> BridgeStatus {
        let guard = self.inner.lock().await;
        guard.status_snapshot(self.port, self.auth_required(), &self.image_proxy_token)
    }

    pub async fn clear_session(&self) -> BridgeStatus {
        let status = {
            let mut guard = self.inner.lock().await;
            guard.source_url = None;
            guard.page_title = None;
            guard.adapter = None;
            guard.next_page_url = None;
            guard.page_path_template = None;
            guard.session_headers = None;
            guard.current_page = 1;
            guard.total_pushed = 0;
            guard.allowed_images.clear();
            guard.allowed_image_order.clear();
            guard.allowed_videos.clear();
            guard.allowed_video_order.clear();
            guard.command_queue.clear();
            guard.pending_commands.clear();
            guard.status_snapshot(self.port, self.auth_required(), &self.image_proxy_token)
        };
        self.emit_event(PlayerEvent::BridgeStatusChanged {
            status: status.clone(),
        });
        status
    }

    pub async fn register_resolved_item(&self, item: &FeedItem) {
        let mut guard = self.inner.lock().await;
        guard.register_item_images(item);
    }

    async fn send_command(&self, make_cmd: impl FnOnce(String) -> BridgeCommand) -> AppResult<BridgeCommandResult> {
        let req_id = format!("req-{}", self.next_req_id.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.inner.lock().await;
            if !guard.is_connected() {
                return Err(AppError::Bridge("extension belum terhubung".to_string()));
            }
            let cmd = make_cmd(req_id.clone());
            guard.pending_commands.insert(req_id.clone(), tx);
            guard.command_queue.push_back(cmd);
        }
        self.notify.notify_one();

        match tokio::time::timeout(Duration::from_secs(COMMAND_TIMEOUT_SECS), rx).await {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(_)) => Err(AppError::Bridge("channel command ditutup".to_string())),
            Err(_) => {
                let mut guard = self.inner.lock().await;
                guard.pending_commands.remove(&req_id);
                guard.command_queue.retain(|c| match c {
                    BridgeCommand::ResolveItem { request_id, .. }
                    | BridgeCommand::FetchPage { request_id, .. }
                    | BridgeCommand::FetchImage { request_id, .. } => request_id != &req_id,
                });
                Err(AppError::Bridge("timeout menunggu balasan extension".to_string()))
            }
        }
    }

    async fn fetch_image_via_extension(
        &self,
        url: &str,
        referer: Option<String>,
    ) -> AppResult<(String, Vec<u8>)> {
        let url_owned = url.to_string();
        let res = self
            .send_command(|request_id| BridgeCommand::FetchImage {
                request_id,
                url: url_owned,
                referer,
            })
            .await?;
        if !res.ok {
            return Err(AppError::Bridge(
                res.error.unwrap_or_else(|| "extension gagal mengambil gambar".to_string()),
            ));
        }
        let ctype = res
            .content_type
            .unwrap_or_default()
            .trim()
            .to_string();
        if !ctype.to_ascii_lowercase().starts_with("image/") {
            return Err(AppError::Bridge(format!("content-type bukan gambar: {ctype}")));
        }
        let b64 = res
            .body_base64
            .ok_or_else(|| AppError::Bridge("body_base64 kosong".to_string()))?;
        let bytes = base64_decode(&b64)
            .ok_or_else(|| AppError::Bridge("base64 gambar tidak valid".to_string()))?;
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_PROXY_BYTES {
            return Err(AppError::Bridge("ukuran gambar di luar batas".to_string()));
        }
        Ok((ctype, bytes))
    }

    pub fn spawn_server(
        self: &Arc<Self>,
        pool: Arc<Mutex<PlayerPool>>,
        prefetch: Arc<PrefetchQueue>,
    ) {
        let bridge = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let addr = format!("127.0.0.1:{}", bridge.port);
            let listener = match TcpListener::bind(&addr).await {
                Ok(l) => l,
                Err(err) => {
                    eprintln!("[bridge] GAGAL bind ke {addr}: {err}");
                    let status = bridge.status().await;
                    bridge.emit_event(PlayerEvent::BridgeStatusChanged { status });
                    return;
                }
            };

            {
                let mut guard = bridge.inner.lock().await;
                guard.running = true;
            }
            let initial_status = bridge.status().await;
            bridge.emit_event(PlayerEvent::BridgeStatusChanged {
                status: initial_status,
            });
            eprintln!("[bridge] Extension bridge aktif di http://{addr}");

            loop {
                match listener.accept().await {
                    Ok((stream, _peer)) => {
                        let b = Arc::clone(&bridge);
                        let p = Arc::clone(&pool);
                        let pf = Arc::clone(&prefetch);
                        tokio::spawn(async move {
                            if let Err(err) = handle_connection(stream, b, p, pf).await {
                                eprintln!("[bridge] error koneksi: {err}");
                            }
                        });
                    }
                    Err(err) => {
                        eprintln!("[bridge] accept error: {err}");
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }
            }
        });
    }
}

/// Ekstraktor dinamis berbasis browser extension + fallback `reqwest` / `FEED_BASE_URL`.
pub struct BridgeExtractor {
    bridge: Arc<ExtensionBridge>,
    fallback: Arc<dyn WebExtractor>,
}

impl BridgeExtractor {
    pub fn new(bridge: Arc<ExtensionBridge>, fallback: Arc<dyn WebExtractor>) -> Self {
        Self { bridge, fallback }
    }
}

impl WebExtractor for BridgeExtractor {
    fn fetch_feed_page<'a>(
        &'a self,
        client: &'a Client,
        page: u32,
    ) -> BoxFuture<'a, AppResult<Vec<FeedItem>>> {
        let bridge = Arc::clone(&self.bridge);
        let fallback = Arc::clone(&self.fallback);

        Box::pin(async move {
            let (connected, source_url, next_page_url, page_path_template, session_headers, current_page) = {
                let guard = bridge.inner.lock().await;
                (
                    guard.is_connected(),
                    guard.source_url.clone(),
                    guard.next_page_url.clone(),
                    guard.page_path_template.clone(),
                    guard.session_headers.clone(),
                    guard.current_page,
                )
            };

            // Jika belum ada sesi website dari extension, delegasikan ke fallback (FEED_BASE_URL / mock).
            let Some(src_url) = source_url else {
                return fallback.fetch_feed_page(client, page).await;
            };

            let target_page_url = if page == 1 {
                Some(src_url.clone())
            } else if page == current_page.saturating_add(1) && next_page_url.is_some() {
                next_page_url.clone()
            } else if let Some(tpl) = page_path_template.as_deref() {
                let path = tpl.replace("{page}", &page.to_string());
                Some(absolutize_with_base(&src_url, &path))
            } else {
                next_page_url.clone()
            };

            if connected && (target_page_url.is_some() || page_path_template.is_some()) {
                let page_url_cmd = target_page_url.clone();
                let src_cmd = Some(src_url.clone());
                let tpl_cmd = page_path_template.clone();
                if let Ok(res) = bridge
                    .send_command(|request_id| BridgeCommand::FetchPage {
                        request_id,
                        page,
                        page_url: page_url_cmd,
                        source_url: src_cmd,
                        page_path_template: tpl_cmd,
                    })
                    .await
                {
                    if res.ok {
                        let raw_items = res.items.unwrap_or_default();
                        let cleaned: Vec<FeedItem> = raw_items
                            .into_iter()
                            .filter_map(|it| sanitize_item(it, &src_url, None, session_headers.as_ref()))
                            .collect();
                        let status = {
                            let mut guard = bridge.inner.lock().await;
                            guard.current_page = page;
                            guard.next_page_url = res
                                .next_page_url
                                .filter(|u| is_allowed_http_url(u));
                            for it in &cleaned {
                                guard.register_item_images(it);
                            }
                            guard.status_snapshot(
                                bridge.port,
                                bridge.auth_required(),
                                &bridge.image_proxy_token,
                            )
                        };
                        bridge.emit_event(PlayerEvent::BridgeStatusChanged { status });
                        return Ok(cleaned);
                    }
                }
            }

            // Fallback `reqwest` memakai URL halaman + header sesi yang ditangkap extension.
            if let Some(url) = target_page_url {
                if let Some(origin) = origin_of(&url) {
                    let cfg = HtmlExtractorConfig::for_base_url(origin);
                    let mut items = fetch_cards_url(client, &url, &cfg, session_headers.as_ref()).await?;
                    for it in &mut items {
                        if let Some(sh) = session_headers.as_ref() {
                            it.headers = Some(sh.clone());
                        }
                    }
                    let mut guard = bridge.inner.lock().await;
                    guard.current_page = page;
                    for it in &items {
                        guard.register_item_images(it);
                    }
                    return Ok(items);
                }
            }

            Ok(Vec::new())
        })
    }

    fn resolve_video_url<'a>(
        &'a self,
        client: &'a Client,
        item: &'a FeedItem,
    ) -> BoxFuture<'a, AppResult<FeedItem>> {
        let bridge = Arc::clone(&self.bridge);
        let fallback = Arc::clone(&self.fallback);
        let item_clone = item.clone();

        Box::pin(async move {
            if item_clone.is_resolved() {
                bridge.register_resolved_item(&item_clone).await;
                return Ok(item_clone);
            }

            let (connected, session_source, session_headers) = {
                let guard = bridge.inner.lock().await;
                (
                    guard.is_connected(),
                    guard.source_url.clone(),
                    guard.session_headers.clone(),
                )
            };

            let detail_url = item_clone.detail_url.clone();
            let effective_headers = item_clone.headers.as_ref().or(session_headers.as_ref());

            // 1. Prioritaskan resolve via browser extension (membawa cookie & clearance browser asli).
            if connected && detail_url.is_some() {
                let src_for_cmd = item_clone.source_url.clone().or(session_source.clone());
                let item_for_cmd = item_clone.clone();
                if let Ok(res) = bridge
                    .send_command(|request_id| BridgeCommand::ResolveItem {
                        request_id,
                        item: item_for_cmd,
                        source_url: src_for_cmd,
                    })
                    .await
                {
                    if res.ok {
                        if let Some(resolved_raw) = res.item {
                            let src_ref = resolved_raw
                                .source_url
                                .clone()
                                .or(session_source.clone())
                                .unwrap_or_default();
                            if let Some(cleaned) =
                                sanitize_item(resolved_raw, &src_ref, None, effective_headers)
                            {
                                if cleaned.is_resolved() {
                                    bridge.register_resolved_item(&cleaned).await;
                                    return Ok(cleaned);
                                }
                            }
                        }
                    } else if let Some(msg) = res.error {
                        eprintln!("[bridge] extension resolve_item gagal ({}): {msg}", item_clone.id);
                    }
                }
            }

            // 2. Fallback langsung `reqwest` ke `detail_url` memakai header sesi dari extension.
            if let Some(url) = detail_url {
                let resolved = resolve_detail_url(client, &url, &item_clone, effective_headers).await?;
                bridge.register_resolved_item(&resolved).await;
                return Ok(resolved);
            }

            // 3. Fallback terakhir ke extractor lama (FEED_BASE_URL / mock).
            fallback.resolve_video_url(client, &item_clone).await
        })
    }
}

struct HttpRequest {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn base64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|b| !matches!(b, b'\r' | b'\n' | b' ' | b'\t'))
        .collect();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let a = base64_val(chunk[0])?;
        let b = base64_val(chunk[1])?;
        let c_pad = chunk[2] == b'=';
        let d_pad = chunk[3] == b'=';
        let c = if c_pad { 0 } else { base64_val(chunk[2])? };
        let d = if d_pad { 0 } else { base64_val(chunk[3])? };
        out.push((a << 2) | (b >> 4));
        if !c_pad {
            out.push((b << 4) | (c >> 2));
            if !d_pad {
                out.push((c << 6) | d);
            }
        }
    }
    Some(out)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(qs: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn decode_chunked(data: &[u8]) -> Result<Vec<u8>, &'static str> {
    let mut pos = 0usize;
    let mut out = Vec::new();
    loop {
        let Some(rel_end) = data[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Err("incomplete chunk size");
        };
        let size_line = std::str::from_utf8(&data[pos..pos + rel_end]).map_err(|_| "invalid chunk utf8")?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| "invalid chunk size")?;
        pos += rel_end + 2;
        if size == 0 {
            return Ok(out);
        }
        if out.len().saturating_add(size) > MAX_BODY_BYTES {
            return Err("body too large");
        }
        if pos + size + 2 > data.len() {
            return Err("incomplete chunk body");
        }
        out.extend_from_slice(&data[pos..pos + size]);
        pos += size + 2;
    }
}

async fn read_http_request(stream: &mut TcpStream) -> Result<Option<HttpRequest>, &'static str> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];

    let header_end = loop {
        let n = tokio::time::timeout(Duration::from_secs(15), stream.read(&mut tmp))
            .await
            .map_err(|_| "timeout")?
            .map_err(|_| "read error")?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            return Err("unexpected eof");
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Err("headers too large");
        }
    };

    let header_text = std::str::from_utf8(&buf[..header_end]).map_err(|_| "invalid header utf8")?;
    let mut lines = header_text.split("\r\n");
    let req_line = lines.next().ok_or("empty request")?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?.to_ascii_uppercase();
    let target = parts.next().ok_or("missing target")?;

    let (path, qs) = target.split_once('?').unwrap_or((target, ""));
    let query = parse_query(qs);

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let mut body = buf[header_end + 4..].to_vec();
    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        while !body.windows(5).any(|w| w == b"0\r\n\r\n") && !body.ends_with(b"\r\n0\r\n\r\n") {
            if body.len() > MAX_BODY_BYTES {
                return Err("body too large");
            }
            let n = tokio::time::timeout(Duration::from_secs(15), stream.read(&mut tmp))
                .await
                .map_err(|_| "timeout")?
                .map_err(|_| "read error")?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body = decode_chunked(&body)?;
    } else if let Some(len_str) = headers.get("content-length") {
        let expected: usize = len_str.parse().map_err(|_| "invalid content-length")?;
        if expected > MAX_BODY_BYTES {
            return Err("body too large");
        }
        while body.len() < expected {
            let n = tokio::time::timeout(Duration::from_secs(15), stream.read(&mut tmp))
                .await
                .map_err(|_| "timeout")?
                .map_err(|_| "read error")?;
            if n == 0 {
                return Err("unexpected eof in body");
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(expected);
    }

    Ok(Some(HttpRequest {
        method,
        path: path.to_string(),
        query,
        headers,
        body,
    }))
}

async fn write_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    cors_origin: Option<&str>,
    extra_headers: &[(&str, &str)],
) {
    let mut head = format!(
        "HTTP/1.1 {status_code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n",
        body.len()
    );
    if let Some(origin) = cors_origin {
        head.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, X-ScrollFp-Bridge, X-ScrollFp-Token\r\nAccess-Control-Max-Age: 600\r\n"
        ));
    }
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");

    let _ = stream.write_all(head.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
    let _ = stream.flush().await;
}

async fn write_json(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    payload: serde_json::Value,
    cors_origin: Option<&str>,
) {
    let body = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
    write_response(
        stream,
        status_code,
        reason,
        "application/json; charset=utf-8",
        &body,
        cors_origin,
        &[],
    )
    .await;
}

fn check_token(bridge: &ExtensionBridge, req: &HttpRequest) -> bool {
    let Some(expected) = bridge.auth_token.as_deref() else {
        return true;
    };
    let provided = req
        .headers
        .get("x-scrollfp-token")
        .map(String::as_str)
        .unwrap_or("");
    constant_time_eq(expected, provided)
}

async fn handle_connection(
    mut stream: TcpStream,
    bridge: Arc<ExtensionBridge>,
    pool: Arc<Mutex<PlayerPool>>,
    prefetch: Arc<PrefetchQueue>,
) -> Result<(), String> {
    let req = match read_http_request(&mut stream).await {
        Ok(Some(r)) => r,
        Ok(None) => return Ok(()),
        Err(msg) => {
            write_json(&mut stream, 400, "Bad Request", json!({ "ok": false, "error": msg }), None).await;
            return Ok(());
        }
    };

    // Blok DNS rebinding: Host harus 127.0.0.1:<port> / localhost:<port>.
    let host = req.headers.get("host").map(String::as_str).unwrap_or("");
    if !is_allowed_host(host, bridge.port) {
        write_json(
            &mut stream,
            403,
            "Forbidden",
            json!({ "ok": false, "error": "Host header tidak diizinkan" }),
            None,
        )
        .await;
        return Ok(());
    }

    let origin = req.headers.get("origin").map(String::as_str);

    // Endpoint proxy lokal `/api/video` juga menampilkan detail error chain di banner.
    if req.path == "/api/video" && (req.method == "GET" || req.method == "HEAD") {
        if let Some(o) = origin {
            if !is_tauri_or_dev_origin(o) && !is_extension_origin(o) {
                write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "Origin ditolak" }), None).await;
                return Ok(());
            }
        }
        let provided_token = req.query.get("t").map(String::as_str).unwrap_or("");
        if !constant_time_eq(&bridge.image_proxy_token, provided_token) {
            write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "Token proxy tidak valid" }), None).await;
            return Ok(());
        }
        let Some(target_url) = req.query.get("url").cloned() else {
            write_json(&mut stream, 400, "Bad Request", json!({ "ok": false, "error": "Parameter url wajib" }), None).await;
            return Ok(());
        };
        let allowed_headers = {
            let guard = bridge.inner.lock().await;
            guard.allowed_videos.get(&target_url).cloned()
        };
        let Some(headers_opt) = allowed_headers else {
            log_bridge_error(&format!("[bridge] /api/video ditolak (tidak di allowlist): {target_url}"));
            write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "URL video tidak terdaftar di feed" }), None).await;
            return Ok(());
        };
        let fallback_ref = origin_of(&target_url).unwrap_or_default();
        let range_hdr = req.headers.get("range").cloned();
        let send_upstream = |hdrs: Option<&HashMap<String, String>>| {
            let mut b = bridge.video_client.get(&target_url).header("Accept", "*/*");
            if let Some(ref r) = range_hdr {
                b = b.header("Range", r);
            }
            apply_safe_headers(b, hdrs, &fallback_ref).send()
        };

        let mut upstream = send_upstream(headers_opt.as_ref()).await;
        // Bila ditolak 401/403 saat membawa Cookie, coba ulang sekali tanpa Cookie.
        if let Ok(ref resp) = upstream {
            if matches!(resp.status().as_u16(), 401 | 403) {
                if let Some(ref hmap) = headers_opt {
                    if hmap.keys().any(|k| k.eq_ignore_ascii_case("cookie")) {
                        let mut no_cookie = hmap.clone();
                        no_cookie.retain(|k, _| !k.eq_ignore_ascii_case("cookie"));
                        log_bridge_error(&format!(
                            "[bridge] /api/video HTTP {} dengan Cookie, retry tanpa Cookie: {target_url}",
                            resp.status()
                        ));
                        upstream = send_upstream(Some(&no_cookie)).await;
                    }
                }
            }
        }

        match upstream {
            Ok(mut resp) if resp.status().is_success() || resp.status().as_u16() == 206 => {
                let status = resp.status();
                let status_code = status.as_u16();
                let reason = status.canonical_reason().unwrap_or("OK");
                let raw_ctype = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let ctype = if raw_ctype.is_empty() || raw_ctype == "application/octet-stream" {
                    if is_direct_progressive_video_url(&target_url)
                        && target_url.to_ascii_lowercase().contains(".webm")
                    {
                        "video/webm".to_string()
                    } else {
                        "video/mp4".to_string()
                    }
                } else {
                    raw_ctype
                };
                let mut head = format!(
                    "HTTP/1.1 {status_code} {reason}\r\nContent-Type: {ctype}\r\nAccept-Ranges: bytes\r\nConnection: close\r\nX-Content-Type-Options: nosniff\r\n"
                );
                if let Some(cl) = resp.headers().get("content-length").and_then(|v| v.to_str().ok()) {
                    head.push_str(&format!("Content-Length: {cl}\r\n"));
                }
                if let Some(cr) = resp.headers().get("content-range").and_then(|v| v.to_str().ok()) {
                    head.push_str(&format!("Content-Range: {cr}\r\n"));
                }
                if let Some(o) = origin {
                    head.push_str(&format!("Access-Control-Allow-Origin: {o}\r\nVary: Origin\r\n"));
                }
                head.push_str("\r\n");
                if stream.write_all(head.as_bytes()).await.is_err() {
                    return Ok(());
                }
                if req.method == "HEAD" {
                    let _ = stream.flush().await;
                    return Ok(());
                }
                while let Ok(Some(chunk)) = resp.chunk().await {
                    if stream.write_all(&chunk).await.is_err() {
                        break;
                    }
                }
                let _ = stream.flush().await;
            }
            Ok(resp) => {
                let code = resp.status().as_u16();
                log_bridge_error(&format!("[bridge] /api/video upstream HTTP {code}: {target_url}"));
                write_json(
                    &mut stream,
                    code,
                    "Upstream Error",
                    json!({ "ok": false, "error": format!("Upstream HTTP {code}") }),
                    origin,
                )
                .await;
            }
            Err(err) => {
                let detail = format_error_chain(&err);
                log_bridge_error(&format!("[bridge] /api/video gagal ({target_url}): {detail}"));
                write_json(
                    &mut stream,
                    502,
                    "Bad Gateway",
                    json!({ "ok": false, "error": detail }),
                    origin,
                )
                .await;
            }
        }
        return Ok(());
    }

    // Endpoint proxy gambar lokal untuk thumbnail/galeri yang butuh Referer/Cookie.
    if req.path == "/api/image" && req.method == "GET" {
        if let Some(o) = origin {
            if !is_tauri_or_dev_origin(o) && !is_extension_origin(o) {
                write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "Origin ditolak" }), None).await;
                return Ok(());
            }
        }
        let provided_token = req.query.get("t").map(String::as_str).unwrap_or("");
        if !constant_time_eq(&bridge.image_proxy_token, provided_token) {
            write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "Token proxy tidak valid" }), None).await;
            return Ok(());
        }
        let Some(target_url) = req.query.get("url").cloned() else {
            write_json(&mut stream, 400, "Bad Request", json!({ "ok": false, "error": "Parameter url wajib" }), None).await;
            return Ok(());
        };
        let allowed_headers = {
            let guard = bridge.inner.lock().await;
            guard.allowed_images.get(&target_url).cloned()
        };
        let Some(headers_opt) = allowed_headers else {
            write_json(&mut stream, 403, "Forbidden", json!({ "ok": false, "error": "URL gambar tidak terdaftar di feed" }), None).await;
            return Ok(());
        };
        let client = prefetch.client();
        let fallback_ref = origin_of(&target_url).unwrap_or_default();
        let req_referer = headers_opt
            .as_ref()
            .and_then(|h| {
                h.iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("referer"))
                    .map(|(_, v)| v.clone())
            })
            .or_else(|| {
                if fallback_ref.is_empty() {
                    None
                } else {
                    Some(fallback_ref.clone())
                }
            });
        let builder = client
            .get(&target_url)
            .header("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");
        let reqwest_res = apply_safe_headers(builder, headers_opt.as_ref(), &fallback_ref)
            .send()
            .await;

        let (last_status, last_err) = match reqwest_res {
            Ok(resp) if resp.status().is_success() => {
                let ctype = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                if ctype.to_ascii_lowercase().starts_with("image/") {
                    if let Ok(bytes) = resp.bytes().await {
                        if bytes.len() <= MAX_IMAGE_PROXY_BYTES {
                            write_response(
                                &mut stream,
                                200,
                                "OK",
                                &ctype,
                                &bytes,
                                origin,
                                &[("Cache-Control", "private, max-age=300")],
                            )
                            .await;
                            return Ok(());
                        }
                    }
                    (502u16, "Ukuran gambar melebihi batas".to_string())
                } else {
                    (415u16, format!("Respons bukan gambar ({ctype})"))
                }
            }
            Ok(resp) => (resp.status().as_u16(), format!("HTTP {}", resp.status())),
            Err(err) => (502u16, format_error_chain(&err)),
        };

        // Fallback: bila reqwest diblokir (mis. Cloudflare 403 / TLS fingerprint), ambil lewat Chrome extension.
        let ext_connected = bridge.inner.lock().await.is_connected();
        if ext_connected {
            match bridge.fetch_image_via_extension(&target_url, req_referer).await {
                Ok((ctype, bytes)) => {
                    write_response(
                        &mut stream,
                        200,
                        "OK",
                        &ctype,
                        &bytes,
                        origin,
                        &[("Cache-Control", "private, max-age=300")],
                    )
                    .await;
                    return Ok(());
                }
                Err(err) => {
                    eprintln!("[bridge] /api/image fallback extension gagal ({target_url}): {err}");
                }
            }
        } else {
            eprintln!("[bridge] /api/image gagal ({last_err}) dan extension belum terhubung: {target_url}");
        }

        write_json(
            &mut stream,
            last_status,
            "Upstream Error",
            json!({ "ok": false, "error": last_err }),
            None,
        )
        .await;
        return Ok(());
    }

    // Semua endpoint API extension hanya mengizinkan Origin extension (atau tanpa Origin).
    let cors_origin = match origin {
        Some(o) if is_extension_origin(o) => Some(o),
        Some(_) => {
            write_json(
                &mut stream,
                403,
                "Forbidden",
                json!({ "ok": false, "error": "Hanya browser extension yang diizinkan mengakses bridge" }),
                None,
            )
            .await;
            return Ok(());
        }
        None => None,
    };

    if req.method == "OPTIONS" {
        write_response(&mut stream, 204, "No Content", "text/plain", b"", cors_origin, &[]).await;
        return Ok(());
    }

    if req.path == "/api/status" && req.method == "GET" {
        let auth_ok = check_token(&bridge, &req);
        let guard = bridge.inner.lock().await;
        // Jangan pernah membocorkan image_proxy_token atau cookie ke luar.
        write_json(
            &mut stream,
            200,
            "OK",
            json!({
                "ok": true,
                "running": guard.running,
                "port": bridge.port,
                "auth_required": bridge.auth_required(),
                "authenticated": auth_ok,
                "extension_connected": guard.is_connected(),
                "source_url": guard.source_url,
                "page_title": guard.page_title,
                "adapter": guard.adapter,
                "current_page": guard.current_page,
                "total_pushed": guard.total_pushed,
            }),
            cors_origin,
        )
        .await;
        return Ok(());
    }

    // Semua endpoint aksi & perintah mewajibkan custom header agar website tidak bisa mem-POST lewat form.
    let has_bridge_header = req
        .headers
        .get("x-scrollfp-bridge")
        .map(|v| v == "1")
        .unwrap_or(false);
    if !has_bridge_header {
        write_json(
            &mut stream,
            403,
            "Forbidden",
            json!({ "ok": false, "error": "Header X-ScrollFp-Bridge: 1 wajib disertakan" }),
            cors_origin,
        )
        .await;
        return Ok(());
    }

    if !check_token(&bridge, &req) {
        write_json(
            &mut stream,
            401,
            "Unauthorized",
            json!({ "ok": false, "error": "Token bridge tidak valid" }),
            cors_origin,
        )
        .await;
        return Ok(());
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/api/feed") => {
            let payload: BridgePushPayload = match serde_json::from_slice(&req.body) {
                Ok(p) => p,
                Err(err) => {
                    write_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        json!({ "ok": false, "error": format!("JSON tidak valid: {err}") }),
                        cors_origin,
                    )
                    .await;
                    return Ok(());
                }
            };

            let source_url = payload.source_url.trim().to_string();
            let session_headers = sanitize_headers(payload.session_headers);
            let adapter_opt = payload
                .adapter
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let items: Vec<FeedItem> = payload
                .items
                .into_iter()
                .filter_map(|it| {
                    sanitize_item(it, &source_url, adapter_opt.as_deref(), session_headers.as_ref())
                })
                .collect();

            if items.is_empty() {
                write_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    json!({ "ok": false, "error": "Tidak ada item media valid dalam payload" }),
                    cors_origin,
                )
                .await;
                return Ok(());
            }

            let mode = payload.mode;
            let page = payload.page.max(1);
            let next_page_url = payload
                .next_page_url
                .map(|u| u.trim().to_string())
                .filter(|u| is_allowed_http_url(u));
            let page_path_template = payload
                .page_path_template
                .map(|t| t.trim().to_string())
                .filter(|t| t.contains("{page}"));
            let has_more = next_page_url.is_some() || page_path_template.is_some();

            let (total_items, pool_snapshot) = {
                if mode == PushMode::Replace {
                    prefetch.clear().await;
                    let mut p = pool.lock().await;
                    if let Err(err) = p.init_feed(items.clone()) {
                        write_json(
                            &mut stream,
                            500,
                            "Internal Server Error",
                            json!({ "ok": false, "error": err.to_string() }),
                            cors_origin,
                        )
                        .await;
                        return Ok(());
                    }
                    let pf = prefetch.snapshot_for(p.items(), p.active_index()).await;
                    (p.items().len(), p.snapshot(pf))
                } else {
                    let mut p = pool.lock().await;
                    let _added = p.append_items(items.clone());
                    let pf = prefetch.snapshot_for(p.items(), p.active_index()).await;
                    (p.items().len(), p.snapshot(pf))
                }
            };

            let status = {
                let mut guard = bridge.inner.lock().await;
                guard.last_seen_ms = Some(now_ms());
                if mode == PushMode::Replace {
                    guard.allowed_images.clear();
                    guard.allowed_image_order.clear();
                    guard.allowed_videos.clear();
                    guard.allowed_video_order.clear();
                    guard.source_url = if is_allowed_http_url(&source_url) {
                        Some(source_url.clone())
                    } else {
                        None
                    };
                    guard.page_title = payload.page_title.clone();
                    guard.adapter = adapter_opt.clone();
                    guard.next_page_url = next_page_url;
                    guard.page_path_template = page_path_template;
                    guard.session_headers = session_headers;
                    guard.current_page = page;
                    guard.total_pushed = items.len();
                } else {
                    if guard.source_url.is_none() && is_allowed_http_url(&source_url) {
                        guard.source_url = Some(source_url.clone());
                    }
                    if guard.session_headers.is_none() && session_headers.is_some() {
                        guard.session_headers = session_headers;
                    }
                    if next_page_url.is_some() {
                        guard.next_page_url = next_page_url;
                    }
                    guard.total_pushed = total_items;
                }
                for it in &items {
                    guard.register_item_images(it);
                }
                guard.status_snapshot(bridge.port, bridge.auth_required(), &bridge.image_proxy_token)
            };

            let sent_count = items.len();
            bridge.emit_event(PlayerEvent::BridgeStatusChanged {
                status: status.clone(),
            });
            bridge.emit_event(PlayerEvent::FeedReceived {
                mode,
                items,
                source_url,
                page_title: payload.page_title,
                adapter: adapter_opt,
                page,
                has_more,
            });
            bridge.emit_event(PlayerEvent::PoolUpdated {
                snapshot: pool_snapshot,
            });

            write_json(
                &mut stream,
                200,
                "OK",
                json!({
                    "ok": true,
                    "mode": mode,
                    "received": sent_count,
                    "total_items": total_items,
                }),
                cors_origin,
            )
            .await;
        }
        ("POST", "/api/clear") => {
            prefetch.clear().await;
            let pool_snapshot = {
                let mut p = pool.lock().await;
                let _ = p.init_feed(Vec::new());
                p.snapshot(Vec::new())
            };
            let _status = bridge.clear_session().await;
            bridge.emit_event(PlayerEvent::FeedCleared);
            bridge.emit_event(PlayerEvent::PoolUpdated {
                snapshot: pool_snapshot,
            });
            write_json(&mut stream, 200, "OK", json!({ "ok": true }), cors_origin).await;
        }
        ("GET", "/api/commands/next") => {
            let wait_secs = req
                .query
                .get("wait")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(15)
                .min(20);
            let ext_name = req
                .query
                .get("ext")
                .map(|s| s.replace('+', " ").trim().to_string())
                .filter(|s| !s.is_empty());
            let ext_ver = req
                .query
                .get("ver")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());

            let status_changed = {
                let mut guard = bridge.inner.lock().await;
                let was_connected = guard.is_connected();
                let name_changed = ext_name.is_some() && guard.extension_name != ext_name;
                guard.last_seen_ms = Some(now_ms());
                if ext_name.is_some() {
                    guard.extension_name = ext_name;
                }
                if ext_ver.is_some() {
                    guard.extension_version = ext_ver;
                }
                if !was_connected || name_changed {
                    Some(guard.status_snapshot(
                        bridge.port,
                        bridge.auth_required(),
                        &bridge.image_proxy_token,
                    ))
                } else {
                    None
                }
            };
            if let Some(status) = status_changed {
                bridge.emit_event(PlayerEvent::BridgeStatusChanged { status });
            }

            let deadline = tokio::time::Instant::now() + Duration::from_secs(wait_secs);
            let cmd = loop {
                let notified = bridge.notify.notified();
                {
                    let mut guard = bridge.inner.lock().await;
                    guard.last_seen_ms = Some(now_ms());
                    if let Some(c) = guard.command_queue.pop_front() {
                        break Some(c);
                    }
                }
                if wait_secs == 0 || tokio::time::Instant::now() >= deadline {
                    break None;
                }
                if tokio::time::timeout_at(deadline, notified).await.is_err() {
                    break None;
                }
            };

            write_json(&mut stream, 200, "OK", json!({ "ok": true, "command": cmd }), cors_origin).await;
        }
        ("POST", "/api/commands/result") => {
            let result: BridgeCommandResult = match serde_json::from_slice(&req.body) {
                Ok(r) => r,
                Err(err) => {
                    write_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        json!({ "ok": false, "error": format!("JSON result tidak valid: {err}") }),
                        cors_origin,
                    )
                    .await;
                    return Ok(());
                }
            };
            let sender = {
                let mut guard = bridge.inner.lock().await;
                guard.last_seen_ms = Some(now_ms());
                guard.pending_commands.remove(&result.request_id)
            };
            if let Some(tx) = sender {
                let _ = tx.send(result);
            }
            write_json(&mut stream, 200, "OK", json!({ "ok": true }), cors_origin).await;
        }
        _ => {
            write_json(&mut stream, 404, "Not Found", json!({ "ok": false, "error": "Endpoint tidak ditemukan" }), cors_origin).await;
        }
    }

    Ok(())
}
