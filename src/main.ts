import { MOCK_FEED_ITEMS } from "./mock-feed";
import {
  appendFeedItems,
  attachViewport,
  clearExtensionFeed,
  fetchFeedPage,
  getBridgeStatus,
  initFeed,
  isTauriRuntime,
  listenPlayerEvents,
  setActiveIndex,
  setAspectMode,
  toggleMute,
  togglePause,
} from "./tauri-bridge";
import type {
  AspectMode,
  BridgeStatus,
  FeedItem,
  PlayerEvent,
  PoolSnapshot,
  SlotRole,
} from "./types";

const feedContainer = document.getElementById("feed-container") as HTMLElement;
const runtimeBadge = document.getElementById("runtime-badge") as HTMLElement;
const extDot = document.getElementById("ext-dot") as HTMLElement;
const newPostsBtn = document.getElementById("new-posts-btn") as HTMLButtonElement;
const nextPageBtn = document.getElementById("next-page-btn") as HTMLButtonElement;
const refreshFeedBtn = document.getElementById("refresh-feed-btn") as HTMLButtonElement;
const toggleBridgeBtn = document.getElementById("toggle-bridge-btn") as HTMLButtonElement;
const toggleAspectBtn = document.getElementById("toggle-aspect-btn") as HTMLButtonElement;
const togglePoolBtn = document.getElementById("toggle-pool-btn") as HTMLButtonElement;
const bridgePanel = document.getElementById("bridge-panel") as HTMLElement;
const bridgeInfoEl = document.getElementById("bridge-info") as HTMLElement;
const loadDemoBtn = document.getElementById("load-demo-btn") as HTMLButtonElement;
const clearFeedBtn = document.getElementById("clear-feed-btn") as HTMLButtonElement;
const poolPanel = document.getElementById("pool-panel") as HTMLElement;
const poolSlotsEl = document.getElementById("pool-slots") as HTMLElement;
const prefetchListEl = document.getElementById("prefetch-list") as HTMLElement;

const tauriMode = isTauriRuntime();
let items: FeedItem[] = MOCK_FEED_ITEMS.map((i) => ({ ...i, image_urls: [...i.image_urls] }));
let pendingFreshFeed: FeedItem[] | null = null;
let liveMode = false;
let feedSource: "mock" | "env" | "extension" = "mock";
let bridgeStatus: BridgeStatus | null = null;
let currentPage = 1;
let isLoadingMore = false;
let hasMorePages = true;
let scrollObserver: IntersectionObserver | null = null;
const galleryIndexById = new Map<string, number>();
const proxyHosts = new Set<string>();
let lastPoolSignature = "";

let activeIndex = 0;
let aspectMode: AspectMode = "fit";
let isPaused = false;
let isMuted = false;
let firstFrameTimer: number | null = null;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function streamKind(url: string): "hls" | "dash" | "webm" | "mp4" | "lazy" {
  if (!url) return "lazy";
  const lower = url.toLowerCase();
  if (lower.includes(".m3u8")) return "hls";
  if (lower.includes(".mpd")) return "dash";
  if (lower.includes(".webm")) return "webm";
  return "mp4";
}

function hostFromUrl(raw: string | null | undefined): string {
  if (!raw) return "-";
  try {
    return new URL(raw).hostname;
  } catch {
    return raw.slice(0, 32);
  }
}

