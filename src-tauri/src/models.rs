use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Jenis konten dalam satu post feed (video MP4/HLS atau galeri foto).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Video,
    Gallery,
}

fn default_media_kind() -> MediaKind {
    MediaKind::Video
}

/// Kontrak data utama hasil normalisasi modul ekstraktor web.
/// Terpisah sepenuhnya dari UI dan kompatibel untuk desktop Windows maupun Android APK.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedItem {
    pub id: String,
    pub title: String,
    #[serde(default = "default_media_kind")]
    pub media_kind: MediaKind,
    pub thumbnail_url: String,
    /// URL langsung MP4 atau HLS (`.m3u8`). Kosong untuk galeri atau sebelum lazy resolve selesai.
    #[serde(default)]
    pub video_url: String,
    /// Daftar URL gambar resolusi penuh untuk post galeri (`media_kind == "gallery"`).
    #[serde(default)]
    pub image_urls: Vec<String>,
    /// Jumlah item media (mis. `8` pada card galeri `8 [icon-picture]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_count: Option<u32>,
    /// Header HTTP opsional (Referer, User-Agent, Cookie).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    /// URL halaman detail post (mis. `https://situs.com/post/12345/`), dipakai untuk lazy resolve.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail_url: Option<String>,
    /// URL halaman web sumber saat item ditangkap oleh extension.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    /// Nama adapter extension yang mengekstrak item ini.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
}

impl FeedItem {
    pub fn is_resolved(&self) -> bool {
        match self.media_kind {
            MediaKind::Video => !self.video_url.is_empty(),
            MediaKind::Gallery => !self.image_urls.is_empty(),
        }
    }

    pub fn stream_kind(&self) -> StreamKind {
        let lower = self.video_url.to_ascii_lowercase();
        if lower.contains(".m3u8") {
            StreamKind::Hls
        } else if lower.contains(".mpd") {
            StreamKind::Dash
        } else if lower.contains(".webm") {
            StreamKind::Webm
        } else if lower.contains(".mp4") || lower.contains(".m4v") || lower.contains(".mov") {
            StreamKind::Mp4
        } else {
            StreamKind::Unknown
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamKind {
    Mp4,
    Hls,
    Webm,
    Dash,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SlotRole {
    Prev,
    Current,
    Next,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AspectMode {
    Fit,
    Fill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SlotPhase {
    Idle,
    Loading,
    Preloaded,
    Playing,
    Paused,
    Evicted,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotSnapshot {
    pub slot_id: usize,
    pub role: SlotRole,
    pub item_id: Option<String>,
    pub phase: SlotPhase,
    pub cache_secs: u32,
    pub buffered_secs: f64,
    pub stream_kind: StreamKind,
    pub has_headers: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrefetchStatus {
    Pending,
    Fetching,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrefetchEntrySnapshot {
    pub item_id: String,
    pub status: PrefetchStatus,
    pub resolved_url: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PoolSnapshot {
    pub active_index: usize,
    pub total_items: usize,
    pub aspect_mode: AspectMode,
    pub muted: bool,
    pub native_mpv: bool,
    pub slots: [SlotSnapshot; 3],
    pub prefetch: Vec<PrefetchEntrySnapshot>,
}

/// Mode pengiriman konten dari browser extension ke ScrollFp.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PushMode {
    Replace,
    Append,
}

fn default_push_mode() -> PushMode {
    PushMode::Replace
}

fn default_page_num() -> u32 {
    1
}

/// Payload JSON dari extension (`POST /api/feed`).
#[derive(Debug, Clone, Deserialize)]
pub struct BridgePushPayload {
    #[serde(default = "default_push_mode")]
    pub mode: PushMode,
    pub source_url: String,
    #[serde(default)]
    pub page_title: Option<String>,
    #[serde(default = "default_page_num")]
    pub page: u32,
    #[serde(default)]
    pub next_page_url: Option<String>,
    #[serde(default)]
    pub page_path_template: Option<String>,
    #[serde(default)]
    pub adapter: Option<String>,
    #[serde(default)]
    pub session_headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub items: Vec<FeedItem>,
}

/// Status bridge extension yang diekspos ke frontend & `GET /api/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeStatus {
    pub running: bool,
    pub bind_addr: String,
    pub port: u16,
    pub auth_required: bool,
    pub extension_connected: bool,
    pub extension_name: Option<String>,
    pub extension_version: Option<String>,
    pub last_seen_ms: Option<u64>,
    pub source_url: Option<String>,
    pub page_title: Option<String>,
    pub adapter: Option<String>,
    pub next_page_url: Option<String>,
    pub current_page: u32,
    pub total_pushed: usize,
    pub image_proxy_token: String,
}

/// Perintah dua arah yang dikirim ScrollFp ke browser extension melalui long-poll.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BridgeCommand {
    ResolveItem {
        request_id: String,
        item: FeedItem,
        source_url: Option<String>,
    },
    FetchPage {
        request_id: String,
        page: u32,
        page_url: Option<String>,
        source_url: Option<String>,
        page_path_template: Option<String>,
    },
    FetchImage {
        request_id: String,
        url: String,
        referer: Option<String>,
    },
}

/// Balasan dari browser extension (`POST /api/commands/result`).
#[derive(Debug, Clone, Deserialize)]
pub struct BridgeCommandResult {
    pub request_id: String,
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub item: Option<FeedItem>,
    #[serde(default)]
    pub items: Option<Vec<FeedItem>>,
    #[serde(default)]
    pub next_page_url: Option<String>,
    #[serde(default)]
    pub content_type: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
}

/// Event backend -> frontend pada channel `player://event`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PlayerEvent {
    FirstFrameReady {
        item_id: String,
        slot_id: usize,
    },
    PoolUpdated {
        snapshot: PoolSnapshot,
    },
    ItemResolved {
        item: FeedItem,
    },
    FeedReceived {
        mode: PushMode,
        items: Vec<FeedItem>,
        source_url: String,
        page_title: Option<String>,
        adapter: Option<String>,
        page: u32,
        has_more: bool,
    },
    FeedCleared,
    BridgeStatusChanged {
        status: BridgeStatus,
    },
    #[allow(dead_code)]
    PlaybackError {
        item_id: String,
        message: String,
    },
}
