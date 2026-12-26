use crate::error::{AppError, AppResult};
use crate::models::{AspectMode, FeedItem, MediaKind, PoolSnapshot, PrefetchEntrySnapshot, SlotRole};
use crate::mpv_dyn::{MpvInstance, MpvLibrary};
use crate::mpv_slot::MpvSlot;
use crate::win_viewport::WinViewport;
use std::sync::Arc;

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn is_direct_progressive_video(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let base = lower.split(['?', '#']).next().unwrap_or(&lower);
    base.ends_with(".mp4")
        || base.ends_with(".m4v")
        || base.ends_with(".webm")
        || base.ends_with(".mov")
}

/// Player pool tetap berisi 3 slot (`prev`, `current`, `next`).
/// Tidak pernah membuat instance `mpv` atau child `HWND` baru per item — cukup rotasi & toggle visibilitas.
pub struct PlayerPool {
    slots: [MpvSlot; 3],
    items: Vec<FeedItem>,
    active_index: usize,
    aspect_mode: AspectMode,
    muted: bool,
    paused: bool,
    viewport: Arc<WinViewport>,
    mpv_lib: Option<Arc<MpvLibrary>>,
    video_proxy: Option<(u16, String)>,
}

impl PlayerPool {
    pub fn new(viewport: Arc<WinViewport>) -> AppResult<Self> {
        let mpv_lib = MpvLibrary::try_load();
        Ok(Self {
            slots: [
                MpvSlot::new(0, SlotRole::Prev)?,
                MpvSlot::new(1, SlotRole::Current)?,
                MpvSlot::new(2, SlotRole::Next)?,
            ],
            items: Vec::new(),
            active_index: 0,
            aspect_mode: AspectMode::Fit,
            muted: false,
            paused: false,
            viewport,
            mpv_lib,
            video_proxy: None,
        })
    }

    pub fn set_video_proxy(&mut self, port: u16, token: String) {
        self.video_proxy = Some((port, token));
    }

    /// Membungkus URL MP4/WebM/M4V/MOV yang membawa header sesi lewat proxy loopback lokal
    /// (Rust `rustls-tls` + `Range` 206) agar bebas error CA bundle `libcurl` di Windows.
    fn wrap_for_playback(&self, item: &FeedItem) -> FeedItem {
        let Some((port, ref token)) = self.video_proxy else {
            return item.clone();
        };
        let has_headers = item.headers.as_ref().map(|h| !h.is_empty()).unwrap_or(false);
        if !has_headers
            || item.media_kind != MediaKind::Video
            || !(item.video_url.starts_with("http://") || item.video_url.starts_with("https://"))
            || !is_direct_progressive_video(&item.video_url)
        {
            return item.clone();
        }
        let mut copy = item.clone();
        copy.video_url = format!(
            "http://127.0.0.1:{port}/api/video?t={}&url={}",
            encode_query_component(token),
            encode_query_component(&item.video_url)
        );
        copy
    }

    pub fn mpv_lib(&self) -> Option<Arc<MpvLibrary>> {
        self.mpv_lib.clone()
    }

    pub fn slot_cache_secs(&self) -> [u32; 3] {
        [
            self.slots[0].cache_secs,
            self.slots[1].cache_secs,
            self.slots[2].cache_secs,
        ]
    }

    pub fn is_native_mpv(&self) -> bool {
        self.slots.iter().any(|s| s.is_native())
    }

    /// Menempelkan 3 instance `libmpv` yang sudah selesai diinisialisasi di background thread.
    pub fn attach_native_instances(&mut self, hwnds: [isize; 3], instances: [Option<MpvInstance>; 3]) {
        for (idx, inst_opt) in instances.into_iter().enumerate() {
            if let Some(inst) = inst_opt {
                self.slots[idx].attach_native_instance(hwnds[idx], inst);
            }
        }
        if let Some(cur_id) = self
            .slots
            .iter()
            .find(|s| s.role == SlotRole::Current)
            .map(|s| s.slot_id)
        {
            self.viewport.set_active_slot(cur_id);
        }
        self.viewport.sync_geometry();
    }

    pub fn is_current_first_frame_ready(&mut self, item_id: &str) -> bool {
        for slot in &mut self.slots {
            slot.refresh_buffer_metrics();
        }
        self.slots
            .iter()
            .find(|s| s.role == SlotRole::Current && s.item_id.as_deref() == Some(item_id))
            .map(|s| s.has_first_frame_ready())
            .unwrap_or(false)
    }

    /// Mengecek apakah slot aktif gagal membuka stream (`idle-active` / `eof` sebelum frame pertama)
    /// beserta ringkasan diagnostiknya.
    pub fn current_failure_diag(&self, item_id: &str) -> Option<(bool, String)> {
        self.slots
            .iter()
            .find(|s| s.role == SlotRole::Current && s.item_id.as_deref() == Some(item_id))
            .map(|s| s.diagnostic_state())
    }