function makeProxyVideoUrl(rawUrl: string): string | null {
  if (
    tauriMode &&
    bridgeStatus?.running &&
    bridgeStatus.image_proxy_token &&
    /^https?:\/\/.+\.(?:mp4|m4v|webm|mov)(?:[?#]|$)/i.test(rawUrl)
  ) {
    return `http://127.0.0.1:${bridgeStatus.port}/api/video?t=${encodeURIComponent(
      bridgeStatus.image_proxy_token,
    )}&url=${encodeURIComponent(rawUrl)}`;
  }
  return null;
}

function makeProxyImageUrl(rawUrl: string): string | null {
  if (
    tauriMode &&
    bridgeStatus?.running &&
    bridgeStatus.image_proxy_token &&
    (rawUrl.startsWith("http://") || rawUrl.startsWith("https://"))
  ) {
    return `http://127.0.0.1:${bridgeStatus.port}/api/image?t=${encodeURIComponent(
      bridgeStatus.image_proxy_token,
    )}&url=${encodeURIComponent(rawUrl)}`;
  }
  return null;
}

function resolveImageUrl(_item: FeedItem, rawUrl: string): string {
  if (!rawUrl) return "";
  if (rawUrl.startsWith("data:")) return rawUrl;
  const host = hostFromUrl(rawUrl);
  if (proxyHosts.has(host)) {
    return makeProxyImageUrl(rawUrl) ?? rawUrl;
  }
  // Default: coba URL langsung dulu (lebih cepat & tidak kena TLS mismatch reqwest).
  // Bila gagal (hotlink/Referer/Cloudflare), handler `onerror` otomatis beralih ke `/api/image`
  // (reqwest -> fallback Chrome extension `fetch_image`).
  return rawUrl;
}

function attachImageFallback(img: HTMLImageElement | null, rawUrl: string): void {
  if (!img || !rawUrl || rawUrl.startsWith("data:")) return;
  img.dataset.rawSrc = rawUrl;
  img.dataset.proxyTried = proxyHosts.has(hostFromUrl(rawUrl)) ? "1" : "0";
  img.classList.remove("is-img-broken");
  img.onerror = () => {
    const raw = img.dataset.rawSrc || "";
    if (!raw || img.dataset.proxyTried === "1") {
      img.classList.add("is-img-broken");
      return;
    }
    const proxied = makeProxyImageUrl(raw);
    if (!proxied) {
      img.classList.add("is-img-broken");
      return;
    }
    img.dataset.proxyTried = "1";
    const h = hostFromUrl(raw);
    if (h && h !== "-") proxyHosts.add(h);
    img.src = proxied;
  };
}

function syncNextPageButton(): void {
  const show = tauriMode && liveMode && hasMorePages;
  nextPageBtn.classList.toggle("hidden", !show);
  if (!isLoadingMore) {
    nextPageBtn.disabled = false;
    nextPageBtn.textContent = `Hal ${currentPage + 1} ›`;
  }
}

function updateRuntimeBadge(): void {
  runtimeBadge.classList.remove("badge-live", "badge-warn");
  if (!tauriMode) {
    runtimeBadge.textContent = "Preview Browser";
    return;
  }
  if (feedSource === "extension" && bridgeStatus?.source_url) {
    runtimeBadge.textContent = `Web: ${hostFromUrl(bridgeStatus.source_url)} · Hal ${currentPage}`;
    runtimeBadge.title = bridgeStatus.page_title || bridgeStatus.source_url;
    runtimeBadge.classList.add("badge-live");
    syncNextPageButton();
    return;
  }
  if (feedSource === "env") {
    runtimeBadge.textContent = `Live Feed · Hal ${currentPage}`;
    runtimeBadge.classList.add("badge-live");
    syncNextPageButton();
    return;
  }
  syncNextPageButton();
  if (bridgeStatus?.extension_connected) {
    runtimeBadge.textContent = "Ext Siap (Demo)";
    runtimeBadge.classList.add("badge-live");
  } else if (bridgeStatus?.running) {
    runtimeBadge.textContent = `Menunggu Ext :${bridgeStatus.port}`;
    runtimeBadge.classList.add("badge-warn");
  } else {
    runtimeBadge.textContent = "Tauri (Demo)";
  }
}

function renderBridgeStatus(status: BridgeStatus | null): void {
  bridgeStatus = status;
  extDot.classList.remove("is-online", "is-waiting");
  if (status?.extension_connected) {
    extDot.classList.add("is-online");
  } else if (status?.running) {
    extDot.classList.add("is-waiting");
  }
  updateRuntimeBadge();

  if (!status) {
    bridgeInfoEl.innerHTML = `
      <div class="bridge-row"><span class="bridge-key">Server</span><span class="bridge-val status-muted">Mode browser (off)</span></div>
    `;
    return;
  }

  const serverLabel = status.running ? `Aktif (${status.bind_addr})` : "Gagal bind";
  const serverCls = status.running ? "status-ok" : "status-err";
  const extLabel = status.extension_connected
    ? escapeHtml(status.extension_name || "Terhubung") +
      (status.extension_version ? ` v${escapeHtml(status.extension_version)}` : "")
    : "Belum terhubung";
  const extCls = status.extension_connected ? "status-ok" : "status-warn";
  const sourceLabel = status.source_url ? escapeHtml(hostFromUrl(status.source_url)) : "-";
  const adapterLabel = status.adapter ? escapeHtml(status.adapter) : "-";
  const authLabel = status.auth_required ? "Token wajib" : "Origin extension";

  bridgeInfoEl.innerHTML = `
    <div class="bridge-row"><span class="bridge-key">Bridge</span><span class="bridge-val ${serverCls}">${escapeHtml(serverLabel)}</span></div>
    <div class="bridge-row"><span class="bridge-key">Extension</span><span class="bridge-val ${extCls}">${extLabel}</span></div>
    <div class="bridge-row"><span class="bridge-key">Sumber Web</span><span class="bridge-val" title="${escapeHtml(status.source_url || "")}">${sourceLabel}</span></div>
    <div class="bridge-row"><span class="bridge-key">Adapter</span><span class="bridge-val">${adapterLabel}</span></div>
    <div class="bridge-row"><span class="bridge-key">Keamanan</span><span class="bridge-val status-muted">${authLabel}</span></div>
    <div class="bridge-row"><span class="bridge-key">Total Item</span><span class="bridge-val">${items.length}</span></div>
  `;
}

function getRawGalleryImages(item: FeedItem): string[] {
  return (item.image_urls.length > 0 ? item.image_urls : [item.thumbnail_url]).filter(Boolean);
}

function renderGallerySlide(card: HTMLElement, item: FeedItem, slideIdx: number): void {
  const rawImages = getRawGalleryImages(item);
  if (rawImages.length === 0) return;
  const clamped = ((slideIdx % rawImages.length) + rawImages.length) % rawImages.length;
  galleryIndexById.set(item.id, clamped);

  const rawMain = rawImages[clamped] ?? item.thumbnail_url;
  const mainImg = card.querySelector<HTMLImageElement>(".gallery-main-img");
  if (mainImg) {
    attachImageFallback(mainImg, rawMain);
    mainImg.src = resolveImageUrl(item, rawMain);
  }

  const counter = card.querySelector(".gallery-counter");
  const totalLabel = item.image_urls.length > 0 ? rawImages.length : item.media_count ?? rawImages.length;
  if (counter) counter.textContent = `${clamped + 1} / ${totalLabel}`;

  const strip = card.querySelector<HTMLElement>(".gallery-strip");
  if (strip) {
    strip.innerHTML = rawImages
      .map((rawSrc, i) => {
        const displaySrc = resolveImageUrl(item, rawSrc);
        return `<img class="gallery-thumb ${i === clamped ? "is-current" : ""}" data-slide="${i}" src="${escapeHtml(displaySrc)}" referrerpolicy="no-referrer" alt="Foto ${i + 1}" loading="lazy" decoding="async" />`;
      })
      .join("");
    strip.querySelectorAll<HTMLImageElement>(".gallery-thumb").forEach((thumb) => {
      const targetIdx = Number(thumb.dataset.slide);
      if (!Number.isNaN(targetIdx) && rawImages[targetIdx]) {
        attachImageFallback(thumb, rawImages[targetIdx]);
      }
      thumb.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!Number.isNaN(targetIdx)) renderGallerySlide(card, item, targetIdx);
      });
    });
  }
}

