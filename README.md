# Scroll Feed Player (Tauri 2.0 + Rust + `libmpv`)

Aplikasi desktop Windows ringan untuk menonton video streaming web dengan mekanisme **feed scroll vertikal ala TikTok** (snap per video, autoplay instan), dirancang dengan arsitektur siap ekspansi ke **APK Android**.

## 1. Struktur Folder Proyek

```text
Scroll Fap/
├── README.md                    # Arsitektur, integrasi Windows/HWND, DLL, & lisensi
├── package.json                 # Script Vite + TypeScript + Tauri CLI
├── tsconfig.json
├── vite.config.ts
├── index.html                   # Entry HTML WebView
├── src/                         # Frontend ringan (tanpa framework berat)
│   ├── main.ts                  # Feed snap vertikal, keyboard/wheel, toggle fit/fill
│   ├── styles.css               # Scroll-snap CSS, backdrop thumbnail, overlay kontrol
│   ├── types.ts                 # Kontrak TS (cermin struct Rust)
│   ├── mock-feed.ts             # Data mock campuran MP4/HLS + thumbnail offline SVG
│   └── tauri-bridge.ts          # Wrapper invoke/listen Tauri 2.0 + fallback browser
└── src-tauri/
    ├── Cargo.toml               # Dependensi Rust (tauri 2, reqwest, tokio, serde)
    ├── build.rs                 # Build script Tauri
    ├── tauri.conf.json          # Konfigurasi window & bundling libmpv-2.dll
    ├── capabilities/
    │   └── default.json         # Izin capability Tauri 2.0
    ├── binaries/
    │   └── .gitkeep             # Tempat menaruh libmpv-2.dll (+ sidecar/dep bila perlu)
    └── src/
        ├── main.rs              # Entry point Windows
        ├── lib.rs               # Registrasi state, command invoke, event listener, setup bridge
        ├── bridge.rs            # Local HTTP/1.1 bridge (127.0.0.1:47821), command queue, proxy gambar
        ├── error.rs             # Tipe error terstruktur (serializable ke frontend)
        ├── models.rs            # FeedItem JSON, BridgeStatus, PushMode, PlayerEvent
        ├── extractor.rs         # Trait WebExtractor + HtmlExtractor (fallback) + MockExtractor
        ├── prefetch.rs          # Antrean prefetch N+1..N+4 (1 reqwest::Client keep-alive)
        ├── mpv_slot.rs          # Abstraksi 1 slot libmpv (GPU, header, cache terkontrol)
        └── player_pool.rs       # Pool 3 slot (prev, current, next) & rotasi/eviksi
extension/                       # Browser Extension (Chrome/Edge/Brave Manifest V3)
├── manifest.json                # Izin activeTab, scripting, cookies, webRequest, alarms
├── background.js                # Service worker: sniffer media, long-poll command, cookie sesi
├── extractor.js                 # Ekstraktor DOM live (post-card-feed, video, galeri, link-feed)
├── parsers.js                   # Parser HTML murni JS untuk resolve_item & fetch_page di SW
├── popup.html / popup.css / popup.js
```

## 1B. Arsitektur Extension Bridge (Browser → ScrollFp)

Alur data baru menjadikan **browser extension sebagai perantara** antara website yang sedang dibuka dan aplikasi desktop ScrollFp:

```text
Tab Web Aktif  ──►  Extension (MV3)  ──►  HTTP Bridge 127.0.0.1:47821  ──►  PlayerPool (libmpv)
                    • DOM / Video / Galeri   • POST /api/feed (replace|append)
                    • webRequest sniffer     • GET  /api/commands/next (long-poll)
                    • Cookie + Referer sesi  • POST /api/commands/result (lazy resolve / page 2+)
                    • Fetch halaman di browser • GET /api/image (proxy gambar bertoken)
```

### Cara Memasang Extension (Chrome / Edge / Brave)
1. Buka `chrome://extensions` (atau `edge://extensions`).
2. Aktifkan **Developer mode**.
3. Klik **Load unpacked** lalu pilih folder `extension/` di dalam proyek ini.
4. Jalankan ScrollFp (`npm run tauri dev`).
5. Buka website yang berisi feed/video/galeri di browser, klik ikon **ScrollFp Bridge**, pilih mode (`Auto` / `Feed` / `Video` / `Galeri`), lalu tekan **Kirim & Ganti Feed** atau **Tambah ke Feed**.