    /// Mencoba memuat ulang item aktif tanpa header `Cookie` (fallback bila CDN menolak cookie sesi).
    pub fn retry_current_without_cookies(&mut self, item_id: &str) -> bool {
        let Some(mut item) = self.items.iter().find(|i| i.id == item_id).cloned() else {
            return false;
        };
        let Some(headers) = item.headers.as_mut() else {
            return false;
        };
        let had_cookie = headers.keys().any(|k| k.eq_ignore_ascii_case("cookie"));
        if !had_cookie {
            return false;
        }
        headers.retain(|k, _| !k.eq_ignore_ascii_case("cookie"));
        let load_item = self.wrap_for_playback(&item);
        if load_item.video_url.starts_with("http://127.0.0.1:") {
            // Proxy `/api/video` sudah otomatis retry tanpa Cookie saat upstream menolak 401/403.
            return false;
        }
        if let Some(slot) = self.slot_mut_by_role(SlotRole::Current) {
            eprintln!("[libmpv] retry {} tanpa header Cookie...", item.id);
            return slot.load(&load_item, false).is_ok();
        }
        false
    }

    pub fn init_feed(&mut self, items: Vec<FeedItem>) -> AppResult<()> {
        for slot in &mut self.slots {
            slot.evict()?;
        }
        self.items = items;
        self.active_index = 0;
        self.paused = false;
        Ok(())
    }

    /// Menambahkan item halaman berikutnya tanpa mereset slot aktif.
    pub fn append_items(&mut self, new_items: Vec<FeedItem>) -> usize {
        let mut added = 0;
        for item in new_items {
            if !self.items.iter().any(|existing| existing.id == item.id) {
                self.items.push(item);
                added += 1;
            }
        }
        added
    }

    pub fn items(&self) -> &[FeedItem] {
        &self.items
    }

    pub fn active_index(&self) -> usize {
        self.active_index
    }

    pub fn update_resolved_item(&mut self, resolved: &FeedItem) {
        if let Some(existing) = self.items.iter_mut().find(|i| i.id == resolved.id) {
            *existing = resolved.clone();
        }
    }

    /// Jika item yang baru selesai di-resolve adalah item `N+1`, segera preload ke slot `next`
    /// dalam kondisi `pause=yes` tanpa menunggu scroll berikutnya.
    pub fn preload_if_next(&mut self, resolved: &FeedItem) -> AppResult<()> {
        let is_next = self
            .items
            .get(self.active_index + 1)
            .map(|i| i.id == resolved.id)
            .unwrap_or(false);
        if !is_next || resolved.media_kind != MediaKind::Video || resolved.video_url.is_empty() {
            return Ok(());
        }
        let load_item = self.wrap_for_playback(resolved);
        if let Some(next_slot) = self.slot_mut_by_role(SlotRole::Next) {
            if next_slot.item_id.as_deref() != Some(resolved.id.as_str()) {
                next_slot.load(&load_item, true)?;
            }
        }
        Ok(())
    }

