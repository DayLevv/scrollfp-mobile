use crate::error::AppResult;
use crate::extractor::WebExtractor;
use crate::models::{FeedItem, PrefetchEntrySnapshot, PrefetchStatus};
use reqwest::Client;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;

/// Jendela prefetch ke depan: saat item `N` diputar, resolve `N+1..=N+4`.
pub const PREFETCH_AHEAD: usize = 4;

/// Pengelola antrean prefetch dengan satu `reqwest::Client` persisten (keep-alive)
/// agar tidak mengulang handshake TLS antar item.
pub struct PrefetchQueue {
    client: Client,
    extractor: Arc<dyn WebExtractor>,
    cache: RwLock<HashMap<String, FeedItem>>,
    statuses: RwLock<HashMap<String, PrefetchStatus>>,
}

impl PrefetchQueue {
    pub fn new(extractor: Arc<dyn WebExtractor>) -> AppResult<Self> {
        let client = Client::builder()
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .build()?;

        Ok(Self {
            client,
            extractor,
            cache: RwLock::new(HashMap::new()),
            statuses: RwLock::new(HashMap::new()),
        })
    }

    pub fn client(&self) -> Client {
        self.client.clone()
    }

    /// Bersihkan seluruh cache prefetch (dipanggil saat feed diganti dari tab/situs baru).
    pub async fn clear(&self) {
        self.cache.write().await.clear();
        self.statuses.write().await.clear();
    }

    pub async fn fetch_page(&self, page: u32) -> AppResult<Vec<FeedItem>> {
        self.extractor.fetch_feed_page(&self.client, page).await
    }

    pub async fn resolve_now(&self, item: &FeedItem) -> AppResult<FeedItem> {
        if let Some(cached) = self.cache.read().await.get(&item.id).cloned() {
            if cached.is_resolved() {
                return Ok(cached);
            }
        }
        if item.is_resolved() {
            self.cache.write().await.insert(item.id.clone(), item.clone());
            self.statuses
                .write()
                .await
                .insert(item.id.clone(), PrefetchStatus::Ready);
            return Ok(item.clone());
        }

        self.statuses
            .write()
            .await
            .insert(item.id.clone(), PrefetchStatus::Fetching);

        match self.extractor.resolve_video_url(&self.client, item).await {
            Ok(resolved) => {
                self.cache
                    .write()
                    .await
                    .insert(resolved.id.clone(), resolved.clone());
                self.statuses
                    .write()
                    .await
                    .insert(resolved.id.clone(), PrefetchStatus::Ready);
                Ok(resolved)
            }
            Err(err) => {
                self.statuses
                    .write()
                    .await
                    .insert(item.id.clone(), PrefetchStatus::Error);
                Err(err)
            }
        }
    }

    /// Menjadwalkan prefetch `N+1..=N+4` di latar belakang tanpa memblokir UI.
    pub fn schedule_window(
        self: &Arc<Self>,
        items: Vec<FeedItem>,
        active_index: usize,
        on_resolved: impl Fn(FeedItem) + Send + Sync + 'static,
    ) {
        let start = active_index.saturating_add(1);
        let end = (start + PREFETCH_AHEAD).min(items.len());
        if start >= end {
            return;
        }

        let targets = items[start..end].to_vec();
        let queue = Arc::clone(self);
        let callback = Arc::new(on_resolved);

        tokio::spawn(async move {
            for item in targets {
                let is_ready = {
                    let guard = queue.statuses.read().await;
                    matches!(guard.get(&item.id), Some(PrefetchStatus::Ready))
                };
                if is_ready {
                    continue;
                }
                if let Ok(resolved) = queue.resolve_now(&item).await {
                    callback(resolved);
                }
            }
        });
    }

    #[allow(dead_code)]
    pub async fn get_cached(&self, item_id: &str) -> Option<FeedItem> {
        self.cache.read().await.get(item_id).cloned()
    }

    /// Buang cache metadata item yang jauh di luar jendela aktif agar RAM tetap ramping.
    pub async fn evict_outside(&self, keep_ids: &[String]) {
        let mut cache = self.cache.write().await;
        cache.retain(|id, _| keep_ids.contains(id));
        let mut statuses = self.statuses.write().await;
        statuses.retain(|id, _| keep_ids.contains(id));
    }

    pub async fn snapshot_for(&self, items: &[FeedItem], active_index: usize) -> Vec<PrefetchEntrySnapshot> {
        let start = active_index.saturating_add(1);
        let end = (start + PREFETCH_AHEAD).min(items.len());
        if start >= end {
            return Vec::new();
        }

        let statuses = self.statuses.read().await;
        let cache = self.cache.read().await;

        items[start..end]
            .iter()
            .map(|item| {
                let cached = cache.get(&item.id);
                let resolved_url = cached
                    .map(|c| c.is_resolved())
                    .unwrap_or(item.is_resolved());
                let status = statuses
                    .get(&item.id)
                    .copied()
                    .unwrap_or(if resolved_url {
                        PrefetchStatus::Ready
                    } else {
                        PrefetchStatus::Pending
                    });
                PrefetchEntrySnapshot {
                    item_id: item.id.clone(),
                    status,
                    resolved_url,
                }
            })
            .collect()
    }
}