function stepActiveGallery(delta: number): void {
  const cur = items[activeIndex];
  if (!cur || cur.media_kind !== "gallery") return;
  const card = getCard(activeIndex);
  if (!card) return;
  const currentSlide = galleryIndexById.get(cur.id) ?? 0;
  renderGallerySlide(card, cur, currentSlide + delta);
}

function createCardElement(item: FeedItem, idx: number, total: number): HTMLElement {
  const isGallery = item.media_kind === "gallery";
  const kind = isGallery ? "gallery" : streamKind(item.video_url);
  const card = document.createElement("section");
  card.className = `feed-card ${isGallery ? "kind-gallery" : "kind-video"}`;
  card.dataset.index = String(idx);
  card.dataset.itemId = item.id;

  const headerCount = item.headers ? Object.keys(item.headers).length : 0;
  const safeTitle = escapeHtml(item.title);
  const safeThumb = escapeHtml(resolveImageUrl(item, item.thumbnail_url));
  const safeUrl = escapeHtml(item.video_url || "Menunggu lazy resolve dari extension / prefetch queue...");
  const safeId = escapeHtml(item.id);
  const adapterTag = item.adapter ? `<span class="tag">${escapeHtml(item.adapter)}</span>` : "";
  const sourceHost = item.source_url ? hostFromUrl(item.source_url) : "";
  const badgeText = isGallery
    ? `${item.media_count ?? (item.image_urls.length || 1)} FOTO`
    : kind.toUpperCase();
  const badgeClass = isGallery
    ? "tag-gallery"
    : kind === "hls"
      ? "tag-hls"
      : kind === "dash"
        ? "tag-dash"
        : kind === "webm"
          ? "tag-webm"
          : kind === "mp4"
            ? "tag-mp4"
            : "tag-lazy";

  if (isGallery) {
    card.innerHTML = `
      <div class="gallery-stage">
        <img class="gallery-main-img" src="${safeThumb}" alt="${safeTitle}" referrerpolicy="no-referrer" decoding="async" />
      </div>
      <div class="gallery-counter">1 / ${item.media_count ?? (item.image_urls.length || 1)}</div>
      <button class="gallery-nav gallery-prev" type="button" title="Foto sebelumnya (←)">‹</button>
      <button class="gallery-nav gallery-next" type="button" title="Foto berikutnya (→)">›</button>
      <div class="gallery-strip"></div>
      <div class="card-overlay">
        <div class="card-meta">
          <div class="card-tags">
            <span class="tag js-index-tag">#${idx + 1}/${total}</span>
            <span class="tag ${badgeClass}">${badgeText}</span>
            ${adapterTag}
          </div>
          <h2 class="card-title">${safeTitle}</h2>
          <div class="card-sub">
            ${sourceHost ? `${escapeHtml(sourceHost)} · ` : ""}ID: ${safeId} · Geser ←/→ atau klik thumbnail · Rasio: <span class="js-aspect-label">${aspectMode}</span>
          </div>
        </div>
      </div>
    `;
    card.querySelector(".gallery-prev")?.addEventListener("click", (e) => {
      e.stopPropagation();
      stepActiveGallery(-1);
    });
    card.querySelector(".gallery-next")?.addEventListener("click", (e) => {
      e.stopPropagation();
      stepActiveGallery(1);
    });
    renderGallerySlide(card, item, galleryIndexById.get(item.id) ?? 0);
    return card;
  }

  card.innerHTML = `
      <div class="sim-surface" aria-hidden="true">
        <div class="sim-frame">
          <div class="sim-pulse">${tauriMode ? "libmpv HWND surface" : "Simulasi Slot libmpv"}</div>
          <div class="sim-url">${safeUrl}</div>
          <div class="sim-progress"><div class="sim-progress-bar"></div></div>
        </div>
      </div>
      <img class="card-thumb" src="${safeThumb}" alt="${safeTitle}" referrerpolicy="no-referrer" loading="${idx <= 2 ? "eager" : "lazy"}" decoding="async" />
      <div class="card-overlay">
        <div class="card-meta">
          <div class="card-tags">
            <span class="tag js-index-tag">#${idx + 1}/${total}</span>
            <span class="tag ${badgeClass}">${badgeText}</span>
            ${adapterTag}
            ${headerCount > 0 ? `<span class="tag">${headerCount} Header</span>` : ""}
          </div>
          <h2 class="card-title">${safeTitle}</h2>
          <div class="card-sub">
            ${sourceHost ? `${escapeHtml(sourceHost)} · ` : ""}ID: ${safeId} · Mode rasio: <span class="js-aspect-label">${aspectMode}</span>
          </div>
        </div>
        <div class="card-controls">
          <button class="ctrl-btn js-pause-btn" type="button" title="Play / Pause (Space)">⏸</button>
          <button class="ctrl-btn js-mute-btn" type="button" title="Mute (M)">🔊</button>
        </div>
      </div>
    `;

  const thumbEl = card.querySelector<HTMLImageElement>(".card-thumb");
  attachImageFallback(thumbEl, item.thumbnail_url);

  card.querySelector(".js-pause-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    void handleTogglePause();
  });
  card.querySelector(".js-mute-btn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    void handleToggleMute();
  });
  card.addEventListener("click", () => {
    void handleTogglePause();
  });

  return card;
}