### Endpoint & Keamanan Bridge
- Bind eksklusif ke `127.0.0.1:47821` (bisa diubah via env `SCROLLFP_BRIDGE_PORT`).
- Opsional token autentikasi via env `SCROLLFP_BRIDGE_TOKEN` (cocokkan dengan kolom token di popup extension).
- Validasi header `Host` (anti DNS rebinding), validasi `Origin` khusus extension, header wajib `X-ScrollFp-Bridge: 1`, sanitasi skema URL & CRLF header.
- Proxy gambar lokal (`GET /api/image?t=<token>&url=<encoded>`) hanya melayani URL gambar yang dikirim extension + token acak per sesi aplikasi, sehingga thumbnail/galeri yang butuh `Referer`/`Cookie` tetap tampil di WebView2.
- Endpoint:
  - `GET /api/status` — cek status bridge & koneksi extension.
  - `POST /api/feed` — kirim item (`mode`: `"replace"` atau `"append"`).
  - `POST /api/clear` — kosongkan feed & reset sesi.
  - `GET /api/commands/next?wait=15` — long-poll perintah dua arah (`resolve_item`, `fetch_page`).
  - `POST /api/commands/result` — balasan hasil fetch/resolve dari browser.
- Env `FEED_BASE_URL` lama tetap didukung sebagai fallback opsional bila extension belum mengirim sesi web.

## 2. Integrasi `libmpv` di Windows

### A. Menempelkan Permukaan Render `mpv` ke Jendela Aplikasi
Pada Windows (Tauri 2.0 / WebView2), ada 2 pola utama:

1. **Child `HWND` via properti `wid` (disarankan untuk MVP & latensi terendah)**:
   - Ambil parent handle jendela lewat `window.hwnd()` (Win32 `HWND`).
   - Buat child window native Win32 (mis. `STATIC` / custom class dengan style `WS_CHILD | WS_VISIBLE`) tepat di bawah area viewport.
   - Kirim nilai integer `HWND` ke instance slot `current` melalui properti `wid`.
   - **Trik Z-Order WebView2**: Child `HWND` biasa cenderung menutupi elemen HTML di atasnya. Agar tombol overlay, judul, dan `thumbnail_url` tetap tampil di atas video:
     - **Opsi praktis (disarankan)**: Jadikan surface `mpv` sebagai **sibling/owned background window** tepat di belakang window WebView2 transparan (`transparent: true` di `tauri.conf.json`, CSS `background: transparent` saat frame pertama siap), **atau**
     - **Opsi lanjutan**: Gunakan `mpv_render_context` ke tekstur D3D11/OpenGL + `DirectComposition` agar menyatu penuh dengan animasi CSS transform/snap.
   - **Rotasi 3 slot (`prev`, `current`, `next`)**: Hanya slot `current` yang terikat ke `wid` aktif (`vo=gpu-next` / `gpu`). Slot `prev` dan `next` memuat & mem-buffer dalam keadaan `pause=yes` tanpa mengambil fokus render layar (atau `vid=auto` + `pause=yes`), lalu saat user scroll, role slot dirotasi tanpa membuat instance `mpv` baru.

2. **Transisi Visual Tanpa Kedip Hitam**:
   - Saat scroll berhenti pada item `N`, frontend langsung menampilkan `thumbnail_url` di layer paling belakang viewport (opacity `1`).
   - Backend memanggil `loadfile` (atau langsung `pause=no` jika sudah ter-preload di slot `next`).
   - Begitu `libmpv` melaporkan frame pertama siap (`video-out-params` valid / `playback-time > 0` / event `first_frame_ready`), backend mengirim event `player://event` (`FirstFrameReady`).
   - Frontend menyembunyikan backdrop thumbnail (fade cepat ~120ms) dan membiarkan permukaan video terlihat mulus.

### B. Penempatan Binary DLL `libmpv` di Windows
- Unduh build Windows x64 resmi (`libmpv-2.dll`, mis. dari rilis `shinchiro/mpv-winbuild-cmake`).
- Letakkan di:
  ```text
  src-tauri/binaries/libmpv-2.dll
  ```
