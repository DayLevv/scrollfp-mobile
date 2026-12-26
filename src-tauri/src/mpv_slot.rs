use crate::error::AppResult;
use crate::models::{AspectMode, FeedItem, SlotPhase, SlotRole, SlotSnapshot, StreamKind};
use crate::mpv_dyn::{MpvInstance, MpvLibrary};
use std::collections::HashMap;
use std::sync::Arc;

pub const PRELOAD_CACHE_SECS: u32 = 2;
pub const ACTIVE_CACHE_SECS: u32 = 6;
pub const DEMUXER_MAX_BYTES_ACTIVE: &str = "8MiB";
pub const DEMUXER_MAX_BYTES_PRELOAD: &str = "3MiB";
pub const DEMUXER_MAX_BACK_BYTES: &str = "2MiB";

/// Mencari berkas CA root bundle terpercaya di Windows agar `libmpv`/`libcurl`
/// dapat memverifikasi HTTPS tanpa menonaktifkan `tls-verify`.
fn find_ca_bundle_path() -> Option<String> {
    let mut candidates = Vec::new();
    for env_key in ["CURL_CA_BUNDLE", "SSL_CERT_FILE"] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                candidates.push(std::path::PathBuf::from(trimmed));
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["cacert.pem", "curl-ca-bundle.crt", "ca-bundle.crt"] {
                candidates.push(dir.join(name));
                candidates.push(dir.join("binaries").join(name));
                candidates.push(dir.join("resources").join("binaries").join(name));
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for name in ["cacert.pem", "curl-ca-bundle.crt", "ca-bundle.crt"] {
            candidates.push(cwd.join("src-tauri").join("binaries").join(name));
            candidates.push(cwd.join("binaries").join(name));
        }
    }
    #[cfg(target_os = "windows")]
    {
        candidates.push(std::path::PathBuf::from(
            r"C:\Program Files\Git\mingw64\etc\ssl\certs\ca-bundle.crt",
        ));
        candidates.push(std::path::PathBuf::from(
            r"C:\Program Files\Git\usr\ssl\certs\ca-bundle.crt",
        ));
    }

    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().replace('\\', "/"))
}

fn sanitize_header_value(raw: &str) -> String {
    raw.replace(['\r', '\n'], "").trim().to_string()
}

fn find_header_ci<'a>(headers: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

/// Format custom HTTP header menjadi array `Key: Value` untuk `http-header-fields`
/// (`MPV_FORMAT_NODE_ARRAY`) agar tanda koma di dalam `Cookie` tidak memecah header.
pub fn format_mpv_header_list(headers: &HashMap<String, String>) -> Vec<String> {
    headers
        .iter()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            lower != "user-agent" && lower != "referer" && lower != "host" && lower != "content-length"
        })
        .filter_map(|(k, v)| {
            let ck = sanitize_header_value(k);
            let cv = sanitize_header_value(v);
            if ck.is_empty() || cv.is_empty() {
                None
            } else {
                Some(format!("{ck}: {cv}"))
            }
        })
        .collect()
}

/// Pertahankan kompatibilitas signature helper lama (dipakai bila format string dibutuhkan).
#[allow(dead_code)]
pub fn format_mpv_headers(headers: &HashMap<String, String>) -> String {
    format_mpv_header_list(headers).join(",")
}

/// Representasi satu slot `libmpv` yang didaur ulang di dalam player pool 3-slot.
/// - Jika `libmpv-2.dll` berhasil dimuat secara dinamis (`mpv_dyn`), slot memegang instance GPU asli.
/// - Jika DLL belum ada, slot berjalan dalam mode simulasi aman tanpa crash.
pub struct MpvSlot {
    pub slot_id: usize,
    pub role: SlotRole,
    pub item_id: Option<String>,
    pub phase: SlotPhase,
    pub cache_secs: u32,
    pub buffered_secs: f64,
    pub stream_kind: StreamKind,
    pub has_headers: bool,
    pub attached_hwnd: Option<isize>,
    mpv: Option<MpvInstance>,
}

impl MpvSlot {
    pub fn new(slot_id: usize, role: SlotRole) -> AppResult<Self> {
        Ok(Self {
            slot_id,
            role,
            item_id: None,
            phase: SlotPhase::Idle,
            cache_secs: if role == SlotRole::Current {
                ACTIVE_CACHE_SECS
            } else {
                PRELOAD_CACHE_SECS
            },
            buffered_secs: 0.0,
            stream_kind: StreamKind::Unknown,
            has_headers: false,
            attached_hwnd: None,
            mpv: None,
        })
    }