function buildFeedDOM(): void {
  feedContainer.dataset.aspect = aspectMode;
  feedContainer.innerHTML = "";
  if (items.length === 0) {
    const empty = document.createElement("section");
    empty.className = "empty-state";
    empty.innerHTML = `
      <h2>Siap menerima konten dari browser</h2>
      <p>Buka halaman website di Chrome/Edge/Brave, klik ikon extension <strong>ScrollFp Bridge</strong>, lalu tekan <strong>Kirim &amp; Ganti Feed</strong> untuk memutar video atau galeri langsung di sini.</p>
      <button id="empty-demo-btn" class="hud-btn" type="button">Muat Feed Demo Offline</button>
    `;
    empty.querySelector("#empty-demo-btn")?.addEventListener("click", () => {
      void loadMockDemoFeed();
    });
    feedContainer.appendChild(empty);
    return;
  }
  items.forEach((item, idx) => {
    feedContainer.appendChild(createCardElement(item, idx, items.length));
  });
}

function refreshIndexTags(): void {
  feedContainer.querySelectorAll<HTMLElement>(".feed-card").forEach((card) => {
    const idx = Number(card.dataset.index);
    const tag = card.querySelector(".js-index-tag");
    if (tag) tag.textContent = `#${idx + 1}/${items.length}`;
  });
}

function getCard(index: number): HTMLElement | null {
  return feedContainer.querySelector<HTMLElement>(`.feed-card[data-index="${index}"]`);
}

