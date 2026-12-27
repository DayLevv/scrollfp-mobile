# Setup Balasan Instan (< 1 Detik) — Cloudflare Worker Webhook

Cukup **3 menit**, gratis 100%, tanpa kartu kredit, tanpa KV/database. **DM ke `@ScrollFapRadarBot`** langsung membalas detik itu juga, dan perubahan `/watch`, `/unwatch`, `/mode` otomatis tersinkron ke GitHub Actions lewat Repository Variable **`RADAR_PREFS`**.

## 1. Buat GitHub Fine-Grained Token (Khusus Repo Ini)
1. Buka **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Repository access: pilih **Only select repositories** → `DayLevv/scrollfp-mobile`.
3. Permissions:
   - **Variables**: `Read and write` *(untuk simpan `RADAR_PREFS`)*
   - **Contents**: `Read-only` *(untuk baca status dari branch `notifier-state`)*
4. Klik **Generate token** dan simpan.

## 2. Deploy Worker di Cloudflare (Copy-Paste 1 File)
1. Daftar/login gratis di [dash.cloudflare.com](https://dash.cloudflare.com/).
2. Masuk **Workers & Pages → Create → Create Worker** → beri nama misal `scrollfap-radar-webhook` → **Deploy**.
3. Klik **Edit code**, hapus isi default, lalu copy-paste seluruh isi [radar-webhook-worker.js](radar-webhook-worker.js) → **Deploy**.
4. Masuk **Settings → Variables and Secrets**, tambahkan:
   - `TG_RADAR_BOT_TOKEN` = token bot `@ScrollFapRadarBot` *(Secret)*
   - `TG_RADAR_CHAT_ID` = Chat ID channel **Scroll Fap Radar** (`-100...`)
   - `GH_REPO` = `DayLevv/scrollfp-mobile`
   - `GH_TOKEN` = Fine-grained token dari Langkah 1 *(Secret)*
   - `WEBHOOK_SECRET` = teks acak bebas, misal `sf-radar-9823` *(Secret, opsional)*

Catat URL Worker kamu, contoh: `https://scrollfap-radar-webhook.<akun>.workers.dev`

## 3. Matikan Polling di GitHub Actions (Supaya Tidak Bentrok `409`)
Buka repo GitHub → **Settings → Secrets and variables → Actions → Variables** → **New repository variable**:
- Name: `TG_COMMANDS`
- Value: `false`

## 4. Aktifkan Webhook Telegram (Sekali Saja)
Jalankan 1 baris ini di PowerShell (ganti token, URL Worker, dan secret):
```powershell
Invoke-RestMethod -Uri "https://api.telegram.org/botTOKEN_RADAR_MU/setWebhook" -Method Post -ContentType "application/json" -Body '{"url":"https://URL_WORKER_MU","secret_token":"sf-radar-9823","allowed_updates":["message","channel_post"]}'
```

Selesai! Coba kirim `/help` atau `/status` di **DM `@ScrollFapRadarBot`** — balasan langsung masuk **< 1 detik**!
