import type { FeedItem } from "./types";

function svgThumb(title: string, badge: string, c1: string, c2: string): string {
  const safeTitle = title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const safeBadge = badge.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
      <radialGradient id="r" cx="72%" cy="28%" r="55%">
        <stop offset="0%" stop-color="rgba(255,255,255,0.22)"/>
        <stop offset="100%" stop-color="rgba(255,255,255,0)"/>
      </radialGradient>
    </defs>
    <rect width="1280" height="720" fill="url(#g)"/>
    <rect width="1280" height="720" fill="url(#r)"/>
    <circle cx="640" cy="360" r="68" fill="rgba(0,0,0,0.34)" stroke="rgba(255,255,255,0.55)" stroke-width="3"/>
    <polygon points="622,326 676,360 622,394" fill="#ffffff"/>
    <rect x="48" y="44" width="128" height="42" rx="21" fill="rgba(0,0,0,0.45)"/>
    <text x="112" y="71" font-family="system-ui, sans-serif" font-size="22" font-weight="700" fill="#ffffff" text-anchor="middle">${safeBadge}</text>
    <text x="640" y="620" font-family="system-ui, sans-serif" font-size="38" font-weight="600" fill="rgba(255,255,255,0.92)" text-anchor="middle">${safeTitle}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function svgPhotoSlide(label: string, idx: number, total: number, c1: string, c2: string): string {
  const safeLabel = label.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 1200">
    <defs>
      <linearGradient id="pg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="100%" stop-color="${c2}"/>
      </linearGradient>
    </defs>
    <rect width="900" height="1200" fill="url(#pg)"/>
    <rect x="70" y="90" width="760" height="1020" rx="34" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.28)" stroke-width="3"/>
    <text x="450" y="575" font-family="system-ui, sans-serif" font-size="64" font-weight="800" fill="#ffffff" text-anchor="middle">${idx}/${total}</text>
    <text x="450" y="645" font-family="system-ui, sans-serif" font-size="30" font-weight="600" fill="rgba(255,255,255,0.88)" text-anchor="middle">${safeLabel}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Data mock campuran Video (MP4/HLS) & Galeri Foto dengan thumbnail SVG lokal (offline-ready).
 * Sebagian item sengaja memiliki `video_url` kosong untuk mensimulasikan lazy resolve di Rust.
 */
export const MOCK_FEED_ITEMS: FeedItem[] = [
  {
    id: "vid-001",
    title: "Flower Macro — Demo Publik (MP4)",
    media_kind: "video",
    thumbnail_url: svgThumb("Flower Demo", "MP4", "#1b2838", "#0f4c75"),
    video_url: "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
    image_urls: [],
    headers: {
      "User-Agent": "ScrollFeedPlayer/0.1 (Windows; libmpv)",
    },
  },
  {
    id: "vid-002",
    title: "Tears of Steel — Adaptive Stream (HLS)",
    media_kind: "video",
    thumbnail_url: svgThumb("Tears of Steel", "HLS", "#2b1d38", "#6c3483"),
    video_url: "https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8",
    image_urls: [],
    headers: {
      Referer: "https://example.invalid/feed",
      "User-Agent": "ScrollFeedPlayer/0.1 (Windows; libmpv)",
    },
  },
  {
    id: "gal-001",
    title: "Demo Galeri Foto — Swipe Kiri/Kanan (4 Foto)",
    media_kind: "gallery",
    thumbnail_url: svgPhotoSlide("Sample Gallery", 1, 4, "#312e81", "#0f766e"),
    video_url: "",
    image_urls: [
      svgPhotoSlide("Foto 1 — Portrait", 1, 4, "#312e81", "#0f766e"),
      svgPhotoSlide("Foto 2 — Studio", 2, 4, "#4c1d95", "#be185d"),
      svgPhotoSlide("Foto 3 — Lighting", 3, 4, "#1e3a8a", "#0369a1"),
      svgPhotoSlide("Foto 4 — Close-up", 4, 4, "#7c2d12", "#b45309"),
    ],
    media_count: 4,
  },
  {
    id: "vid-003",
    title: "Sintel Trailer — Token Lazy URL (HLS)",
    media_kind: "video",
    thumbnail_url: svgThumb("Sintel Trailer", "HLS LAZY", "#1d352d", "#1e8449"),
    video_url: "",
    image_urls: [],
    headers: {
      Referer: "https://example.invalid/watch/vid-003",
      Cookie: "session=demo_token_only",
    },
  },
  {
    id: "vid-004",
    title: "Flower Loop — Direct Stream (MP4)",
    media_kind: "video",
    thumbnail_url: svgThumb("Flower Loop", "MP4", "#3b2314", "#b9770e"),
    video_url: "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
    image_urls: [],
  },
  {
    id: "vid-005",
    title: "For Bigger Blazes — Fast Cut (MP4)",
    media_kind: "video",
    thumbnail_url: svgThumb("For Bigger Blazes", "MP4", "#3b171c", "#922b21"),
    video_url: "",
    image_urls: [],
    headers: {
      Referer: "https://example.invalid/watch/vid-005",
    },
  },
  {
    id: "vid-006",
    title: "Night City Drone — Multi-bitrate (HLS)",
    media_kind: "video",
    thumbnail_url: svgThumb("Night City Drone", "HLS", "#111b2b", "#2471a3"),
    video_url: "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8",
    image_urls: [],
  },
  {
    id: "vid-007",
    title: "Coastal Highway — 60fps Clip (MP4)",
    media_kind: "video",
    thumbnail_url: svgThumb("Coastal Highway", "MP4 LAZY", "#143038", "#117a65"),
    video_url: "",
    image_urls: [],
  },
];