function markFirstFrameReady(itemId: string): void {
  const item = items.find((i) => i.id === itemId);
  if (item?.media_kind === "gallery") {
    document.documentElement.classList.remove("tauri-video-active");
    document.body.classList.remove("tauri-video-active");
    return;
  }
  const selectorId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(itemId) : itemId.replace(/"/g, '\\"');
  const card = feedContainer.querySelector<HTMLElement>(`.feed-card[data-item-id="${selectorId}"]`);
  if (!card) return;
  card.classList.add("frame-ready");
  if (!isPaused) card.classList.add("is-playing");
  if (tauriMode) {
    document.documentElement.classList.add("tauri-video-active");
    document.body.classList.add("tauri-video-active");
  }
}

function renderPoolSnapshot(snapshot: PoolSnapshot): void {
  if (snapshot.native_mpv) {
    document.body.classList.add("native-mpv-active");
    if (!liveMode) updateRuntimeBadge();
  }
  // Hindari rebuild DOM panel debug saat panel disembunyikan atau datanya belum berubah (hemat CPU laptop).
  if (poolPanel.classList.contains("hidden")) return;
  const sig = JSON.stringify({ s: snapshot.slots, p: snapshot.prefetch });
  if (sig === lastPoolSignature) return;
  lastPoolSignature = sig;
  const roleOrder: Record<SlotRole, number> = { prev: 0, current: 1, next: 2 };
  const sorted = [...snapshot.slots].sort((a, b) => roleOrder[a.role] - roleOrder[b.role]);

  poolSlotsEl.innerHTML = sorted
    .map((slot) => {
      const cls =
        slot.phase === "playing"
          ? "status-ok"
          : slot.phase === "preloaded" || slot.phase === "loading"
            ? "status-warn"
            : slot.phase === "error"
              ? "status-err"
              : "status-muted";
      const buf = slot.buffered_secs > 0 ? ` ${slot.buffered_secs.toFixed(1)}s` : "";
      return `
        <div class="slot-row role-${slot.role}">
          <span class="slot-label">${escapeHtml(slot.role)} (#${slot.slot_id})</span>
          <span>${escapeHtml(slot.item_id ?? "kosong")}</span>
          <span class="${cls}">${escapeHtml(slot.phase)}${buf}</span>
        </div>
      `;
    })
    .join("");

  if (snapshot.prefetch.length === 0) {
    prefetchListEl.innerHTML = `<div class="prefetch-row status-muted"><span>Akhir feed</span><span>-</span></div>`;
  } else {
    prefetchListEl.innerHTML = snapshot.prefetch
      .map((entry) => {
        const cls =
          entry.status === "ready"
            ? "status-ok"
            : entry.status === "fetching"
              ? "status-warn"
              : entry.status === "error"
                ? "status-err"
                : "status-muted";
        return `
          <div class="prefetch-row">
            <span>${escapeHtml(entry.item_id)}</span>
            <span class="${cls}">${escapeHtml(entry.status)}</span>
          </div>
        `;
      })
      .join("");
  }
}

/**
 * Simulasi pool 3-slot & prefetch N+1..N+4 untuk mode preview browser
 * (tanpa backend Rust/libmpv).
 */
function buildBrowserMockSnapshot(index: number): PoolSnapshot {
  const prevItem = index > 0 ? items[index - 1] : null;
  const curItem = items[index] ?? null;
  const nextItem = index + 1 < items.length ? items[index + 1] : null;

  const prefetch = items.slice(index + 1, index + 5).map((item, offset) => ({
    item_id: item.id,
    status: (offset === 0 ? "ready" : offset < 2 ? "fetching" : "pending") as
      | "ready"
      | "fetching"
      | "pending",
    resolved_url: Boolean(item.video_url) || offset === 0,
  }));

  return {
    active_index: index,
    total_items: items.length,
    aspect_mode: aspectMode,
    muted: isMuted,
    slots: [
      {
        slot_id: 0,
        role: "prev",
        item_id: prevItem?.id ?? null,
        phase: prevItem ? "paused" : "idle",
        cache_secs: 4,
        buffered_secs: prevItem ? 3.5 : 0,
        stream_kind: "mp4",
        has_headers: Boolean(prevItem?.headers),
      },
      {
        slot_id: 1,
        role: "current",
        item_id: curItem?.id ?? null,
        phase: isPaused ? "paused" : "playing",
        cache_secs: 12,
        buffered_secs: 6.2,
        stream_kind: "hls",
        has_headers: Boolean(curItem?.headers),
      },
      {
        slot_id: 2,
        role: "next",
        item_id: nextItem?.id ?? null,
        phase: nextItem ? "preloaded" : "idle",
        cache_secs: 4,
        buffered_secs: nextItem ? 4.0 : 0,
        stream_kind: "mp4",
        has_headers: Boolean(nextItem?.headers),
      },
    ],
    prefetch,
  };
}

function updateActiveCardUI(newIndex: number): void {
  feedContainer.querySelectorAll<HTMLElement>(".feed-card").forEach((card) => {
    const idx = Number(card.dataset.index);
    card.classList.toggle("is-active", idx === newIndex);
    if (idx !== newIndex) {
      card.classList.remove("frame-ready", "is-playing", "has-fallback-video");
      card.querySelector(".fallback-video")?.remove();
      card.querySelector(".card-error-banner")?.remove();
    }
  });
}

async function activateIndex(index: number): Promise<void> {
  if (items.length === 0) {
    document.documentElement.classList.remove("tauri-video-active");
    document.body.classList.remove("tauri-video-active");
    return;
  }
  const clamped = Math.max(0, Math.min(items.length - 1, index));
  activeIndex = clamped;
  isPaused = false;
  syncPauseButtons();
  updateActiveCardUI(clamped);

  if (firstFrameTimer !== null) {
    window.clearTimeout(firstFrameTimer);
    firstFrameTimer = null;
  }

  const currentItem = items[clamped];
  if (!currentItem) return;

  if (currentItem.media_kind === "gallery") {
    document.documentElement.classList.remove("tauri-video-active");
    document.body.classList.remove("tauri-video-active");
  }

  if (tauriMode) {
    const snapshot = await setActiveIndex(clamped);
    if (snapshot) renderPoolSnapshot(snapshot);
    if (liveMode && hasMorePages && !isLoadingMore && clamped >= items.length - 3) {
      void loadNextPage();
    }
    return;
  }

  // Preview browser: tampilkan thumbnail dulu lalu fade ke video setelah simulasi first-frame.
  renderPoolSnapshot(buildBrowserMockSnapshot(clamped));
  firstFrameTimer = window.setTimeout(() => {
    markFirstFrameReady(currentItem.id);
  }, 280);
}

function syncPauseButtons(): void {
  feedContainer.querySelectorAll<HTMLButtonElement>(".js-pause-btn").forEach((btn) => {
    btn.textContent = isPaused ? "▶" : "⏸";
  });
  const card = getCard(activeIndex);
  card?.classList.toggle("is-playing", !isPaused && card.classList.contains("frame-ready"));
}

function syncMuteButtons(): void {
  feedContainer.querySelectorAll<HTMLButtonElement>(".js-mute-btn").forEach((btn) => {
    btn.textContent = isMuted ? "🔇" : "🔊";
  });
}

async function handleTogglePause(): Promise<void> {
  if (tauriMode) {
    const paused = await togglePause();
    if (paused !== null) isPaused = paused;
  } else {
    isPaused = !isPaused;
    renderPoolSnapshot(buildBrowserMockSnapshot(activeIndex));
  }
  syncPauseButtons();
}

async function handleToggleMute(): Promise<void> {
  if (tauriMode) {
    const muted = await toggleMute();
    if (muted !== null) isMuted = muted;
  } else {
    isMuted = !isMuted;
    renderPoolSnapshot(buildBrowserMockSnapshot(activeIndex));
  }
  syncMuteButtons();
}

async function handleToggleAspect(): Promise<void> {
  aspectMode = aspectMode === "fit" ? "fill" : "fit";
  feedContainer.dataset.aspect = aspectMode;
  toggleAspectBtn.textContent = `Mode: ${aspectMode === "fit" ? "Fit" : "Fill"}`;
  feedContainer.querySelectorAll(".js-aspect-label").forEach((el) => {
    el.textContent = aspectMode;
  });

  if (tauriMode) {
    await setAspectMode(aspectMode);
  } else {
    renderPoolSnapshot(buildBrowserMockSnapshot(activeIndex));
  }
}

function scrollToCard(index: number): void {
  const target = getCard(Math.max(0, Math.min(items.length - 1, index)));
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadNextPage(): Promise<void> {
  if (!liveMode || isLoadingMore || !hasMorePages) return;
  isLoadingMore = true;
  nextPageBtn.disabled = true;
  nextPageBtn.textContent = "Memuat...";
  try {
    const nextPage = currentPage + 1;
    const fetched = await fetchFeedPage(nextPage);
    if (!fetched || fetched.length === 0) {
      hasMorePages = false;
      return;
    }
    const existingIds = new Set(items.map((i) => i.id));
    const fresh = fetched.filter((i) => !existingIds.has(i.id));
    if (fresh.length === 0) {
      hasMorePages = false;
      return;
    }
    currentPage = nextPage;
    const startIdx = items.length;
    items.push(...fresh);
    fresh.forEach((item, offset) => {
      const card = createCardElement(item, startIdx + offset, items.length);
      feedContainer.appendChild(card);
      scrollObserver?.observe(card);
    });
    refreshIndexTags();
    const snapshot = await appendFeedItems(fresh);
    if (snapshot) renderPoolSnapshot(snapshot);
    renderBridgeStatus(bridgeStatus);
  } catch (err) {
    console.warn("[loadNextPage] gagal memuat halaman berikutnya:", err);
  } finally {
    isLoadingMore = false;
    updateRuntimeBadge();
  }
}

function setupScrollObserver(): void {
  scrollObserver?.disconnect();
  scrollObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio >= 0.65) {
          const idx = Number((entry.target as HTMLElement).dataset.index);
          if (!Number.isNaN(idx) && idx !== activeIndex) {
            void activateIndex(idx);
          }
        }
      }
    },
    { root: feedContainer, threshold: [0.65] },
  );

  feedContainer.querySelectorAll(".feed-card").forEach((card) => scrollObserver?.observe(card));
}

