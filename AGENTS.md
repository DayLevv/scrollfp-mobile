# ScrollFp — Architecture Map & Agent Rules

Lightweight guide for AI agents working in `c:\Test Sistem\ScrollFp` so new chats immediately know where everything lives without re-scanning the repo.

## 1. Repository Map

- **`src/`** — Tauri desktop frontend (Vite + TypeScript): `main.ts`, `styles.css`, `types.ts`, `mock-feed.ts`, `tauri-bridge.ts`.
- **`src-tauri/`** — Rust backend (`libmpv` 3-slot pool, local HTTP bridge `127.0.0.1:47821`, image proxy, Win32 HWND).
- **`extension/`** — Chrome/Edge/Brave MV3 extension + generated mobile userscript (`scrollfp-mobile.user.js`, `scrollfp-mobile.meta.js`) + Telegram avatars (`extension/icons/`).
- **`scripts/`** — Userscript build/serve scripts (`build-userscript.mjs` is the source for `extension/scrollfp-mobile.user.js`).
- **`notifier/`** — 24/7 Telegram bot & scraper suite (zero-dependency Node 22 ESM):
  - `check-posts.mjs` — Scrapes `idolfap.com` & `idolfake.org`, extracts `data-date-short` (UTC→WIB), sends media/albums/inline buttons (`wopen`, `sv`, `sva:`, `rf:`), `FAVORIT` routing (`TG_FAVORIT_CHAT_ID`), `UNLOCK` detection (`trackedLocked`), 2-stage stats edit (+20m / +6h), `--digest`, live progress bar edits.
  - `radar-webhook-worker.js` — Cloudflare Worker webhook (`@ScrollFapRadarBot`): instant commands (`/watch`, `/unwatch`, `/tags`, `/mode`, `/unpublic`, `/check`, `/digest`, `/archive`, `/jobs`, `/status`, `/help`), grouped 2-column multi-select Watch Picker (`Grup` / `Member` paired as `Stage · Real` / `Kreator`, auto-deletes copied DM media & 10s nota cleanup), `copyMessages` album save, `/api/prefs` sync endpoint, cron guard (skips while Backfill Archive runs), heartbeat alert.
  - `backfill-archive.mjs` — Paginated archive backfill into `Scroll Fap Old Media` (`TG_OLDMEDIA_CHAT_ID`), persists `state.archive`, live DM progress bar.
  - `backfill-edit.mjs` — Bulk in-place editor for exported Telegram Desktop JSON (`backfill-all.json`); uses native inline buttons for single posts and inline caption deep-links (`sva_`, `wl_`, `rf_`) for old albums (never stacks reply bars).
  - `notify-update.mjs` — Sends 3-bubble updates (`doing` / `done` / `next`) to `TG_UPDATES_CHAT_ID` (`Scroll Fap Update System`).
  - `test-smoke.mjs` — Zero-dependency smoke test suite (`data-date-short`, `FAVORIT`, actor filter, `wopen` & `sva:` markup, Worker checks).
  - `config.json` & `WEBHOOK_SETUP.md` — Scraper config and Cloudflare webhook setup guide.
- **`.github/workflows/`**:
  - `post-notifier.yml` — Scheduled/manual scraper (`concurrency: group: post-notifier`).
  - `backfill-archive.yml` — Paginated archive backfill (shares `post-notifier` concurrency group).
  - `backfill-edit.yml` — Bulk caption/media editor (`fetch_stats`, `replace_gifs`).
  - `deploy-worker.yml` — Runs on ALL pushes to `main`: syntax + smoke tests, auto-deploys Worker via `wrangler-action` when Worker/Wrangler changed, sends 3 status bubbles to `Scroll Fap Update System`.
- **`wrangler.toml`** — Cloudflare Worker config (**must keep `keep_vars = true`**).
- **`graphify-out/`** — Persistent knowledge graph (`GRAPH_REPORT.md`, `graph.json`, `graph.html`).

## 2. Commands (Run Before Pushing)

```powershell
# Syntax & smoke tests (notifier + worker)
node --check notifier/check-posts.mjs
node --check notifier/backfill-archive.mjs
node --check notifier/backfill-edit.mjs
node --check notifier/radar-webhook-worker.js
node --check notifier/notify-update.mjs
node notifier/test-smoke.mjs

# Rebuild userscript whenever scripts/build-userscript.mjs changes
npm run build:userscript
```

## 3. Hard Rules & Gotchas

- **Never remove `keep_vars = true`** from `wrangler.toml` (otherwise `wrangler deploy` wipes Cloudflare Dashboard variables/secrets).
- **Never commit secrets or Telegram tokens**; never paste real tokens into chat or logs.
- **Always edit `scripts/build-userscript.mjs`** (not the generated `extension/scrollfp-mobile.user.js` directly), then run `npm run build:userscript`.
- **Upload timestamps** on `idolfap.com` / `idolfake.org` use `<div class="post-date-inside" data-date-short="YYYY-MM-DD HH:MM:SS">` (UTC) — always parse as UTC and render as WIB.
- **Telegram album limits**: `sendMediaGroup` cannot carry `reply_markup` inline keyboards. Use `sendAlbumActionBar` companion reply for **new** albums (`check-posts.mjs`) and inline caption deep-links for **old** albums (`backfill-edit.mjs`).
- **Watchlist schema** in GitHub Variable `RADAR_PREFS`: keep `watchGroups`, `watchMembers`, `watchCreators`, AND flat `watchlist` (splitting `·` aliases) in sync across all mutation paths.
- **Token hygiene**: Use `agy-fast` (`quick_outline`, `batch_search`, `apply_edits`, `run_checks`) and check `graphify-out/GRAPH_REPORT.md` before broad scans.
- **Pixel Agents**: Fixed 5 roles per workspace (`Main`, `Reader`, `Searcher`, `Coder`, `Runner`) via `C:\Users\ENvuu\.pixel-agents\antigravity-hook.mjs`.

