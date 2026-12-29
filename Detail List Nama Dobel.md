# Detail List Nama Dobel & Potensi False Positive Watchlist

> Dokumen ini dibuat dari analisis nyata terhadap **594 post** di `notifier/backfill-all.json` (`IdolFake Feed`, `IdolFap Feed`, dan `Scroll Fap Radar`).
> Statistik unik terdeteksi: **GROUPS=36 MEMBERS=133 CREATORS=60 OTHER=14** · **REAL_SUBSTRING_COLLISIONS=134**.

## 1. Apakah Perbaikan Berlaku Untuk Semua Nama (Bukan Hanya `momo`)?

**Ya, 100% berlaku untuk SEMUA kata kunci watchlist Latin/angka.**

Sebelumnya, `matchWatchlist()` di `notifier/check-posts.mjs` memakai `.includes(term)` (substring biasa), sehingga `"momoland".includes("momo")` bernilai `true` dan memunculkan banner palsu **`FAVORIT · MOMO`** pada postingan **`MOMOLAND · Nancy`**.

Sekarang, `matchWatchlist()` memakai **word-boundary regex**:

```js
const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(term)}(?:$|[^a-z0-9])`, "i");
```

Artinya:
- **`momo`** tetap cocok dengan `Momo`, `TWICE · Momo`, `Hirai Momo`, **tetapi tidak lagi** cocok dengan `MOMOLAND`.
- **`arin`** tetap cocok dengan `Arin`, `OH MY GIRL · Arin`, **tetapi tidak lagi** cocok dengan `Karina`.
- **`ive`** tetap cocok dengan `IVE`, **tetapi tidak lagi** cocok dengan `live`, `exclusive`, atau `private`.
- **`asa`** tetap cocok dengan `Asa`, `BABYMONSTER · Asa`, **tetapi tidak lagi** cocok dengan `yamasakai`.
- Semua perbaikan ini juga sudah diterapkan pada `notifier/backfill-edit.mjs` agar banner palsu lama ikut **dihapus bersih** saat refresh channel.

---

## 2. Ringkasan Kata Kunci Paling Rawan Tabrakan (Urut Terbanyak)

| Kata Kunci | Jumlah Tabrakan | Contoh Target yang Dulu Salah Cocok |
| :--- | :---: | :--- |
| `na` | 17 | `Kurenai01 (Kreator)`, `nancx (Kreator)`, `Noname (Kreator)`, `yunasboytoy (Kreator)`, `Anna (Member/Artis)`, `Mina (Member/Artis)`, *(+11 lainnya)* |
| `yu` | 17 | `YU0101 (Kreator)`, `yukastudios (Kreator)`, `yunasboytoy (Kreator)`, `Ryujin (Member/Artis)`, `Shin Ryu-jin (Member/Artis)`, `Yuna (Member/Artis)`, *(+11 lainnya)* |
| `ji` | 14 | `jimmysoldat (Kreator)`, `Ryujin (Member/Artis)`, `Shin Ryu-jin (Member/Artis)`, `Jihyo (Member/Artis)`, `Jiwoo (Member/Artis)`, `Jiyeon (Member/Artis)`, *(+8 lainnya)* |
| `hae` | 12 | `chaeryonda (Kreator)`, `HaeI (Kreator)`, `Haewon (Member/Artis)`, `Chaewon (Member/Artis)`, `Kim Chae-won (Member/Artis)`, `Chaeyoung (Member/Artis)`, *(+6 lainnya)* |
| `ai` | 7 | `Kurenai01 (Kreator)`, `NUGUKAIPP (Kreator)`, `idolai (Kreator)`, `PYRAIX (Kreator)`, `yamasakai (Kreator)`, `Sakai Moka (Member/Artis)`, *(+1 lainnya)* |
| `su` | 6 | `LIGHTSUM (Grup)`, `SUNBOY (Kreator)`, `SUNBOYZ (Kreator)`, `Ji Suh-yeon (Member/Artis)`, `Sullyoon (Member/Artis)`, `Suzy (Member/Artis)` |
| `min` | 5 | `Minseo (Member/Artis)`, `Mina (Member/Artis)`, `Minju (Member/Artis)`, `Minami (Member/Artis)`, `Minji (Member/Artis)` |
| `seo` | 5 | `Minseo (Member/Artis)`, `Seol Yoon-a (Member/Artis)`, `Seolhyun (Member/Artis)`, `Leeseo (Member/Artis)`, `Seoyeon (Member/Artis)` |
| `yoo` | 5 | `Sullyoon (Member/Artis)`, `Seol Yoon-a (Member/Artis)`, `Yoohyeon (Member/Artis)`, `Yooyeon (Member/Artis)`, `Kim Yooyeon (Member/Artis)` |
| `rin` | 4 | `Ringning (Kreator)`, `Karina (Member/Artis)`, `Arin (Member/Artis)`, `Haerin (Member/Artis)` |
| `cho` | 3 | `Chowon (Member/Artis)`, `Chorong (Member/Artis)`, `Choi Ji-su (Member/Artis)` |
| `han` | 3 | `Hanni (Member/Artis)`, `Hanni Pham (Member/Artis)`, `handjob (Tag Umum)` |
| `jin` | 3 | `Ryujin (Member/Artis)`, `Yunjin (Member/Artis)`, `Yujin (Member/Artis)` |
| `kai` | 3 | `NUGUKAIPP (Kreator)`, `yamasakai (Kreator)`, `Sakai Moka (Member/Artis)` |
| `ren` | 3 | `Kurenai01 (Kreator)`, `kikirene (Kreator)`, `Irene (Member/Artis)` |
| `art` | 2 | `Hearts2Hearts (Grup)`, `NocturneArt plus (Kreator)` |
| `eun` | 2 | `Yeeun (Member/Artis)`, `Pam Eungok Heon (Member/Artis)` |
| `sol` | 2 | `jimmysoldat (Kreator)`, `solo (Tag Umum)` |
| `sun` | 2 | `SUNBOY (Kreator)`, `SUNBOYZ (Kreator)` |
| `arin` | 1 | `Karina (Member/Artis)` |
| `asa` | 1 | `yamasakai (Kreator)` |
| `haewon` | 1 | `Chaewon (Member/Artis)` |
| `irene` | 1 | `kikirene (Kreator)` |
| `isa` | 1 | `Lisa (Member/Artis)` |
| `iu` | 1 | `Darius (Kreator)` |
| `lee` | 1 | `Leeseo (Member/Artis)` |
| `may` | 1 | `Mayu (Member/Artis)` |
| `mina` | 1 | `Minami (Member/Artis)` |
| `momo` | 1 | `MOMOLAND (Grup)` |
| `nia` | 1 | `MrNHarmonia (Kreator)` |
| `onda` | 1 | `chaeryonda (Kreator)` |
| `one` | 1 | `IZONE (Grup)` |
| `ora` | 1 | `Sora (Member/Artis)` |
| `pro` | 1 | `gapblepro (Kreator)` |
| `rina` | 1 | `Karina (Member/Artis)` |
| `ruka` | 1 | `RukaForever (Kreator)` |
| `yujin` | 1 | `Ryujin (Member/Artis)` |
| `yuna` | 1 | `yunasboytoy (Kreator)` |

---

## 3. Detail Tabrakan Nyata di Data `backfill-all.json` — Per Kategori

### A. Member / Artis (93 kasus)

| Kata Watchlist | Akan Salah Cocok Dengan (Dulu) | Kategori | Status Sekarang |
| :--- | :--- | :--- | :--- |
| `ai` | `Sakai Moka` | Member/Artis | ✅ Sudah Aman |
| `ai` | `Kawai Ruka` | Member/Artis | ✅ Sudah Aman |
| `arin` | `Karina` | Member/Artis | ✅ Sudah Aman |
| `cho` | `Chowon` | Member/Artis | ✅ Sudah Aman |
| `cho` | `Chorong` | Member/Artis | ✅ Sudah Aman |
| `cho` | `Choi Ji-su` | Member/Artis | ✅ Sudah Aman |
| `eun` | `Yeeun` | Member/Artis | ✅ Sudah Aman |
| `eun` | `Pam Eungok Heon` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Haewon` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Chaewon` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Kim Chae-won` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Chaeyoung` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Lee Chae-young` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Chaeryeong` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Lee Chae-ryeong` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Chaehyun` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Kim Chae-hyun` | Member/Artis | ✅ Sudah Aman |
| `hae` | `Haerin` | Member/Artis | ✅ Sudah Aman |
| `haewon` | `Chaewon` | Member/Artis | ✅ Sudah Aman |
| `han` | `Hanni` | Member/Artis | ✅ Sudah Aman |
| `han` | `Hanni Pham` | Member/Artis | ✅ Sudah Aman |
| `isa` | `Lisa` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Ryujin` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Shin Ryu-jin` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Jihyo` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Jiwoo` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Jiyeon` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Lily Jin Morrow` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Yunjin` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Huh Yun-jin` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Yujin` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Jiwon` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Jiheon` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Yeji` | Member/Artis | ✅ Sudah Aman |
| `ji` | `Minji` | Member/Artis | ✅ Sudah Aman |
| `jin` | `Ryujin` | Member/Artis | ✅ Sudah Aman |
| `jin` | `Yunjin` | Member/Artis | ✅ Sudah Aman |
| `jin` | `Yujin` | Member/Artis | ✅ Sudah Aman |
| `kai` | `Sakai Moka` | Member/Artis | ✅ Sudah Aman |
| `lee` | `Leeseo` | Member/Artis | ✅ Sudah Aman |
| `may` | `Mayu` | Member/Artis | ✅ Sudah Aman |
| `min` | `Minseo` | Member/Artis | ✅ Sudah Aman |
| `min` | `Mina` | Member/Artis | ✅ Sudah Aman |
| `min` | `Minju` | Member/Artis | ✅ Sudah Aman |
| `min` | `Minami` | Member/Artis | ✅ Sudah Aman |
| `min` | `Minji` | Member/Artis | ✅ Sudah Aman |
| `mina` | `Minami` | Member/Artis | ✅ Sudah Aman |
| `na` | `Anna` | Member/Artis | ✅ Sudah Aman |
| `na` | `Mina` | Member/Artis | ✅ Sudah Aman |
| `na` | `Sana` | Member/Artis | ✅ Sudah Aman |
| `na` | `Nancy` | Member/Artis | ✅ Sudah Aman |
| `na` | `Uchinaga Eri` | Member/Artis | ✅ Sudah Aman |
| `na` | `Yuna` | Member/Artis | ✅ Sudah Aman |
| `na` | `Yena` | Member/Artis | ✅ Sudah Aman |
| `na` | `Karina` | Member/Artis | ✅ Sudah Aman |
| `na` | `Nakamura Kazuha` | Member/Artis | ✅ Sudah Aman |
| `na` | `Minami` | Member/Artis | ✅ Sudah Aman |
| `na` | `Naoi Rei` | Member/Artis | ✅ Sudah Aman |
| `na` | `Nana` | Member/Artis | ✅ Sudah Aman |
| `ora` | `Sora` | Member/Artis | ✅ Sudah Aman |
| `ren` | `Irene` | Member/Artis | ✅ Sudah Aman |
| `rin` | `Karina` | Member/Artis | ✅ Sudah Aman |
| `rin` | `Arin` | Member/Artis | ✅ Sudah Aman |
| `rin` | `Haerin` | Member/Artis | ✅ Sudah Aman |
| `rina` | `Karina` | Member/Artis | ✅ Sudah Aman |
| `seo` | `Minseo` | Member/Artis | ✅ Sudah Aman |
| `seo` | `Seol Yoon-a` | Member/Artis | ✅ Sudah Aman |
| `seo` | `Seolhyun` | Member/Artis | ✅ Sudah Aman |
| `seo` | `Leeseo` | Member/Artis | ✅ Sudah Aman |
| `seo` | `Seoyeon` | Member/Artis | ✅ Sudah Aman |
| `su` | `Ji Suh-yeon` | Member/Artis | ✅ Sudah Aman |
| `su` | `Sullyoon` | Member/Artis | ✅ Sudah Aman |
| `su` | `Suzy` | Member/Artis | ✅ Sudah Aman |
| `yoo` | `Sullyoon` | Member/Artis | ✅ Sudah Aman |
| `yoo` | `Seol Yoon-a` | Member/Artis | ✅ Sudah Aman |
| `yoo` | `Yoohyeon` | Member/Artis | ✅ Sudah Aman |
| `yoo` | `Yooyeon` | Member/Artis | ✅ Sudah Aman |
| `yoo` | `Kim Yooyeon` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Ryujin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Shin Ryu-jin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Yuna` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Bae Joo-hyun` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Mayu` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Yunjin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Huh Yun-jin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `YuBin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Yujin` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Chaehyun` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Kim Chae-hyun` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Seolhyun` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Yuha` | Member/Artis | ✅ Sudah Aman |
| `yu` | `Tzuyu` | Member/Artis | ✅ Sudah Aman |
| `yujin` | `Ryujin` | Member/Artis | ✅ Sudah Aman |

### B. Grup (4 kasus)

| Kata Watchlist | Akan Salah Cocok Dengan (Dulu) | Kategori | Status Sekarang |
| :--- | :--- | :--- | :--- |
| `art` | `Hearts2Hearts` | Grup | ✅ Sudah Aman |
| `momo` | `MOMOLAND` | Grup | ✅ Sudah Aman |
| `one` | `IZONE` | Grup | ✅ Sudah Aman |
| `su` | `LIGHTSUM` | Grup | ✅ Sudah Aman |

### C. Kreator / Uploader (34 kasus)

| Kata Watchlist | Akan Salah Cocok Dengan (Dulu) | Kategori | Status Sekarang |
| :--- | :--- | :--- | :--- |
| `ai` | `Kurenai01` | Kreator | ✅ Sudah Aman |
| `ai` | `NUGUKAIPP` | Kreator | ✅ Sudah Aman |
| `ai` | `idolai` | Kreator | ✅ Sudah Aman |
| `ai` | `PYRAIX` | Kreator | ✅ Sudah Aman |
| `ai` | `yamasakai` | Kreator | ✅ Sudah Aman |
| `art` | `NocturneArt plus` | Kreator | ✅ Sudah Aman |
| `asa` | `yamasakai` | Kreator | ✅ Sudah Aman |
| `hae` | `chaeryonda` | Kreator | ✅ Sudah Aman |
| `hae` | `HaeI` | Kreator | ✅ Sudah Aman |
| `irene` | `kikirene` | Kreator | ✅ Sudah Aman |
| `iu` | `Darius` | Kreator | ✅ Sudah Aman |
| `ji` | `jimmysoldat` | Kreator | ✅ Sudah Aman |
| `kai` | `NUGUKAIPP` | Kreator | ✅ Sudah Aman |
| `kai` | `yamasakai` | Kreator | ✅ Sudah Aman |
| `na` | `Kurenai01` | Kreator | ✅ Sudah Aman |
| `na` | `nancx` | Kreator | ✅ Sudah Aman |
| `na` | `Noname` | Kreator | ✅ Sudah Aman |
| `na` | `yunasboytoy` | Kreator | ✅ Sudah Aman |
| `nia` | `MrNHarmonia` | Kreator | ✅ Sudah Aman |
| `onda` | `chaeryonda` | Kreator | ✅ Sudah Aman |
| `pro` | `gapblepro` | Kreator | ✅ Sudah Aman |
| `ren` | `Kurenai01` | Kreator | ✅ Sudah Aman |
| `ren` | `kikirene` | Kreator | ✅ Sudah Aman |
| `rin` | `Ringning` | Kreator | ✅ Sudah Aman |
| `ruka` | `RukaForever` | Kreator | ✅ Sudah Aman |
| `sol` | `jimmysoldat` | Kreator | ✅ Sudah Aman |
| `su` | `SUNBOY` | Kreator | ✅ Sudah Aman |
| `su` | `SUNBOYZ` | Kreator | ✅ Sudah Aman |
| `sun` | `SUNBOY` | Kreator | ✅ Sudah Aman |
| `sun` | `SUNBOYZ` | Kreator | ✅ Sudah Aman |
| `yu` | `YU0101` | Kreator | ✅ Sudah Aman |
| `yu` | `yukastudios` | Kreator | ✅ Sudah Aman |
| `yu` | `yunasboytoy` | Kreator | ✅ Sudah Aman |
| `yuna` | `yunasboytoy` | Kreator | ✅ Sudah Aman |

### D. Tag Umum / NSFW (3 kasus)

| Kata Watchlist | Akan Salah Cocok Dengan (Dulu) | Kategori | Status Sekarang |
| :--- | :--- | :--- | :--- |
| `han` | `handjob` | Tag Umum | ✅ Sudah Aman |
| `na` | `anal` | Tag Umum | ✅ Sudah Aman |
| `sol` | `solo` | Tag Umum | ✅ Sudah Aman |

---

## 4. Potensi Kasus Umum K-Pop & Tag Lainnya (Di Luar 594 Post Saat Ini)

| Kata Watchlist | Bisa Salah Cocok Dengan (Dulu) | Jenis | Status Sekarang |
| :--- | :--- | :--- | :--- |
| `momo` | `MOMOLAND`, `Momona`, `Momoka` | Grup / Member | ✅ Aman |
| `arin` | `Karina`, `Haerin`, `Marina`, `Darin` | Member | ✅ Aman |
| `liz` | `Elizabeth`, `Lizard`, `Feliz` | Tag / Kreator | ✅ Aman |
| `iu` | `medium`, `genius`, `premium`, `stadium`, `visual` | Tag / Kreator | ✅ Aman |
| `joy` | `enjoy`, `enjoys`, `joyful` | Tag / Judul | ✅ Aman |
| `asa` | `Masami`, `yamasakai`, `kasane`, `Nasaka` | Member / Kreator | ✅ Aman |
| `rei` | `freire`, `reina`, `foreign`, `korei` | Member / Tag | ✅ Aman |
| `ria` | `Maria`, `Victoria`, `Gloria`, `material` | Member / Tag | ✅ Aman |
| `nia` | `Tania`, `Sonia`, `insomnia` | Member / Tag | ✅ Aman |
| `ive` | `live`, `exclusive`, `private`, `active`, `archive` | Tag Umum | ✅ Aman |
| `aoa` | `kakaoa`, `maoa` | Kreator / Tag | ✅ Aman |
| `ena` | `Yena`, `Sena`, `Lena`, `arena` | Member / Tag | ✅ Aman |
| `ina` | `Karina`, `Mina`, `Lina`, `Tina`, `Gina`, `bikini` | Member / Tag | ✅ Aman |
| `ana` | `Sana`, `Hana`, `Yana`, `anal`, `banana` | Member / Tag Umum | ✅ Aman |
| `kai` | `Sakai`, `Kawai`, `yamasakai` | Member / Kreator | ✅ Aman |
| `jin` | `Yujin`, `Yunjin`, `Ryujin`, `Heejin`, `Minji` | Member | ✅ Aman |
| `min` | `Minji`, `Minju`, `Mina`, `Yu Ji-min`, `admin` | Member / Tag | ✅ Aman |
| `kim` | `Kim Chae-won`, `Kim Min-ju`, `Kim Ji-won` | Nama Marga | ✅ Aman *(tetap cocok ke `Kim Chae-won` karena dipisah spasi — hindari watch marga 1 kata)* |
| `han` | `Hanni`, `Han Cho-won`, `Hana` | Nama Marga / Member | ✅ Aman |
| `red` | `redhead`, `bedroom`, `centered`, `featured` | Tag / Judul | ✅ Aman |

---

## 5. Catatan Penting: Nama Panggung Kembar (*Exact Homonym*)

Word-boundary regex **sudah menyelesaikan 100% tabrakan substring** (seperti `momo` di dalam `MOMOLAND` dan `arin` di dalam `Karina`).

Satu kasus yang **secara sifat berbeda** adalah jika **2 idol dari grup berbeda benar-benar memakai nama panggung yang persis sama** (kata utuh), misalnya:
- `Mina` (TWICE vs AOA vs Gugudan vs IOI)
- `Yuna` (ITZY vs AOA vs Brave Girls/BB Girls)
- `Jisoo` (BLACKPINK vs Lovelyz)
- `Yujin` (IVE vs CLC/Kep1er)
- `Chaeyoung` (TWICE vs fromis_9)
- `Jiwon` (fromis_9 vs Cherry Bullet)
- `Jiwoo` (Hearts2Hearts vs NMIXX vs KARD)

Untuk kasus nama kembar seperti itu, `matchWatchlist` tidak bisa membedakan tanpa konteks grup — jika suatu saat perlu, solusinya adalah menambahkan dukungan pasangan wajib **`grup+member`** (mis. `twice+mina`, `itzy+yuna`).

---

## 6. Cara Verifikasi

```powershell
node --check notifier/check-posts.mjs
node --check notifier/backfill-edit.mjs
node notifier/test-smoke.mjs
```

Smoke test #6 secara khusus memastikan:
- `matchWatchlist(MOMOLAND · Nancy, ["momo", "liz"])` → `[]` *(kosong / tidak salah cocok)*
- `matchWatchlist(TWICE · Momo, ["momo"])` → `["momo"]` *(tetap cocok)*