function handleBackendEvent(event: PlayerEvent): void {
  switch (event.type) {
    case "first_frame_ready":
      if (items[activeIndex]?.id === event.item_id) {
        markFirstFrameReady(event.item_id);
      }
      break;
    case "pool_updated":
      renderPoolSnapshot(event.snapshot);
      break;
    case "item_resolved": {
      const idx = items.findIndex((i) => i.id === event.item.id);
      if (idx >= 0) {
        const prevKind = items[idx].media_kind;
        items[idx] = event.item;
        const card = getCard(idx);
        if (card && prevKind !== event.item.media_kind) {
          // Bila tipe media dikoreksi otomatis (video ↔ galeri), render ulang kartu agar carousel/player cocok.
          const replacement = createCardElement(event.item, idx, items.length);
          if (idx === activeIndex) replacement.classList.add("is-active");
          card.replaceWith(replacement);
          scrollObserver?.observe(replacement);
          if (idx === activeIndex && event.item.media_kind === "gallery") {
            document.documentElement.classList.remove("tauri-video-active");
            document.body.classList.remove("tauri-video-active");
          }
        } else if (card && event.item.media_kind === "gallery") {
          renderGallerySlide(card, event.item, galleryIndexById.get(event.item.id) ?? 0);
          const badge = card.querySelector(".card-tags .tag:nth-child(2)");
          if (badge) {
            badge.textContent = `${event.item.media_count ?? (event.item.image_urls.length || 1)} FOTO`;
          }
        } else if (card) {
          const urlEl = card.querySelector(".sim-url");
          if (urlEl) urlEl.textContent = event.item.video_url;
          const badge = card.querySelector(".card-tags .tag:nth-child(2)");
          if (badge) {
            const k = streamKind(event.item.video_url);
            badge.textContent = k.toUpperCase();
            badge.className = `tag ${k === "hls" ? "tag-hls" : k === "dash" ? "tag-dash" : k === "webm" ? "tag-webm" : k === "mp4" ? "tag-mp4" : "tag-lazy"}`;
          }
        }
      }
      break;
    }
    case "feed_received": {
      const wasEmpty = items.length === 0 || feedSource === "mock";
      feedSource = "extension";
      liveMode = true;
      if (event.mode === "replace" || wasEmpty) {
        items = event.items;
        pendingFreshFeed = null;
        newPostsBtn.classList.add("hidden");
        currentPage = event.page || 1;
        hasMorePages = event.has_more;
        galleryIndexById.clear();
        proxyHosts.clear();
        buildFeedDOM();
        setupScrollObserver();
        feedContainer.scrollTop = 0;
        renderBridgeStatus(bridgeStatus);
        void activateIndex(0);
      } else {
        const existingIds = new Set(items.map((i) => i.id));
        const fresh = event.items.filter((i) => !existingIds.has(i.id));
        if (fresh.length > 0) {
          const startIdx = items.length;
          items.push(...fresh);
          fresh.forEach((item, offset) => {
            const card = createCardElement(item, startIdx + offset, items.length);
            feedContainer.appendChild(card);
            scrollObserver?.observe(card);
          });
          refreshIndexTags();
        }
        hasMorePages = event.has_more;
        renderBridgeStatus(bridgeStatus);
      }
      break;
    }
    case "feed_cleared": {
      items = [];
      pendingFreshFeed = null;
      liveMode = false;
      feedSource = "mock";
      hasMorePages = false;
      currentPage = 1;
      galleryIndexById.clear();
      proxyHosts.clear();
      document.documentElement.classList.remove("tauri-video-active");
      document.body.classList.remove("tauri-video-active");
      buildFeedDOM();
      renderBridgeStatus(bridgeStatus);
      break;
    }
    case "bridge_status_changed": {
      renderBridgeStatus(event.status);
      break;
    }
    case "playback_error": {
      console.error(`[playback_error] ${event.item_id}: ${event.message}`);
      const item = items.find((i) => i.id === event.item_id);
      if (!item || items[activeIndex]?.id !== event.item_id) break;
      document.documentElement.classList.remove("tauri-video-active");
      document.body.classList.remove("tauri-video-active");
      const card = getCard(activeIndex);
      if (!card) break;
      card.querySelector(".card-error-banner")?.remove();
      const banner = document.createElement("div");
      banner.className = "card-error-banner";
      banner.innerHTML = `
        <div class="err-title">libmpv gagal memutar video</div>
        <div class="err-detail">${escapeHtml(event.message)}</div>
        ${item.video_url ? `<div class="err-url" title="${escapeHtml(item.video_url)}">${escapeHtml(item.video_url)}</div>` : ""}
        ${item.video_url ? `<button class="hud-btn err-fallback-btn" type="button">Coba Player HTML5</button>` : ""}
      `;
      banner.querySelector(".err-fallback-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!item.video_url) return;
        card.querySelector(".fallback-video")?.remove();
        card.classList.add("has-fallback-video");
        const video = document.createElement("video");
        video.className = "fallback-video";
        const proxySrc = makeProxyVideoUrl(item.video_url);
        video.src = proxySrc ?? item.video_url;
        video.controls = true;
        video.autoplay = true;
        video.loop = true;
        video.playsInline = true;
        video.muted = isMuted;
        if (!proxySrc) video.setAttribute("referrerpolicy", "no-referrer");
        video.addEventListener("click", (ev) => ev.stopPropagation());
        video.addEventListener("error", () => {
          const code = video.error?.code ?? 0;
          const msg = document.createElement("div");
          msg.className = "card-error-banner";
          msg.innerHTML = `
            <div class="err-title">Player HTML5 juga gagal (kode ${code})</div>
            <div class="err-detail">Cek log <code>%TEMP%\\scrollfp-bridge.log</code> atau <code>%TEMP%\\scrollfp-mpv.log</code> untuk status HTTP/TLS asli.</div>
            <div class="err-url">${escapeHtml(item.video_url)}</div>
          `;
          card.querySelector(".card-error-banner")?.remove();
          card.appendChild(msg);
        });
        card.appendChild(video);
        banner.remove();
      });
      banner.addEventListener("click", (e) => e.stopPropagation());
      card.appendChild(banner);
      break;
    }
  }
}