    /// Membuat instance `libmpv` baru dan mengikatnya permanen ke child `HWND`.
    /// Dipanggil di background thread (`spawn_blocking`) agar main GUI thread bebas
    /// memompa pesan Win32 tanpa deadlock.
    pub fn build_native_instance(
        lib: Arc<MpvLibrary>,
        slot_id: usize,
        hwnd: isize,
        cache_secs: u32,
    ) -> AppResult<MpvInstance> {
        let ca_bundle = find_ca_bundle_path();
        if slot_id == 0 {
            if let Some(ref p) = ca_bundle {
                eprintln!("[libmpv] memakai CA bundle: {p}");
            } else {
                eprintln!("[libmpv] PERINGATAN: CA bundle (cacert.pem) tidak ditemukan.");
            }
        }

        let configure_and_init = |vo: &str| -> AppResult<MpvInstance> {
            let instance = MpvInstance::new(Arc::clone(&lib))?;
            let _ = instance.set_option_str("wid", &hwnd.to_string());
            let _ = instance.set_option_str("vo", vo);
            let _ = instance.set_option_str("profile", "fast");
            #[cfg(target_os = "windows")]
            {
                let _ = instance.set_option_str("gpu-api", "d3d11");
                let _ = instance.set_option_str("hwdec", "d3d11va,dxva2,auto-safe");
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = instance.set_option_str("hwdec", "auto-safe");
            }
            // Ringan di laptop/iGPU: hindari shader scaling berat & zero disk cache churn.
            let _ = instance.set_option_str("scale", "bilinear");
            let _ = instance.set_option_str("dscale", "bilinear");
            let _ = instance.set_option_str("cscale", "bilinear");
            let _ = instance.set_option_str("dither", "no");
            let _ = instance.set_option_str("correct-downscaling", "no");
            let _ = instance.set_option_str("linear-downscaling", "no");
            let _ = instance.set_option_str("sigmoid-upscaling", "no");
            let _ = instance.set_option_str("interpolation", "no");
            let _ = instance.set_option_str("cache", "yes");
            let _ = instance.set_option_str("cache-on-disk", "no");
            let _ = instance.set_option_str("demuxer-max-bytes", DEMUXER_MAX_BYTES_PRELOAD);
            let _ = instance.set_option_str("demuxer-max-back-bytes", DEMUXER_MAX_BACK_BYTES);
            let _ = instance.set_option_str("tls-verify", "yes");
            if let Some(ref ca_path) = ca_bundle {
                static SET_CA_ENV: std::sync::Once = std::sync::Once::new();
                SET_CA_ENV.call_once(|| {
                    if std::env::var_os("CURL_CA_BUNDLE").is_none() {
                        std::env::set_var("CURL_CA_BUNDLE", ca_path);
                    }
                    if std::env::var_os("SSL_CERT_FILE").is_none() {
                        std::env::set_var("SSL_CERT_FILE", ca_path);
                    }
                });
                let _ = instance.set_option_str("tls-ca-file", ca_path);
            }
            if slot_id == 0 {
                let log_path = std::env::temp_dir()
                    .join("scrollfp-mpv.log")
                    .to_string_lossy()
                    .replace('\\', "/");
                let _ = instance.set_option_str("log-file", &log_path);
            }
            let _ = instance.set_option_str("keepaspect", "yes");
            let _ = instance.set_option_str("force-window", "yes");
            let _ = instance.set_option_str("idle", "yes");
            let _ = instance.set_option_str("loop-file", "inf");
            let _ = instance.set_option_str("osc", "no");
            let _ = instance.set_option_str("osd-level", "0");
            let _ = instance.set_option_str("ytdl", "no");
            let _ = instance.set_option_str("input-default-bindings", "no");
            let _ = instance.set_option_str("input-vo-keyboard", "no");
            let _ = instance.set_option_str("background", "color");
            let _ = instance.set_option_str("background-color", "#000000");
            let _ = instance.set_option_str("terminal", "yes");
            let _ = instance.set_option_str("msg-level", "cplayer=error,ffmpeg=error,curl=error");
            let _ = instance.set_option_str("pause", "yes");
            instance.initialize()?;
            let _ = instance.set_property_i64("cache-secs", cache_secs as i64);
            let _ = instance.set_property_f64("panscan", 0.0);
            let _ = instance.set_property_flag("pause", true);
            Ok(instance)
        };

        // Utamakan `vo=gpu` + D3D11 (jauh lebih ringan di iGPU laptop dibanding `gpu-next`/libplacebo).
        match configure_and_init("gpu") {
            Ok(instance) => {
                eprintln!("[libmpv] slot #{slot_id} siap (vo=gpu, d3d11 fast, hwnd={hwnd})");
                Ok(instance)
            }
            Err(err) => {
                eprintln!("[libmpv] slot #{slot_id} vo=gpu gagal ({err}), fallback ke vo=gpu-next");
                let instance = configure_and_init("gpu-next")?;
                eprintln!("[libmpv] slot #{slot_id} siap (vo=gpu-next, hwnd={hwnd})");
                Ok(instance)
            }
        }
    }

