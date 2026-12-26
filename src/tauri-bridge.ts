import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AspectMode, BridgeStatus, FeedItem, PlayerEvent, PoolSnapshot } from "./types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function fetchFeedPage(page = 1): Promise<FeedItem[] | null> {
  if (!isTauriRuntime()) return null;
  return invoke<FeedItem[]>("fetch_feed_page", { page });
}

export async function initFeed(items: FeedItem[]): Promise<PoolSnapshot | null> {
  if (!isTauriRuntime()) return null;
  return invoke<PoolSnapshot>("init_feed", { items });
}

export async function appendFeedItems(items: FeedItem[]): Promise<PoolSnapshot | null> {
  if (!isTauriRuntime()) return null;
  return invoke<PoolSnapshot>("append_feed_items", { items });
}

export async function setActiveIndex(index: number): Promise<PoolSnapshot | null> {
  if (!isTauriRuntime()) return null;
  return invoke<PoolSnapshot>("set_active_index", { index });
}

export async function togglePause(): Promise<boolean | null> {
  if (!isTauriRuntime()) return null;
  return invoke<boolean>("toggle_pause");
}

export async function setAspectMode(mode: AspectMode): Promise<AspectMode | null> {
  if (!isTauriRuntime()) return null;
  return invoke<AspectMode>("set_aspect_mode", { mode });
}

export async function toggleMute(): Promise<boolean | null> {
  if (!isTauriRuntime()) return null;
  return invoke<boolean>("toggle_mute");
}

export async function getPoolState(): Promise<PoolSnapshot | null> {
  if (!isTauriRuntime()) return null;
  return invoke<PoolSnapshot>("get_pool_state");
}

export async function getBridgeStatus(): Promise<BridgeStatus | null> {
  if (!isTauriRuntime()) return null;
  return invoke<BridgeStatus>("get_bridge_status");
}

export async function clearExtensionFeed(): Promise<BridgeStatus | null> {
  if (!isTauriRuntime()) return null;
  return invoke<BridgeStatus>("clear_extension_feed");
}

export async function attachViewport(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("attach_mpv_viewport");
}

export async function listenPlayerEvents(
  handler: (event: PlayerEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<PlayerEvent>("player://event", (e) => handler(e.payload));
}