async function applyFreshFeed(freshPage: FeedItem[], nextSource?: "mock" | "env" | "extension"): Promise<void> {
  if (nextSource) feedSource = nextSource;
  items = freshPage;
  pendingFreshFeed = null;
  newPostsBtn.classList.add("hidden");
  currentPage = 1;
  hasMorePages = nextSource !== "mock";
  galleryIndexById.clear();
  buildFeedDOM();
  setupScrollObserver();
  feedContainer.scrollTop = 0;
  if (tauriMode) {
    const initial = await initFeed(items);
    if (initial) renderPoolSnapshot(initial);
  }
  renderBridgeStatus(bridgeStatus);
  await activateIndex(0);
}

async function loadMockDemoFeed(): Promise<void> {
  if (tauriMode) {
    const status = await clearExtensionFeed();
    if (status) renderBridgeStatus(status);
  }
  liveMode = false;
  await applyFreshFeed(
    MOCK_FEED_ITEMS.map((i) => ({ ...i, image_urls: [...i.image_urls] })),
    "mock",
  );
}

async function checkForNewPosts(manual = false): Promise<void> {
  if (!tauriMode) return;
  try {
    const fetched = await fetchFeedPage(1);
    if (!fetched || fetched.length === 0) {
      if (manual) updateRuntimeBadge();
      return;
    }
    if (!liveMode) {
      liveMode = true;
      await applyFreshFeed(fetched, bridgeStatus?.source_url ? "extension" : "env");
      return;
    }
    const existingIds = new Set(items.map((i) => i.id));
    const newCount = fetched.filter((i) => !existingIds.has(i.id)).length;
    if (newCount > 0) {
      if (manual) {
        await applyFreshFeed(fetched, feedSource);
      } else {
        pendingFreshFeed = fetched;
        newPostsBtn.textContent = `${newCount} baru · Muat`;
        newPostsBtn.classList.remove("hidden");
      }
    } else if (manual) {
      refreshFeedBtn.textContent = "Terbaru ✓";
      window.setTimeout(() => {
        refreshFeedBtn.textContent = "Refresh";
      }, 1500);
    }
  } catch (err) {
    console.warn("[checkForNewPosts] gagal memeriksa post baru:", err);
  }
}

