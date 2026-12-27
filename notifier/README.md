# Scroll Fap Radar & Alert (24/7 → Telegram)

Notifier otomatis tanpa server tambahan yang berjalan **24/7 lewat GitHub Actions** setiap **10 menit**, memisahkan peran menjadi **3 bot**:

| Bot | Fungsi | Secret GitHub |
| :--- | :--- | :--- |
| **Scroll Fap** *(existing)* | Konten yang kamu like & kirim dari ekstensi | `TG_BOT_TOKEN`, `TG_CHAT_ID` *(opsional di Actions — dipakai untuk cek kesehatan token)* |
| **Scroll Fap Radar** | Semua postingan baru (**🔓 Publik/Unlock**, **🔒 Terkunci/Eksklusif**, **👁️‍🗨️ Unpublik/Privat**) dari `idolfap.com` & `idolfake.org` + perintah filter | `TG_RADAR_BOT_TOKEN`, `TG_RADAR_CHAT_ID` *(fallback ke `TG_BOT_TOKEN` jika kosong)* |
| **Scroll Fap Alert** | Notif teknis: error server, Cloudflare challenge, struktur HTML berubah, gagal kirim, dan **token bot Radar / Scroll Fap invalid atau revoked** | `TG_ALERT_BOT_TOKEN`, `TG_ALERT_CHAT_ID` *(fallback ke bot Radar jika kosong)* |

## Cara Aktifkan (Cukup 3 Menit)

1. Buat 2 bot baru di `@BotFather`:
   - **Scroll Fap Radar** (contoh: `@scrollfap_radar_bot`)
   - **Scroll Fap Alert** (contoh: `@scrollfap_alert_bot`)
   - Jangan lupa klik `/start` pada kedua bot (atau jadikan admin channel/grup tujuan masing-masing) lalu catat Chat ID-nya.
2. Push folder `notifier/` dan `.github/workflows/post-notifier.yml` ke repo GitHub kamu (`main`).
3. Buka repo di GitHub → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**, lalu tambahkan:
   - `TG_RADAR_BOT_TOKEN` & `TG_RADAR_CHAT_ID`
   - `TG_ALERT_BOT_TOKEN` & `TG_ALERT_CHAT_ID`
   - *(Opsional, disarankan)* `TG_BOT_TOKEN` & `TG_CHAT_ID` agar bot Alert juga memantau kesehatan token **Scroll Fap**
   - *(Opsional)* `IDOLFAP_COOKIE` / `IDOLFAKE_COOKIE` jika ada postingan unpublik/privat yang hanya muncul saat login
4. Buka tab **Actions** → pilih **Scroll Fap Radar & Alert (idolfap & idolfake)** → klik **Run workflow** (centang `send_latest` untuk langsung dapat 1 pesan tes).

State disimpan di branch terpisah `notifier-state` (tidak mengotori history `main` dan tidak pernah kadaluarsa).

## Atur Filter Tag / Idol Langsung di **Scroll Fap Radar**

Kirim perintah ini ke chat **Scroll Fap Radar** (diproses otomatis pada jadwal cek berikutnya):

| Perintah | Fungsi |
| :--- | :--- |
| `/watch chaewon, minju` | Tambah tag/idol ke watchlist |
| `/unwatch chaewon` | Hapus tag/idol dari watchlist |
| `/tags` | Lihat mode & daftar watchlist aktif |
| `/mode filter` | Hanya kirim notif jika tag/judul cocok watchlist |
| `/mode all` | Kirim notif **semua** postingan (unlock, lock, unpublik) |
| `/status` | Cek status kedua website, Alert bot, & waktu cek terakhir |
| `/help` | Tampilkan daftar perintah |

> **Catatan penting:**
> - **Cron GitHub Actions** dijadwalkan `*/10 * * * *` (tiap 10 menit), tapi saat server GitHub ramai kadang bisa bergeser beberapa menit.
> - Kalau **token bot Radar atau Scroll Fap** mati (`401`/`404`), **Scroll Fap Alert** otomatis mengirim peringatan (dibatasi tiap 6 jam agar tidak spam).
> - Kalau suatu saat `idolfap.com` / `idolfake.org` mengaktifkan **Cloudflare Challenge** terhadap IP datacenter GitHub, Alert bot akan memberi tahu secara otomatis.
> - Jika postingan **unpublik** benar-benar disembunyikan total dari pengunjung anonim, script tanpa cookie hanya bisa mendeteksi postingan yang masih tampil sebagai kartu terkunci/privat.
