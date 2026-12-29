#!/usr/bin/env node
/**
 * ScrollFp Notifier — Zero-dependency local smoke tests.
 * Run: node notifier/test-smoke.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPostMessage,
  buildPostReplyMarkup,
  extractPublishedAtFromHtml,
  matchWatchlist,
  pickActorTermsForWatch,
  recordChannelStat,
} from "./check-posts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 1. Upload date parsing (exact idolfap/idolfake data-date-short UTC -> ISO)
const d1 = extractPublishedAtFromHtml('<div class="post-date-inside" data-date-short="2026-12-28 18:28:37">December 29</div>');
assert.equal(d1, "2026-12-28T18:28:37.000Z", "data-date-short should parse as UTC ISO");

const d2 = extractPublishedAtFromHtml('<div class="post-date-inside" data-date-short="2026-12-28 16:43:11">December 28</div>');
assert.equal(d2, "2026-12-28T16:43:11.000Z", "second data-date-short sample should parse cleanly");

// 2. Post message includes both Upload & Kirim timestamps + FAVORIT banner
const samplePost = {
  id: "171802",
  host: "idolfap.com",
  title: "Giselle - sample",
  media_kind: "video",
  media_count: 1,
  status: "public",
  detail_url: "https://idolfap.com/post/171802/",
  rating: "4.67",
  likes: "6",
  published_at: "2026-12-28T18:58:37.000Z",
  tags: [
    { label: "Ringning", isAuthor: true },
    { label: "Aespa" },
    { label: "Giselle" },
    { label: "Uchinaga Eri" },
    { label: "fuck" },
  ],
};
const msg = buildPostMessage(samplePost, ["giselle"], { now: new Date("2026-12-28T19:07:00.000Z") });
assert.ok(msg.includes("FAVORIT"), "message should include FAVORIT banner");
assert.ok(msg.includes("📅 Upload:"), "message should include upload timestamp");
assert.ok(msg.includes("29 Des 2026, 01:58:37 WIB"), "upload timestamp should be converted to WIB");
assert.ok(msg.includes("🕒 Kirim:"), "message should include sent timestamp");

// 3. Actor picking excludes creator & NSFW noise
const actors = pickActorTermsForWatch(samplePost);
assert.ok(!actors.some((a) => a.toLowerCase() === "ringning"), "should exclude author/creator");
assert.ok(!actors.some((a) => a.toLowerCase() === "fuck"), "should exclude NSFW noise tag");
assert.ok(actors.length >= 1, "should keep at least 1 actor/group term");

// 4. Reply markup uses wopen for Watch and sva: for albums
const singleMarkup = buildPostReplyMarkup(samplePost, { includeActions: true });
const singleFlat = singleMarkup.inline_keyboard.flat();
assert.ok(singleFlat.some((b) => b.callback_data === "sv"), "single post should have sv button");
assert.ok(singleFlat.some((b) => b.callback_data === "wopen"), "single post should have wopen Watch button");
assert.ok(singleFlat.some((b) => b.callback_data === "rf:if:171802"), "single post should have rf button");

const albumMarkup = buildPostReplyMarkup(samplePost, { includeActions: true, albumRange: { firstMsgId: 500, count: 3 } });
const albumFlat = albumMarkup.inline_keyboard.flat();
assert.ok(albumFlat.some((b) => b.callback_data === "sva:500:3"), "album bar should use sva:<first>:<count>");

// 5. Verify radar-webhook-worker.js exports default handler with fetch & scheduled
const workerSrc = fs.readFileSync(path.join(__dirname, "radar-webhook-worker.js"), "utf8");
assert.ok(workerSrc.includes("https://t.me/${botUsername}"), "worker should redirect Watch to bot DM without ?start= MULAI bar");
assert.ok(workerSrc.includes("setTimeout(resolve, 10000)"), "worker should auto-delete confirmation nota after 10s");
assert.ok(workerSrc.includes("deleteCopiedMediaRange"), "worker should auto-delete copied DM media");
assert.ok(workerSrc.includes("export default"), "worker should export default object");

// 6. Word-boundary watchlist matching prevents false positives (e.g. "momo" must NOT match "MOMOLAND")
const nancyPost = {
  title: "Nancy - nude",
  tags: [{ label: "nancx", isAuthor: true }, { label: "MOMOLAND" }, { label: "Nancy" }, { label: "nude" }],
};
assert.deepEqual(matchWatchlist(nancyPost, ["momo", "liz"]), [], "momo/liz must not substring-match MOMOLAND");

const momoPost = {
  title: "Momo - dance",
  tags: [{ label: "TWICE" }, { label: "Momo" }, { label: "Hirai Momo" }],
};
assert.deepEqual(matchWatchlist(momoPost, ["momo"]), ["momo"], "momo must match exact Momo token");

// 7. Channel post stats tracking (totals + 30-day event pruning) + worker /stats command
const statState = {};
const baseMs = Date.parse("2026-12-29T08:00:00.000Z");
recordChannelStat(statState, "sr", baseMs - 40 * 24 * 3600 * 1000); // should be pruned on next write
recordChannelStat(statState, "sr", baseMs - 2 * 3600 * 1000);
recordChannelStat(statState, "if", baseMs - 1 * 3600 * 1000);
recordChannelStat(statState, "fk", baseMs);
recordChannelStat(statState, "fav", baseMs);
recordChannelStat(statState, "oldMedia", baseMs);
assert.equal(statState.channelStats.totals.sr, 2, "sr total should keep all-time count even after event pruning");
assert.equal(statState.channelStats.totals.if, 1);
assert.equal(statState.channelStats.totals.fk, 1);
assert.equal(statState.channelStats.totals.fav, 1);
assert.equal(statState.channelStats.totals.oldMedia, 1);
assert.equal(statState.channelStats.events.length, 5, "events older than 30 days should be pruned");
assert.ok(workerSrc.includes('cmd === "stats"'), "worker should handle /stats command");
assert.ok(workerSrc.includes("buildStatsText"), "worker should define buildStatsText");
assert.ok(workerSrc.includes("computeChannelStats"), "worker should define computeChannelStats");

console.log("[smoke-test] ALL CHECKS PASSED (7/7)");