async function bootstrap(): Promise<void> {
  if (tauriMode) {
    await listenPlayerEvents(handleBackendEvent);
    await attachViewport();
    const initialBridge = await getBridgeStatus();
    renderBridgeStatus(initialBridge);
    try {
      const liveItems = await fetchFeedPage(1);
      if (liveItems && liveItems.length > 0) {
        items = liveItems;
        liveMode = true;
        feedSource = initialBridge?.source_url ? "extension" : "env";
        currentPage = 1;
      }
    } catch (err) {
      const msg = String(err);
      console.warn("[bootstrap] gagal mengambil feed live, fallback ke demo:", msg);
      runtimeBadge.title = msg;
    }
  } else {
    renderBridgeStatus(null);
  }

  updateRuntimeBadge();
  buildFeedDOM();
  setupScrollObserver();

  newPostsBtn.addEventListener("click", () => {
    if (pendingFreshFeed) void applyFreshFeed(pendingFreshFeed, feedSource);
  });
  nextPageBtn.addEventListener("click", () => void loadNextPage());
  refreshFeedBtn.addEventListener("click", () => void checkForNewPosts(true));
  toggleBridgeBtn.addEventListener("click", () => bridgePanel.classList.toggle("hidden"));
  toggleAspectBtn.addEventListener("click", () => void handleToggleAspect());
  togglePoolBtn.addEventListener("click", () => {
    poolPanel.classList.toggle("hidden");
    lastPoolSignature = "";
  });
  loadDemoBtn.addEventListener("click", () => void loadMockDemoFeed());
  clearFeedBtn.addEventListener("click", () => {
    if (tauriMode) {
      void clearExtensionFeed();
    } else {
      items = [];
      feedSource = "mock";
      liveMode = false;
      buildFeedDOM();
      renderBridgeStatus(null);
    }
  });

  // Auto-cek post baru hanya pada mode FEED_BASE_URL (bukan extension agar tidak spam situs aktif).
  if (tauriMode) {
    window.setInterval(() => {
      if (liveMode && feedSource === "env") void checkForNewPosts(false);
    }, 60_000);
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      scrollToCard(activeIndex + 1);
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      scrollToCard(activeIndex - 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepActiveGallery(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepActiveGallery(1);
    } else if (e.key === " ") {
      e.preventDefault();
      void handleTogglePause();
    } else if (e.key.toLowerCase() === "f") {
      void handleToggleAspect();
    } else if (e.key.toLowerCase() === "m") {
      void handleToggleMute();
    } else if (e.key.toLowerCase() === "r") {
      void checkForNewPosts(true);
    } else if (e.key.toLowerCase() === "n") {
      void loadNextPage();
    } else if (e.key.toLowerCase() === "e") {
      bridgePanel.classList.toggle("hidden");
    } else if (e.key.toLowerCase() === "d") {
      poolPanel.classList.toggle("hidden");
      lastPoolSignature = "";
    }
  });

  if (tauriMode) {
    const initial = await initFeed(items);
    if (initial) renderPoolSnapshot(initial);
  }

  await activateIndex(0);
}

void bootstrap();
