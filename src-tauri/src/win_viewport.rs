//! Manajemen jendela video native Windows yang bebas deadlock dengan WebView2 (Tauri 2.0).
//!
//! Arsitektur **Synchronized Sibling Host Window**:
//! 1. Jendela utama Tauri (`main`) tetap menjadi jendela UI WebView2 transparan (`transparent: true`).
//! 2. Satu borderless `WS_POPUP` host window (`host_hwnd`) **dibuat di main GUI thread** dan
//!    selalu diletakkan tepat *di belakang* `main_hwnd` (`SetWindowPos(host, main, ...)`).
//!    Karena bukan `WS_CHILD` dari WebView2, tidak ada konflik clipping/DirectComposition maupun
//!    deadlock `SendMessage` antar-thread.
//! 3. Di dalam `host_hwnd` terdapat 3 child `HWND` permanen (`slot_hwnds[0..3]`) — satu per slot
//!    (`prev`, `current`, `next`). Saat scroll, kita cukup `ShowWindow` hide/show tanpa membuat
//!    ulang konteks GPU/decoder `libmpv`.

#[cfg(target_os = "windows")]
mod imp {
    use crate::error::{AppError, AppResult};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicUsize, Ordering};
    use std::sync::Once;

    type HWND = *mut c_void;
    type HMENU = *mut c_void;
    type HINSTANCE = *mut c_void;
    type HBRUSH = *mut c_void;

    #[repr(C)]
    #[derive(Default)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct WNDCLASSW {
        style: u32,
        lpfn_wnd_proc: Option<unsafe extern "system" fn(HWND, u32, usize, isize) -> isize>,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: HINSTANCE,
        h_icon: *mut c_void,
        h_cursor: *mut c_void,
        hbr_background: HBRUSH,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    const WS_POPUP: u32 = 0x8000_0000;
    const WS_CHILD: u32 = 0x4000_0000;
    const WS_CLIPSIBLINGS: u32 = 0x0400_0000;
    const WS_CLIPCHILDREN: u32 = 0x0200_0000;
    const WS_DISABLED: u32 = 0x0800_0000;

    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_NOPARENTNOTIFY: u32 = 0x0000_0004;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

    const SW_HIDE: i32 = 0;

    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const SWP_HIDEWINDOW: u32 = 0x0080;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const BLACK_BRUSH: i32 = 4;

    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> HINSTANCE;
        fn GetStockObject(i: i32) -> *mut c_void;
        fn DefWindowProcW(hwnd: HWND, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn RegisterClassW(lp_wnd_class: *const WNDCLASSW) -> u16;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            hwnd_parent: HWND,
            h_menu: HMENU,
            h_instance: HINSTANCE,
            lp_param: *mut c_void,
        ) -> HWND;
        fn DestroyWindow(hwnd: HWND) -> i32;
        fn GetClientRect(hwnd: HWND, lp_rect: *mut RECT) -> i32;
        fn ClientToScreen(hwnd: HWND, lp_point: *mut POINT) -> i32;
        fn IsIconic(hwnd: HWND) -> i32;
        fn SetWindowPos(
            hwnd: HWND,
            hwnd_insert_after: HWND,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> i32;
        fn ShowWindow(hwnd: HWND, n_cmd_show: i32) -> i32;
    }

    static REGISTER_HOST_CLASS: Once = Once::new();
    const HOST_CLASS_NAME: &str = "ScrollFeedVideoHost";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn ensure_host_class(h_instance: HINSTANCE) {
        REGISTER_HOST_CLASS.call_once(|| {
            let class_name = wide(HOST_CLASS_NAME);
            let wc = WNDCLASSW {
                style: 0,
                lpfn_wnd_proc: Some(DefWindowProcW),
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance,
                h_icon: std::ptr::null_mut(),
                h_cursor: std::ptr::null_mut(),
                hbr_background: unsafe { GetStockObject(BLACK_BRUSH) },
                lpsz_menu_name: std::ptr::null(),
                lpsz_class_name: class_name.as_ptr(),
            };
            unsafe {
                RegisterClassW(&wc);
            }
        });
    }

    fn client_screen_rect(main_hwnd: HWND) -> (i32, i32, i32, i32) {
        let mut rect = RECT::default();
        let mut origin = POINT::default();
        let ok_rect = unsafe { GetClientRect(main_hwnd, &mut rect) };
        let ok_pt = unsafe { ClientToScreen(main_hwnd, &mut origin) };
        if ok_rect == 0 || ok_pt == 0 {
            return (0, 0, 1280, 720);
        }
        (
            origin.x,
            origin.y,
            (rect.right - rect.left).max(1),
            (rect.bottom - rect.top).max(1),
        )
    }

    /// Handle lock-free yang aman dibaca langsung dari `on_window_event` (main GUI thread)
    /// tanpa pernah menyentuh `Mutex<PlayerPool>`.
    #[derive(Default)]
    pub struct WinViewport {
        main_hwnd: AtomicIsize,
        host_hwnd: AtomicIsize,
        slot_hwnds: [AtomicIsize; 3],
        active_slot: AtomicUsize,
        video_visible: AtomicBool,
    }

    impl WinViewport {
        pub fn new() -> Self {
            Self {
                main_hwnd: AtomicIsize::new(0),
                host_hwnd: AtomicIsize::new(0),
                slot_hwnds: [
                    AtomicIsize::new(0),
                    AtomicIsize::new(0),
                    AtomicIsize::new(0),
                ],
                active_slot: AtomicUsize::new(1),
                video_visible: AtomicBool::new(true),
            }
        }

        /// **WAJIB dipanggil di main GUI thread** (lewat `app.run_on_main_thread`).
        /// Membuat 1 borderless host `WS_POPUP` tepat di belakang `main_hwnd`
        /// serta 3 child `HWND` permanen untuk slot `prev`, `current`, `next`.
        pub fn init_on_main_thread(&self, main_hwnd_val: isize) -> AppResult<[isize; 3]> {
            let existing = [
                self.slot_hwnds[0].load(Ordering::Acquire),
                self.slot_hwnds[1].load(Ordering::Acquire),
                self.slot_hwnds[2].load(Ordering::Acquire),
            ];
            if self.main_hwnd.load(Ordering::Acquire) == main_hwnd_val
                && self.host_hwnd.load(Ordering::Acquire) != 0
                && existing.iter().all(|&h| h != 0)
            {
                self.sync_geometry();
                return Ok(existing);
            }

            self.destroy_on_main_thread();
            self.main_hwnd.store(main_hwnd_val, Ordering::Release);

            let main_hwnd = main_hwnd_val as HWND;
            let (x, y, w, h) = client_screen_rect(main_hwnd);
            let h_instance = unsafe { GetModuleHandleW(std::ptr::null()) };
            ensure_host_class(h_instance);

            let host_class = wide(HOST_CLASS_NAME);
            let empty = wide("");
            // `hwnd_parent = null` (unowned) agar `SetWindowPos(host, main, ...)` bisa menempatkannya
            // tepat DI BELAKANG jendela WebView2 utama tanpa menutupi UI overlay.
            let host = unsafe {
                CreateWindowExW(
                    WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                    host_class.as_ptr(),
                    empty.as_ptr(),
                    WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                    x,
                    y,
                    w,
                    h,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    h_instance,
                    std::ptr::null_mut(),
                )
            };
            if host.is_null() {
                return Err(AppError::Viewport(
                    "gagal membuat ScrollFeedVideoHost window".to_string(),
                ));
            }
            self.host_hwnd.store(host as isize, Ordering::Release);

            let child_class = wide("STATIC");
            let mut created = [0isize; 3];
            for (idx, slot_out) in created.iter_mut().enumerate() {
                let child = unsafe {
                    CreateWindowExW(
                        WS_EX_NOACTIVATE | WS_EX_NOPARENTNOTIFY,
                        child_class.as_ptr(),
                        empty.as_ptr(),
                        WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN | WS_DISABLED,
                        0,
                        0,
                        w,
                        h,
                        host,
                        std::ptr::null_mut(),
                        h_instance,
                        std::ptr::null_mut(),
                    )
                };
                if child.is_null() {
                    self.destroy_on_main_thread();
                    return Err(AppError::Viewport(format!(
                        "gagal membuat child HWND untuk slot mpv #{idx}"
                    )));
                }
                *slot_out = child as isize;
                self.slot_hwnds[idx].store(*slot_out, Ordering::Release);
                unsafe {
                    ShowWindow(child, SW_HIDE);
                }
            }

            let active = self.active_slot.load(Ordering::Acquire);
            self.set_active_slot(active);
            self.sync_geometry();
            eprintln!(
                "[viewport] host={:?} main={:?} rect=({x},{y},{w}x{h}) slots={created:?}",
                host as isize, main_hwnd_val
            );
            Ok(created)
        }

        /// Menampilkan hanya child `HWND` milik slot aktif dan menyembunyikan 2 slot lainnya.
        /// Aman dipanggil dari thread mana pun karena memakai `SWP_ASYNCWINDOWPOS`.
        pub fn set_active_slot(&self, slot_id: usize) {
            let active = slot_id.min(2);
            self.active_slot.store(active, Ordering::Release);

            let main_val = self.main_hwnd.load(Ordering::Acquire);
            let host_val = self.host_hwnd.load(Ordering::Acquire);
            if main_val == 0 || host_val == 0 {
                return;
            }
            let (_, _, w, h) = client_screen_rect(main_val as HWND);

            for (idx, slot_atomic) in self.slot_hwnds.iter().enumerate() {
                let child_val = slot_atomic.load(Ordering::Acquire);
                if child_val == 0 {
                    continue;
                }
                let child = child_val as HWND;
                unsafe {
                    if idx == active {
                        SetWindowPos(
                            child,
                            std::ptr::null_mut(),
                            0,
                            0,
                            w,
                            h,
                            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                        );
                    } else {
                        SetWindowPos(
                            child,
                            std::ptr::null_mut(),
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_ASYNCWINDOWPOS,
                        );
                    }
                }
            }
        }

        /// Sembunyikan `host_hwnd` sementara (dipakai saat post aktif berupa galeri foto).
        pub fn hide_video(&self) {
            self.video_visible.store(false, Ordering::Release);
            let host_val = self.host_hwnd.load(Ordering::Acquire);
            if host_val == 0 {
                return;
            }
            unsafe {
                SetWindowPos(
                    host_val as HWND,
                    std::ptr::null_mut(),
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_ASYNCWINDOWPOS,
                );
            }
        }

        /// Tampilkan kembali `host_hwnd` saat post aktif berupa video.
        pub fn show_video(&self) {
            self.video_visible.store(true, Ordering::Release);
            self.sync_geometry();
        }

        /// Sinkronkan posisi, ukuran, dan Z-order `host_hwnd` tepat di belakang `main_hwnd`.
        /// Lock-free — aman dipanggil langsung dari `WindowEvent::Moved` / `Resized` / `Focused`.
        pub fn sync_geometry(&self) {
            let main_val = self.main_hwnd.load(Ordering::Acquire);
            let host_val = self.host_hwnd.load(Ordering::Acquire);
            if main_val == 0 || host_val == 0 {
                return;
            }
            if !self.video_visible.load(Ordering::Acquire) {
                return;
            }
            let main_hwnd = main_val as HWND;
            let host_hwnd = host_val as HWND;

            unsafe {
                if IsIconic(main_hwnd) != 0 {
                    ShowWindow(host_hwnd, SW_HIDE);
                    return;
                }
            }

            let (x, y, w, h) = client_screen_rect(main_hwnd);
            unsafe {
                SetWindowPos(
                    host_hwnd,
                    main_hwnd,
                    x,
                    y,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                );
            }

            let active = self.active_slot.load(Ordering::Acquire).min(2);
            let child_val = self.slot_hwnds[active].load(Ordering::Acquire);
            if child_val != 0 {
                unsafe {
                    SetWindowPos(
                        child_val as HWND,
                        std::ptr::null_mut(),
                        0,
                        0,
                        w,
                        h,
                        SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_ASYNCWINDOWPOS,
                    );
                }
            }
        }

        /// Naikkan `host_hwnd` agar tetap menempel tepat di belakang `main_hwnd` saat fokus berubah.
        pub fn sync_z_order(&self) {
            let main_val = self.main_hwnd.load(Ordering::Acquire);
            let host_val = self.host_hwnd.load(Ordering::Acquire);
            if main_val == 0 || host_val == 0 {
                return;
            }
            if !self.video_visible.load(Ordering::Acquire) {
                return;
            }
            unsafe {
                if IsIconic(main_val as HWND) != 0 {
                    return;
                }
                SetWindowPos(
                    host_val as HWND,
                    main_val as HWND,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                );
            }
        }

        /// Hancurkan `host_hwnd` (beserta 3 child `HWND` di dalamnya).
        pub fn destroy_on_main_thread(&self) {
            for slot in &self.slot_hwnds {
                slot.store(0, Ordering::Release);
            }
            let host_val = self.host_hwnd.swap(0, Ordering::AcqRel);
            if host_val != 0 {
                unsafe {
                    DestroyWindow(host_val as HWND);
                }
            }
            self.main_hwnd.store(0, Ordering::Release);
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use crate::error::AppResult;

    #[derive(Default)]
    pub struct WinViewport;

    impl WinViewport {
        pub fn new() -> Self {
            Self
        }
        pub fn init_on_main_thread(&self, _main_hwnd: isize) -> AppResult<[isize; 3]> {
            Ok([0, 0, 0])
        }
        pub fn set_active_slot(&self, _slot_id: usize) {}
        pub fn hide_video(&self) {}
        pub fn show_video(&self) {}
        pub fn sync_geometry(&self) {}
        pub fn sync_z_order(&self) {}
        pub fn destroy_on_main_thread(&self) {}
    }
}

pub use imp::WinViewport;