    pub fn attach_native_instance(&mut self, hwnd: isize, instance: MpvInstance) {
        self.attached_hwnd = Some(hwnd);
        self.mpv = Some(instance);
    }

    pub fn is_native(&self) -> bool {
        self.mpv.is_some()
    }

    /// Memuat item ke slot. Untuk slot `next`, gunakan `paused = true` agar koneksi & buffer
    /// awal sudah siap sebelum user melakukan scroll.
    pub fn load(&mut self, item: &FeedItem, paused: bool) -> AppResult<()> {
        self.item_id = Some(item.id.clone());
        self.stream_kind = item.stream_kind();
        self.has_headers = item.headers.as_ref().map(|h| !h.is_empty()).unwrap_or(false);
        self.cache_secs = if paused {
            PRELOAD_CACHE_SECS
        } else {
            ACTIVE_CACHE_SECS
        };

        if let Some(mpv) = &self.mpv {
            // Bila memuat lewat proxy loopback lokal, kosongkan header agar tidak bocor / konflik.
            let is_loopback_proxy = item.video_url.starts_with("http://127.0.0.1:");
            if !is_loopback_proxy {
                if let Some(headers) = &item.headers {
                    let ua = find_header_ci(headers, "user-agent")
                        .map(sanitize_header_value)
                        .unwrap_or_default();
                    let referrer = find_header_ci(headers, "referer")
                        .map(sanitize_header_value)
                        .unwrap_or_default();
                    let extra = format_mpv_header_list(headers);
                    if let Err(err) = mpv.set_property_str("user-agent", &ua) {
                        eprintln!("[libmpv] slot #{} set user-agent error: {err}", self.slot_id);
                    }
                    if let Err(err) = mpv.set_property_str("referrer", &referrer) {
                        eprintln!("[libmpv] slot #{} set referrer error: {err}", self.slot_id);
                    }
                    if let Err(err) = mpv.set_property_str_list("http-header-fields", &extra) {
                        eprintln!("[libmpv] slot #{} set http-header-fields error: {err}", self.slot_id);
                    }
                } else {
                    let _ = mpv.set_property_str("user-agent", "");
                    let _ = mpv.set_property_str("referrer", "");
                    let _ = mpv.set_property_str_list("http-header-fields", &[]);
                }
            } else {
                let _ = mpv.set_property_str("user-agent", "");
                let _ = mpv.set_property_str("referrer", "");
                let _ = mpv.set_property_str_list("http-header-fields", &[]);
            }

            let _ = mpv.set_property_i64("cache-secs", self.cache_secs as i64);
            let _ = mpv.set_property_str(
                "demuxer-max-bytes",
                if paused {
                    DEMUXER_MAX_BYTES_PRELOAD
                } else {
                    DEMUXER_MAX_BYTES_ACTIVE
                },
            );
            let _ = mpv.set_property_flag("pause", paused);
            let header_keys = item
                .headers
                .as_ref()
                .map(|h| {
                    let mut ks: Vec<&str> = h.keys().map(String::as_str).collect();
                    ks.sort();
                    ks.join(",")
                })
                .unwrap_or_default();
            eprintln!(
                "[libmpv] slot #{} load {} (pause={paused}, kind={:?}, headers=[{header_keys}]) -> {}",
                self.slot_id, item.id, self.stream_kind, item.video_url
            );
            mpv.command(&["loadfile", &item.video_url, "replace"])?;
            self.buffered_secs = 0.0;
            self.phase = if paused {
                SlotPhase::Preloaded
            } else {
                SlotPhase::Loading
            };
        } else {
            self.phase = if paused {
                SlotPhase::Preloaded
            } else {
                SlotPhase::Playing
            };
            self.buffered_secs = if paused { 3.5 } else { 5.0 };
        }
        Ok(())
    }

    pub fn set_paused(&mut self, paused: bool) -> AppResult<()> {
        if let Some(mpv) = &self.mpv {
            mpv.set_property_flag("pause", paused)?;
            let _ = mpv.set_property_i64(
                "cache-secs",
                if paused {
                    PRELOAD_CACHE_SECS
                } else {
                    ACTIVE_CACHE_SECS
                } as i64,
            );
            let _ = mpv.set_property_str(
                "demuxer-max-bytes",
                if paused {
                    DEMUXER_MAX_BYTES_PRELOAD
                } else {
                    DEMUXER_MAX_BYTES_ACTIVE
                },
            );
        }
        if self.item_id.is_some() {
            self.phase = if paused {
                SlotPhase::Paused
            } else if self.has_first_frame_ready() {
                SlotPhase::Playing
            } else {
                SlotPhase::Loading
            };
        }
        Ok(())
    }