    /// Sinkronkan pool 3-slot untuk `new_index`:
    /// - Putar `prev` / `current` / `next` dengan mendaur ulang slot yang sudah ter-preload bila cocok.
    /// - Preload item `N+1` dalam kondisi `pause=yes`.
    /// - Evict buffer untuk item di luar `[N-1..=N+1]`.
    pub fn activate(&mut self, new_index: usize) -> AppResult<(String, usize)> {
        if self.items.is_empty() {
            return Err(AppError::IndexOutOfRange(new_index));
        }
        let idx = new_index.min(self.items.len() - 1);
        self.active_index = idx;
        self.paused = false;

        let prev_item = idx.checked_sub(1).and_then(|i| self.items.get(i)).cloned();
        let cur_item = self.items[idx].clone();
        let next_item = self.items.get(idx + 1).cloned();

        // Jika post aktif adalah galeri foto, sembunyikan video host & pause semua slot video.
        if cur_item.media_kind == MediaKind::Gallery {
            self.viewport.hide_video();
            for slot in &mut self.slots {
                if slot.item_id.is_some() {
                    let _ = slot.set_paused(true);
                }
            }
            // Tetap preload slot next bila item N+1 berupa video agar scroll ke video berikutnya instan.
            if let Some(next_vid) = next_item.filter(|i| i.media_kind == MediaKind::Video && !i.video_url.is_empty()) {
                let load_next = self.wrap_for_playback(&next_vid);
                if let Some(next_slot) = self.slot_mut_by_role(SlotRole::Next) {
                    if next_slot.item_id.as_deref() != Some(next_vid.id.as_str()) {
                        let _ = next_slot.load(&load_next, true);
                    }
                }
            }
            let cur_slot_id = self
                .slots
                .iter()
                .find(|s| s.role == SlotRole::Current)
                .map(|s| s.slot_id)
                .unwrap_or(1);
            return Ok((cur_item.id, cur_slot_id));
        }

        // Cari apakah item `cur_item` sudah ada (mis. ter-preload di slot `next` atau `prev`).
        let reuse_idx = self
            .slots
            .iter()
            .position(|s| s.item_id.as_deref() == Some(cur_item.id.as_str()));

        let cur_slot_idx = reuse_idx.unwrap_or_else(|| {
            self.slots
                .iter()
                .position(|s| s.role == SlotRole::Current)
                .unwrap_or(1)
        });

        let prev_slot_idx = (cur_slot_idx + 2) % 3;
        let next_slot_idx = (cur_slot_idx + 1) % 3;

        // Perbarui role setiap slot
        self.slots[prev_slot_idx].role = SlotRole::Prev;
        self.slots[cur_slot_idx].role = SlotRole::Current;
        self.slots[next_slot_idx].role = SlotRole::Next;

        // Tampilkan hanya child HWND milik slot current di HWND_BOTTOM (tanpa recreate GPU context!)
        self.viewport.set_active_slot(self.slots[cur_slot_idx].slot_id);
        self.viewport.show_video();

        let cur_load = self.wrap_for_playback(&cur_item);
        let next_load = next_item.as_ref().map(|i| self.wrap_for_playback(i));
        let prev_load = prev_item.as_ref().map(|i| self.wrap_for_playback(i));

        // Aktifkan slot current
        {
            let cur_slot = &mut self.slots[cur_slot_idx];
            if cur_slot.item_id.as_deref() == Some(cur_item.id.as_str()) {
                cur_slot.set_paused(false)?;
            } else if !cur_item.video_url.is_empty() {
                cur_slot.load(&cur_load, false)?;
            }
            cur_slot.set_aspect_mode(self.aspect_mode)?;
            cur_slot.set_mute(self.muted)?;
        }

        // Preload slot next (pause=yes)
        {
            let next_slot = &mut self.slots[next_slot_idx];
            match next_load {
                Some(item) if item.media_kind == MediaKind::Video && !item.video_url.is_empty() => {
                    if next_slot.item_id.as_deref() != Some(item.id.as_str()) {
                        next_slot.load(&item, true)?;
                    } else {
                        next_slot.set_paused(true)?;
                    }
                }
                _ => next_slot.evict()?,
            }
        }

        // Pertahankan slot prev dalam kondisi pause (atau evict jika di awal feed)
        {
            let prev_slot = &mut self.slots[prev_slot_idx];
            match prev_load {
                Some(item) if item.media_kind == MediaKind::Video && !item.video_url.is_empty() => {
                    if prev_slot.item_id.as_deref() != Some(item.id.as_str()) {
                        prev_slot.load(&item, true)?;
                    } else {
                        prev_slot.set_paused(true)?;
                    }
                }
                _ => prev_slot.evict()?,
            }
        }

        Ok((cur_item.id, self.slots[cur_slot_idx].slot_id))
    }

    pub fn toggle_pause(&mut self) -> AppResult<bool> {
        self.paused = !self.paused;
        let paused = self.paused;
        if let Some(slot) = self.slot_mut_by_role(SlotRole::Current) {
            slot.set_paused(paused)?;
        }
        Ok(self.paused)
    }

    pub fn toggle_mute(&mut self) -> AppResult<bool> {
        self.muted = !self.muted;
        let muted = self.muted;
        for slot in &mut self.slots {
            slot.set_mute(muted)?;
        }
        Ok(self.muted)
    }

    pub fn set_aspect_mode(&mut self, mode: AspectMode) -> AppResult<AspectMode> {
        self.aspect_mode = mode;
        for slot in &mut self.slots {
            slot.set_aspect_mode(mode)?;
        }
        Ok(mode)
    }

    pub fn keep_window_ids(&self) -> Vec<String> {
        let start = self.active_index.saturating_sub(1);
        let end = (self.active_index + 5).min(self.items.len());
        self.items[start..end]
            .iter()
            .map(|i| i.id.clone())
            .collect()
    }

    pub fn snapshot(&self, prefetch: Vec<PrefetchEntrySnapshot>) -> PoolSnapshot {
        PoolSnapshot {
            active_index: self.active_index,
            total_items: self.items.len(),
            aspect_mode: self.aspect_mode,
            muted: self.muted,
            native_mpv: self.is_native_mpv(),
            slots: [
                self.slots[0].snapshot(),
                self.slots[1].snapshot(),
                self.slots[2].snapshot(),
            ],
            prefetch,
        }
    }

    fn slot_mut_by_role(&mut self, role: SlotRole) -> Option<&mut MpvSlot> {
        self.slots.iter_mut().find(|s| s.role == role)
    }
}
