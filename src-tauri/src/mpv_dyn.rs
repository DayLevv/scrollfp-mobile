//! Loader dinamis runtime untuk `libmpv-2.dll` (tanpa butuh `mpv.lib` saat compile).
//!
//! Keuntungan pendekatan ini di Windows:
//! - Cukup taruh `libmpv-2.dll` di `src-tauri/binaries/libmpv-2.dll` atau di sebelah `.exe`.
//! - Tidak perlu dependency crate `libmpv2` / C headers / MSVC import library.
//! - Kepatuhan LGPL lebih bersih karena pengguna bisa mengganti `libmpv-2.dll` secara bebas.
//! - Bila DLL belum tersedia, aplikasi otomatis berjalan dalam mode simulasi tanpa crash.

use std::path::PathBuf;

#[cfg(target_os = "windows")]
mod imp {
    use super::candidate_dll_paths;
    use crate::error::{AppError, AppResult};
    use std::ffi::{c_char, c_int, c_void, CStr, CString};
    use std::path::PathBuf;
    use std::sync::Arc;

    type HMODULE = *mut c_void;

    const MPV_FORMAT_STRING: c_int = 1;
    const MPV_FORMAT_FLAG: c_int = 3;
    const MPV_FORMAT_INT64: c_int = 4;
    const MPV_FORMAT_DOUBLE: c_int = 5;
    const MPV_FORMAT_NODE: c_int = 6;
    const MPV_FORMAT_NODE_ARRAY: c_int = 7;

    #[repr(C)]
    struct MpvNodeList {
        num: c_int,
        values: *mut MpvNode,
        keys: *mut *mut c_char,
    }

    #[repr(C)]
    union MpvNodeUnion {
        string: *mut c_char,
        list: *mut MpvNodeList,
    }

    #[repr(C)]
    struct MpvNode {
        u: MpvNodeUnion,
        format: c_int,
    }