    pub fn set_mute(&mut self, muted: bool) -> AppResult<()> {
        if let Some(mpv) = &self.mpv {
            let _ = mpv.set_property_flag("mute", muted);
        }
        Ok(())
    }

    /// Mode rasio layar: `Fit` (default, 16:9 utuh) atau `Fill` (cover penuh layar).
    pub fn set_aspect_mode(&mut self, mode: AspectMode) -> AppResult<()> {
        if let Some(mpv) = &self.mpv {
            let panscan = match mode {
                AspectMode::Fit => 0.0f64,
                AspectMode::Fill => 1.0f64,
            };
            let _ = mpv.set_property_f64("panscan", panscan);
        }
        Ok(())
    }

    /// Mengembalikan ringkasan diagnostik playback & apakah mpv sudah kembali idle (gagal buka stream).
    pub fn diagnostic_state(&self) -> (bool, String) {
        let Some(mpv) = &self.mpv else {
            return (false, "sim".to_string());
        };
        let idle_active = mpv.get_property_flag("idle-active").unwrap_or(false);
        let core_idle = mpv.get_property_flag("core-idle").unwrap_or(true);
        let vo_ready = mpv.get_property_flag("vo-configured").unwrap_or(false);
        let dwidth = mpv.get_property_i64("dwidth").unwrap_or(0);
        let time_pos = mpv.get_property_f64("time-pos").unwrap_or(-1.0);
        let eof = mpv.get_property_flag("eof-reached").unwrap_or(false);
        // Jangan bergantung pada dwidth == 0 karena slot daur ulang bisa menyisakan dwidth video lama.
        let failed = (idle_active || eof) && time_pos < 0.0;
        let summary = format!(
            "idle_active={idle_active} core_idle={core_idle} vo={vo_ready} dwidth={dwidth} time={time_pos:.2} buf={:.1}s",
            self.buffered_secs
        );
        (failed, summary)
    }

    /// Deteksi frame pertama asli dari `libmpv` agar thumbnail tidak menghilang saat
    /// canvas `force-window` masih kosong (`idle=true`) atau saat stream gagal dibuka.
    pub fn has_first_frame_ready(&self) -> bool {
        let Some(mpv) = &self.mpv else {
            return true;
        };
        let idle = mpv.get_property_flag("core-idle").unwrap_or(true);
        let vo_ready = mpv.get_property_flag("vo-configured").unwrap_or(false);
        let dwidth = mpv.get_property_i64("dwidth").unwrap_or(0);
        let time_pos = mpv.get_property_f64("time-pos").unwrap_or(-1.0);
        !idle && vo_ready && dwidth > 0 && time_pos >= 0.0
    }

    /// Perbarui estimasi durasi buffer nyata dari `demuxer-cache-duration`.
    pub fn refresh_buffer_metrics(&mut self) {
        if let Some(mpv) = &self.mpv {
            if let Some(dur) = mpv.get_property_f64("demuxer-cache-duration") {
                self.buffered_secs = (dur * 10.0).round() / 10.0;
            }
            if self.phase == SlotPhase::Loading && self.has_first_frame_ready() {
                let dwidth = mpv.get_property_i64("dwidth").unwrap_or(0);
                let dheight = mpv.get_property_i64("dheight").unwrap_or(0);
                let time_pos = mpv.get_property_f64("time-pos").unwrap_or(0.0);
                eprintln!(
                    "[libmpv] slot #{} FRAME READY: {dwidth}x{dheight} time={time_pos:.2}s buf={:.1}s",
                    self.slot_id, self.buffered_secs
                );
                self.phase = SlotPhase::Playing;
            }
            if let Some(idle_active) = mpv.get_property_flag("idle-active") {
                if idle_active && self.phase == SlotPhase::Loading {
                    let dwidth = mpv.get_property_i64("dwidth").unwrap_or(0);
                    if dwidth == 0 {
                        self.phase = SlotPhase::Error;
                    }
                }
            }
        }
    }

    /// Mengosongkan buffer item yang sudah jauh terlewati agar RAM & slot hardware decoder aman.
    pub fn evict(&mut self) -> AppResult<()> {
        if let Some(mpv) = &self.mpv {
            let _ = mpv.command(&["stop"]);
        }
        self.item_id = None;
        self.phase = SlotPhase::Idle;
        self.buffered_secs = 0.0;
        self.stream_kind = StreamKind::Unknown;
        self.has_headers = false;
        Ok(())
    }

    pub fn snapshot(&self) -> SlotSnapshot {
        SlotSnapshot {
            slot_id: self.slot_id,
            role: self.role,
            item_id: self.item_id.clone(),
            phase: self.phase,
            cache_secs: self.cache_secs,
            buffered_secs: self.buffered_secs,
            stream_kind: self.stream_kind,
            has_headers: self.has_headers,
        }
    }
}
