export type MediaKind = "video" | "gallery";

/**
 * Kontrak data yang dicerminkan langsung dari `src-tauri/src/models.rs`.
 * Modul UI tidak boleh mengetahui detail scraper/ekstraktor web.
 */
export interface FeedItem {
  id: string;
  title: string;
  media_kind: MediaKind;
  thumbnail_url: string;
  /** MP4 langsung atau HLS (.m3u8). Kosong untuk galeri atau sebelum lazy resolve selesai. */
  video_url: string;
  /** Daftar URL foto resolusi penuh untuk post galeri (`media_kind === "gallery"`). */
  image_urls: string[];
  /** Jumlah item media (mis. `8` pada card galeri `8 [icon-picture]`). */
  media_count?: number;
  /** Header HTTP opsional untuk libmpv & prefetch client (Referer, User-Agent, Cookie). */
  headers?: Record<string, string>;
  /** URL halaman detail post (dipakai untuk lazy resolve lewat extension / fallback Rust). */
  detail_url?: string;
  /** URL halaman sumber saat konten ditangkap oleh browser extension. */
  source_url?: string;
  /** Nama adapter ekstraksi yang dipakai extension. */
  adapter?: string;
}

export type SlotRole = "prev" | "current" | "next";
export type AspectMode = "fit" | "fill";
export type SlotPhase = "idle" | "loading" | "preloaded" | "playing" | "paused" | "evicted" | "error";
export type StreamKind = "mp4" | "hls" | "webm" | "dash" | "unknown";
export type PushMode = "replace" | "append";

export interface SlotSnapshot {
  slot_id: number;
  role: SlotRole;
  item_id: string | null;
  phase: SlotPhase;
  cache_secs: number;
  buffered_secs: number;
  stream_kind: StreamKind;
  has_headers: boolean;
}

export interface PrefetchEntrySnapshot {
  item_id: string;
  status: "pending" | "fetching" | "ready" | "error";
  resolved_url: boolean;
}

export interface PoolSnapshot {
  active_index: number;
  total_items: number;
  aspect_mode: AspectMode;
  muted: boolean;
  native_mpv?: boolean;
  slots: [SlotSnapshot, SlotSnapshot, SlotSnapshot];
  prefetch: PrefetchEntrySnapshot[];
}

export interface BridgeStatus {
  running: boolean;
  bind_addr: string;
  port: number;
  auth_required: boolean;
  extension_connected: boolean;
  extension_name: string | null;
  extension_version: string | null;
  last_seen_ms: number | null;
  source_url: string | null;
  page_title: string | null;
  adapter: string | null;
  next_page_url: string | null;
  current_page: number;
  total_pushed: number;
  image_proxy_token: string;
}

export type PlayerEvent =
  | { type: "first_frame_ready"; item_id: string; slot_id: number }
  | { type: "pool_updated"; snapshot: PoolSnapshot }
  | { type: "item_resolved"; item: FeedItem }
  | {
      type: "feed_received";
      mode: PushMode;
      items: FeedItem[];
      source_url: string;
      page_title: string | null;
      adapter: string | null;
      page: number;
      has_more: boolean;
    }
  | { type: "feed_cleared" }
  | { type: "bridge_status_changed"; status: BridgeStatus }
  | { type: "playback_error"; item_id: string; message: string };