    type FnMpvCreate = unsafe extern "C" fn() -> *mut c_void;
    type FnMpvInitialize = unsafe extern "C" fn(ctx: *mut c_void) -> c_int;
    type FnMpvTerminateDestroy = unsafe extern "C" fn(ctx: *mut c_void);
    type FnMpvSetOptionString =
        unsafe extern "C" fn(ctx: *mut c_void, name: *const c_char, data: *const c_char) -> c_int;
    type FnMpvSetPropertyString =
        unsafe extern "C" fn(ctx: *mut c_void, name: *const c_char, data: *const c_char) -> c_int;
    type FnMpvSetProperty = unsafe extern "C" fn(
        ctx: *mut c_void,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    type FnMpvGetProperty = unsafe extern "C" fn(
        ctx: *mut c_void,
        name: *const c_char,
        format: c_int,
        data: *mut c_void,
    ) -> c_int;
    type FnMpvCommand = unsafe extern "C" fn(ctx: *mut c_void, args: *const *const c_char) -> c_int;
    type FnMpvErrorString = unsafe extern "C" fn(error: c_int) -> *const c_char;

    extern "system" {
        fn LoadLibraryW(lp_lib_file_name: *const u16) -> HMODULE;
        fn GetProcAddress(h_module: HMODULE, lp_proc_name: *const c_char) -> *mut c_void;
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe fn load_sym<T: Copy>(module: HMODULE, name: &str) -> AppResult<T> {
        let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
        let ptr = GetProcAddress(module, cname.as_ptr());
        if ptr.is_null() {
            return Err(AppError::Player(format!(
                "simbol libmpv tidak ditemukan: {name}"
            )));
        }
        Ok(std::mem::transmute_copy(&ptr))
    }

    pub struct MpvLibrary {
        _module: HMODULE,
        #[allow(dead_code)]
        pub dll_path: PathBuf,
        mpv_create: FnMpvCreate,
        mpv_initialize: FnMpvInitialize,
        mpv_terminate_destroy: FnMpvTerminateDestroy,
        mpv_set_option_string: FnMpvSetOptionString,
        mpv_set_property_string: FnMpvSetPropertyString,
        mpv_set_property: FnMpvSetProperty,
        mpv_get_property: FnMpvGetProperty,
        mpv_command: FnMpvCommand,
        mpv_error_string: FnMpvErrorString,
    }

    // Handle modul DLL aman dibagikan antar thread setelah dimuat.
    unsafe impl Send for MpvLibrary {}
    unsafe impl Sync for MpvLibrary {}

    impl MpvLibrary {
        pub fn try_load() -> Option<Arc<Self>> {
            for path in candidate_dll_paths() {
                let wpath = wide(&path.to_string_lossy());
                let module = unsafe { LoadLibraryW(wpath.as_ptr()) };
                if module.is_null() {
                    continue;
                }
                match unsafe { Self::from_module(module, path.clone()) } {
                    Ok(lib) => {
                        eprintln!("[libmpv] berhasil memuat DLL dari: {}", path.display());
                        return Some(Arc::new(lib));
                    }
                    Err(err) => {
                        eprintln!("[libmpv] gagal membaca simbol dari {}: {err}", path.display());
                    }
                }
            }
            eprintln!(
                "[libmpv] libmpv-2.dll belum ditemukan; berjalan dalam mode simulasi. \
                 Letakkan libmpv-2.dll di src-tauri/binaries/libmpv-2.dll untuk mengaktifkan video native."
            );
            None
        }

        unsafe fn from_module(module: HMODULE, dll_path: PathBuf) -> AppResult<Self> {
            Ok(Self {
                _module: module,
                dll_path,
                mpv_create: load_sym(module, "mpv_create")?,
                mpv_initialize: load_sym(module, "mpv_initialize")?,
                mpv_terminate_destroy: load_sym(module, "mpv_terminate_destroy")?,
                mpv_set_option_string: load_sym(module, "mpv_set_option_string")?,
                mpv_set_property_string: load_sym(module, "mpv_set_property_string")?,
                mpv_set_property: load_sym(module, "mpv_set_property")?,
                mpv_get_property: load_sym(module, "mpv_get_property")?,
                mpv_command: load_sym(module, "mpv_command")?,
                mpv_error_string: load_sym(module, "mpv_error_string")?,
            })
        }

        fn error_text(&self, code: c_int) -> String {
            let ptr = unsafe { (self.mpv_error_string)(code) };
            if ptr.is_null() {
                format!("mpv error {code}")
            } else {
                unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned()
            }
        }
    }

    /// Satu instance `mpv_handle` milik satu slot dalam player pool 3-slot.
    pub struct MpvInstance {
        lib: Arc<MpvLibrary>,
        handle: *mut c_void,
    }

    // Dijaga oleh `Mutex<PlayerPool>` sehingga tidak diakses bersamaan.
    unsafe impl Send for MpvInstance {}

    impl MpvInstance {
        pub fn new(lib: Arc<MpvLibrary>) -> AppResult<Self> {
            let handle = unsafe { (lib.mpv_create)() };
            if handle.is_null() {
                return Err(AppError::Player("mpv_create() mengembalikan null".to_string()));
            }
            Ok(Self { lib, handle })
        }

        pub fn set_option_str(&self, name: &str, value: &str) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let cval = CString::new(value).map_err(|e| AppError::Player(e.to_string()))?;
            let rc = unsafe { (self.lib.mpv_set_option_string)(self.handle, cname.as_ptr(), cval.as_ptr()) };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_option_string({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn initialize(&self) -> AppResult<()> {
            let rc = unsafe { (self.lib.mpv_initialize)(self.handle) };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_initialize gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn set_property_str(&self, name: &str, value: &str) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let cval = CString::new(value).map_err(|e| AppError::Player(e.to_string()))?;
            let rc =
                unsafe { (self.lib.mpv_set_property_string)(self.handle, cname.as_ptr(), cval.as_ptr()) };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_property_string({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        /// Mengatur properti daftar string (mis. `http-header-fields`) via `MPV_FORMAT_NODE_ARRAY`
        /// agar nilai header yang mengandung koma (mis. `Cookie`) tidak pernah terpotong.
        pub fn set_property_str_list(&self, name: &str, items: &[String]) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let citems: Vec<CString> = items
                .iter()
                .filter_map(|s| CString::new(s.as_str()).ok())
                .collect();
            let mut nodes: Vec<MpvNode> = citems
                .iter()
                .map(|c| MpvNode {
                    u: MpvNodeUnion {
                        string: c.as_ptr() as *mut c_char,
                    },
                    format: MPV_FORMAT_STRING,
                })
                .collect();
            let mut list = MpvNodeList {
                num: nodes.len() as c_int,
                values: if nodes.is_empty() {
                    std::ptr::null_mut()
                } else {
                    nodes.as_mut_ptr()
                },
                keys: std::ptr::null_mut(),
            };
            let mut root = MpvNode {
                u: MpvNodeUnion { list: &mut list },
                format: MPV_FORMAT_NODE_ARRAY,
            };
            let rc = unsafe {
                (self.lib.mpv_set_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_NODE,
                    (&mut root as *mut MpvNode).cast(),
                )
            };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_property_str_list({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn set_property_flag(&self, name: &str, value: bool) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let mut flag: c_int = if value { 1 } else { 0 };
            let rc = unsafe {
                (self.lib.mpv_set_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_FLAG,
                    (&mut flag as *mut c_int).cast(),
                )
            };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_property({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn set_property_i64(&self, name: &str, value: i64) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let mut v = value;
            let rc = unsafe {
                (self.lib.mpv_set_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_INT64,
                    (&mut v as *mut i64).cast(),
                )
            };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_property({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn set_property_f64(&self, name: &str, value: f64) -> AppResult<()> {
            let cname = CString::new(name).map_err(|e| AppError::Player(e.to_string()))?;
            let mut v = value;
            let rc = unsafe {
                (self.lib.mpv_set_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_DOUBLE,
                    (&mut v as *mut f64).cast(),
                )
            };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_set_property({name}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }

        pub fn get_property_flag(&self, name: &str) -> Option<bool> {
            let cname = CString::new(name).ok()?;
            let mut flag: c_int = 0;
            let rc = unsafe {
                (self.lib.mpv_get_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_FLAG,
                    (&mut flag as *mut c_int).cast(),
                )
            };
            if rc < 0 {
                None
            } else {
                Some(flag != 0)
            }
        }

        pub fn get_property_i64(&self, name: &str) -> Option<i64> {
            let cname = CString::new(name).ok()?;
            let mut val: i64 = 0;
            let rc = unsafe {
                (self.lib.mpv_get_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_INT64,
                    (&mut val as *mut i64).cast(),
                )
            };
            if rc < 0 {
                None
            } else {
                Some(val)
            }
        }

        pub fn get_property_f64(&self, name: &str) -> Option<f64> {
            let cname = CString::new(name).ok()?;
            let mut val: f64 = 0.0;
            let rc = unsafe {
                (self.lib.mpv_get_property)(
                    self.handle,
                    cname.as_ptr(),
                    MPV_FORMAT_DOUBLE,
                    (&mut val as *mut f64).cast(),
                )
            };
            if rc < 0 {
                None
            } else {
                Some(val)
            }
        }

        pub fn command(&self, args: &[&str]) -> AppResult<()> {
            let cargs: Vec<CString> = args
                .iter()
                .map(|a| CString::new(*a).map_err(|e| AppError::Player(e.to_string())))
                .collect::<AppResult<_>>()?;
            let mut ptrs: Vec<*const c_char> = cargs.iter().map(|c| c.as_ptr()).collect();
            ptrs.push(std::ptr::null());

            let rc = unsafe { (self.lib.mpv_command)(self.handle, ptrs.as_ptr()) };
            if rc < 0 {
                return Err(AppError::Player(format!(
                    "mpv_command({args:?}) gagal: {}",
                    self.lib.error_text(rc)
                )));
            }
            Ok(())
        }
    }

    impl Drop for MpvInstance {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    (self.lib.mpv_terminate_destroy)(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use crate::error::AppResult;
    use std::path::PathBuf;
    use std::sync::Arc;

    pub struct MpvLibrary {
        #[allow(dead_code)]
        pub dll_path: PathBuf,
    }

    impl MpvLibrary {
        pub fn try_load() -> Option<Arc<Self>> {
            None
        }
    }

    pub struct MpvInstance;

    impl MpvInstance {
        pub fn new(_lib: Arc<MpvLibrary>) -> AppResult<Self> {
            Ok(Self)
        }
        pub fn set_option_str(&self, _name: &str, _value: &str) -> AppResult<()> {
            Ok(())
        }
        pub fn initialize(&self) -> AppResult<()> {
            Ok(())
        }
        pub fn set_property_str(&self, _name: &str, _value: &str) -> AppResult<()> {
            Ok(())
        }
        pub fn set_property_str_list(&self, _name: &str, _items: &[String]) -> AppResult<()> {
            Ok(())
        }
        pub fn set_property_flag(&self, _name: &str, _value: bool) -> AppResult<()> {
            Ok(())
        }
        pub fn set_property_i64(&self, _name: &str, _value: i64) -> AppResult<()> {
            Ok(())
        }
        pub fn set_property_f64(&self, _name: &str, _value: f64) -> AppResult<()> {
            Ok(())
        }
        pub fn get_property_flag(&self, _name: &str) -> Option<bool> {
            None
        }
        pub fn get_property_i64(&self, _name: &str) -> Option<i64> {
            None
        }
        pub fn get_property_f64(&self, _name: &str) -> Option<f64> {
            None
        }
        pub fn command(&self, _args: &[&str]) -> AppResult<()> {
            Ok(())
        }
    }
}

#[allow(dead_code)]
fn candidate_dll_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            paths.push(dir.join("libmpv-2.dll"));
            paths.push(dir.join("binaries").join("libmpv-2.dll"));
            paths.push(dir.join("resources").join("binaries").join("libmpv-2.dll"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        paths.push(cwd.join("src-tauri").join("binaries").join("libmpv-2.dll"));
        paths.push(cwd.join("binaries").join("libmpv-2.dll"));
    }
    paths.push(PathBuf::from("libmpv-2.dll"));
    paths
}

pub use imp::{MpvInstance, MpvLibrary};