- `src-tauri/tauri.conf.json` sudah menyiapkan entri `bundle.resources` agar DLL ikut ter-copy ke folder instalasi di samping executable aplikasi.
- Saat pengembangan lokal (`tauri dev`), pastikan `libmpv-2.dll` berada di folder `binaries/` (atau di `PATH` / direktori `target/debug/`).

### C. Opsi Ekspansi ke Android (APK)
- `src/types.ts`, `src/main.ts`, `src-tauri/src/models.rs`, `src-tauri/src/extractor.rs`, dan `src-tauri/src/prefetch.rs` **bebas dari dependensi Windows**.
- Untuk Android (`tauri android init`), cukup ganti implementasi di balik `mpv_slot.rs` (`#[cfg(target_os = "android")]`) menggunakan `mpv-android` / JNI `Surface`, atau `ExoPlayer`/`Media3` via plugin Tauri mobile, tanpa mengubah kontrak UI maupun ekstraktor.

## 3. Strategi Minimasi Delay & Manajemen Memori
1. **Player pool 3 slot**: Hanya 3 instance `mpv` (`prev`, `current`, `next`). Tidak ada spawn `mpv` baru per item.
2. **Prefetch antrean `N+1..N+4`**: Satu `reqwest::Client` persisten (`pool_idle_timeout`, HTTP keep-alive) di `prefetch.rs` menyelesaikan metadata & `video_url` lazy di background tanpa mengulang handshake TLS.
3. **Preload slot `next` dalam kondisi pause**: `loadfile <url> replace pause=yes` (plus header `Referer`, `User-Agent`, `Cookie`).
4. **Cache mpv terkontrol**: `cache=yes`, `cache-secs=4` (slot preload) / `cache-secs=12` (slot aktif), `demuxer-max-bytes=24MiB`, `demuxer-max-back-bytes=8MiB`. Item di luar jendela `[N-1..N+1]` dibuang buffernya (`stop`).
5. **Akselerasi GPU Windows**: `hwdec=d3d11va,nvdec,vulkan-copy,auto-safe` dengan `vo=gpu-next` (fallback `gpu`).
6. **Rasio layar fleksibel**: Default `fit` (`keepaspect=yes`, `panscan=0.0`), tombol toggle ke `fill/cover` (`panscan=1.0`).

## 4. Catatan Kepatuhan Lisensi (`libmpv` & FFmpeg)
- `mpv` / `libmpv` secara default berlisensi **GPLv2+**, tetapi beberapa build tersedia dengan opsi **LGPLv2.1+/LGPLv3** apabila komponen GPL (seperti filter/codec tertentu dan x264/x265 di FFmpeg) dinonaktifkan saat kompilasi.
- **Jika aplikasi didistribusikan sebagai closed-source / non-GPL**:
  - Gunakan build `libmpv` + `FFmpeg` yang **murni LGPL** (tanpa flag `--enable-gpl` / `--enable-nonfree`).
  - Lakukan **dynamic linking** (`libmpv-2.dll` terpisah, bukan static link) agar pengguna dapat mengganti library tersebut.
  - Sertakan teks lisensi LGPL, pemberitahuan hak cipta, serta tautan/kode sumber versi `libmpv` dan `FFmpeg` yang dibundel.
- **Jika menggunakan build GPL (mis. mayoritas binary `shinchiro` standar)**:
  - Distribusi aplikasi wajib mematuhi ketentuan **GPL** (menyediakan source code aplikasi sesuai ketentuan lisensi).

## 5. Menjalankan Prototipe

### Prasyarat
- Node.js 18+ (terdeteksi saat ini: Node.js v24 / npm v11)
- Rust toolchain (`rustup` + `cargo` MSVC target di Windows) untuk build Tauri 2.0 native
- Visual Studio Build Tools (C++ Desktop Development) untuk kompilasi Tauri Windows

### Mode Preview UI (tanpa Rust / langsung di browser)
```powershell
npm install
npm run dev
```

### Mode Desktop Tauri 2.0 (setelah Rust & `libmpv-2.dll` siap)
```powershell
npm run tauri dev
```

Untuk mengaktifkan backend `libmpv` nyata (bukan stub simulasi):
1. Letakkan `libmpv-2.dll` di `src-tauri/binaries/libmpv-2.dll`.
2. Aktifkan feature Cargo `mpv-native` di `src-tauri/Cargo.toml`:
   ```powershell
   cargo check --manifest-path src-tauri/Cargo.toml --features mpv-native
   ```
