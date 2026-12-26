(function () {
  "use strict";

  const MEDIA_EXT_RE = /\.(?:m3u8|mp4|webm|m4v|mpd)(?:[?#]|$)/i;
  const IMG_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i;
  const IGNORE_IMG_RE = /avatar|emoji|icon|sprite|logo|pixel|spacer|badge|button|spinner|loader|1x1/i;

  function toAbs(raw, base = location.href) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^javascript:/i.test(trimmed) || /^blob:/i.test(trimmed)) return "";
    if (/^data:image\//i.test(trimmed)) return trimmed;
    try {
      const href = new URL(trimmed, base).href;
      return /^https?:\/\//i.test(href) ? href : "";
    } catch {
      return "";
    }
  }

  function hostSlug() {
    return location.hostname.replace(/^www\./i, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 24) || "web";
  }

  function shortHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function firstSrcFromSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return "";
    const first = srcset.split(",")[0];
    return first ? first.trim().split(/\s+/)[0] : "";
  }

  function extractBgUrl(el) {
    if (!el) return "";
    const style = (el.getAttribute && el.getAttribute("style")) || "";
    const m = style.match(/background-image\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/i);
    return m ? m[1] : "";
  }

  function pickImageUrl(img, container) {
    const candidates = [];
    if (img) {
      candidates.push(
        img.getAttribute("data-src"),
        img.getAttribute("data-original"),
        img.getAttribute("data-lazy-src"),
        img.getAttribute("data-full-url"),
        img.getAttribute("data-thumb"),
        firstSrcFromSrcset(img.getAttribute("data-srcset")),
        firstSrcFromSrcset(img.getAttribute("srcset")),
        img.currentSrc,
        img.getAttribute("src"),
      );
    }
    if (container) {
      candidates.push(extractBgUrl(container));
      const bgEl = container.querySelector('[style*="background-image"]');
      if (bgEl) candidates.push(extractBgUrl(bgEl));
    }
    for (const c of candidates) {
      const abs = toAbs(c);
      if (abs && !/^data:image\/gif;base64,R0lGOD/i.test(abs)) {
        return abs;
      }
    }
    return "";
  }

  function pageOgImage() {
    const meta = document.querySelector(
      'meta[property="og:image"], meta[name="twitter:image"], meta[property="og:image:secure_url"]',
    );
    return meta ? toAbs(meta.getAttribute("content")) : "";
  }

  function detectCurrentPage(urlStr = location.href) {
    try {
      const u = new URL(urlStr);
      const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
      if (pm) return Math.max(1, Number(pm[1]));
      for (const key of ["page", "paged", "p"]) {
        const val = u.searchParams.get(key);
        if (val && /^\d+$/.test(val)) return Math.max(1, Number(val));
      }
    } catch {
      // ignore
    }
    return 1;
  }

  function inferPagePathTemplate(urlStr) {
    if (!urlStr) return null;
    try {
      const u = new URL(urlStr);
      if (/\/page\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/page\/\d+\/?/i, "/page/{page}/") + u.search;
      }
      if (/\/p\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/p\/\d+\/?/i, "/p/{page}/") + u.search;
      }
      for (const key of ["page", "paged", "p"]) {
        if (u.searchParams.has(key)) {
          const copy = new URLSearchParams(u.search);
          copy.set(key, "{page}");
          return `${u.pathname}?${copy.toString().replace("%7Bpage%7D", "{page}")}`;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  function detectNextPage() {
    const normalize = (u) => {
      try {
        const p = new URL(u);
        p.hash = "";
        return p.href.replace(/\/$/, "");
      } catch {
        return String(u || "").replace(/\/$/, "");
      }
    };
    const selfNorm = normalize(location.href);
    const curNum = detectCurrentPage(location.href);
    const nextNum = curNum + 1;
    const explicitPageNum = (href) => {
      try {
        const u = new URL(href);
        const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
        if (pm) return Number(pm[1]);
        for (const key of ["page", "paged", "p"]) {
          const val = u.searchParams.get(key);
          if (val && /^\d+$/.test(val)) return Number(val);
        }
      } catch {
        // ignore
      }
      return null;
    };
    const isWrongJump = (href) => {
      const p = explicitPageNum(href);
      return p !== null && p !== nextNum;
    };

    const linkNext = document.querySelector('link[rel="next"]');
    if (linkNext) {
      const href = toAbs(linkNext.getAttribute("href"));
      if (href && normalize(href) !== selfNorm && !isWrongJump(href)) return href;
    }

    const candidates = document.querySelectorAll(
      'a[rel="next"], .pagination a.next, .pager a.next, a.next, a.page-next, a[data-next-url], a[aria-label*="next" i], a[aria-label*="berikutnya" i], a[aria-label*="selanjutnya" i]',
    );
    for (const a of candidates) {
      const href = toAbs(a.getAttribute("data-next-url") || a.getAttribute("href"));
      if (href && normalize(href) !== selfNorm && !isWrongJump(href)) return href;
    }

    const allLinks = Array.from(document.querySelectorAll("a[href]"));

    // Prioritas utama: cocokkan URL tepat ke halaman curNum + 1 (/page/2/, ?page=2, dll.)
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || !href.startsWith(location.origin)) continue;
      if (explicitPageNum(href) === nextNum) {
        return href;
      }
    }

    // Prioritas berikutnya: angka halaman tepat di dalam blok paginasi.
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || isWrongJump(href) || !href.startsWith(location.origin)) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      const inPager = Boolean(
        a.closest('.pagination, .pager, .pages, .nav-links, [class*="paginat" i], nav'),
      );
      if (inPager && txt === String(nextNum)) {
        return href;
      }
    }

    // Fallback teks satu-langkah (TANPA "»" / ">>" / "more" karena sering menuju halaman terakhir!).
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || isWrongJump(href) || !href.startsWith(location.origin)) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(next|next page|load more|berikutnya|selanjutnya|›|→|>)$/i.test(txt)) {
        return href;
      }
    }
    return null;
  }

  function detectPagePathTemplate() {
    const direct =
      inferPagePathTemplate(location.href) || inferPagePathTemplate(detectNextPage() || "");
    if (direct) return direct;

    // Fallback: cari sembarang link paginasi di halaman agar halaman 2, 3, 4... tetap bisa di-generate.
    const links = document.querySelectorAll(
      '.pagination a[href], .pager a[href], .pages a[href], nav a[href], a[href*="/page/"], a[href*="?page="], a[href*="paged="]',
    );
    for (const a of links) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || !href.startsWith(location.origin)) continue;
      const tpl = inferPagePathTemplate(href);
      if (tpl) return tpl;
    }
    return null;
  }

  const TAG_NOISE_RE = /^(?:report|upload|terms|contacts?|home|news|follow|gallery|idols?|japanese|account|login|register|signup|help|en|id|next|prev|back|more|share|like|unlike|fav|save|comment|comments|video|videos|photo|photos|image|images|all|new|top|hot|best|exclusive content)$/i;

  function extractTagsFromEl(root, baseUrl = location.href) {
    if (!root || !root.querySelectorAll) return [];
    const seen = new Set();
    const authorTags = [];
    const otherTags = [];
    const candidates = root.querySelectorAll(
      '.post-tags a, .tags a, .tag-list a, [class*="post-tag" i] a, [class*="tag" i] a, a[href*="/tag/"], a[href*="/tags/"], a[href*="/idol/"], a[href*="/group/"], a[href*="/author/"], a[href*="/creator/"], a[href*="/user/"], a[href*="/u/"], a[href*="/category/"], a[href*="/genre/"], a[href*="/model/"], a[href*="/label/"]',
    );
    for (const a of candidates) {
      if (a.closest("header, nav, footer, .pagination, .pager, .comments")) continue;
      const rawText = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (!rawText || rawText.length < 2 || rawText.length > 36) continue;
      if (/^\d+$/.test(rawText) || TAG_NOISE_RE.test(rawText)) continue;
      const key = rawText.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const href = toAbs(a.getAttribute("href"), baseUrl);
      const cls = String(a.className || "") + " " + String(a.getAttribute("style") || "");
      const isAuthor =
        /\/(?:user|author|creator|profile|u|uploader|member|channel)\//i.test(href) ||
        /\b(author|creator|owner|uploader|verified|gold|yellow|vip|highlight|is-author)\b/i.test(cls) ||
        /#(?:f59e0b|fbbf24|eab308|facc15|ffd|ff0)|yellow|gold/i.test(cls);

      const entry = { label: rawText, url: href || "", isAuthor };
      if (isAuthor) authorTags.push(entry);
      else otherTags.push(entry);
    }
    return [...authorTags, ...otherTags];
  }

  function extractPostCardFeed() {
    const candidates = Array.from(
      document.querySelectorAll(
        "article.post, article[data-id], .post[data-id], .posts article, .post-list article, .post-item, .gallery-item, .video-item",
      ),
    );
    if (candidates.length === 0) return { items: [], totalArticles: 0 };

    const seen = new Set();
    const items = [];
    for (const article of candidates) {
      const titleAnchor = article.querySelector(
        '.post-details-left a, a[href*="/post/"], a[href*="/video/"], a[href*="/gallery/"], a[href]',
      ) || article.closest("a[href]");
      const rawHref = titleAnchor ? titleAnchor.getAttribute("href") || "" : "";
      const detailUrl = rawHref ? toAbs(rawHref) : "";

      const img = article.querySelector("img.lazy, img[data-src], img[data-original], img");
      const videoEl = article.querySelector("video[poster]");
      const thumb =
        pickImageUrl(img, article) ||
        (videoEl ? toAbs(videoEl.getAttribute("poster")) : "");

      let id = (article.getAttribute("data-id") || "").trim();
      if (!id) {
        const idAttr = (article.getAttribute("id") || "").match(/(\d{2,})/);
        if (idAttr) id = idAttr[1];
      }
      if (!id) {
        const hrefId = rawHref.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || rawHref.match(/(\d{2,})/);
        if (hrefId) id = hrefId[1];
      }
      if (!id && thumb) {
        const thumbId = thumb.match(/\/(\d{3,})[-_.]/);
        if (thumbId) id = thumbId[1];
      }
      if (!id && detailUrl) {
        id = `${hostSlug()}-${shortHash(detailUrl)}`;
      }
      if (!id || seen.has(id)) continue;
      // Jangan buang card yang punya detailUrl valid walau thumbnail lazy-nya belum terisi.
      if (!thumb && !detailUrl) continue;

      const isVideo = Boolean(
        article.querySelector(
          'i.icon-video, [class*="icon-video"], [class*="video-icon"], [class*="fa-video"], [class*="fa-play"], [data-type="video"], .video-badge',
        ),
      );
      const isPicture = Boolean(
        article.querySelector(
          'i.icon-picture, [class*="icon-picture"], [class*="icon-image"], [class*="icon-photo"], [class*="icon-gallery"], [class*="fa-image"], [class*="fa-photo"], [class*="fa-camera"], [data-type="gallery"], [data-type="photo"], [data-type="image"]',
        ),
      );

      const countEl = article.querySelector(".post-details-right .post-details-set, .post-details-set");
      const countDigits = countEl ? (countEl.textContent || "").replace(/\D+/g, "") : "";
      const parsedCount = countDigits ? Number(countDigits) : undefined;

      // Jangan buang card valid hanya karena kelas icon berbeda; infer media_kind dan koreksi otomatis saat resolve_item.
      let mediaKind = "video";
      if (isPicture || (!isVideo && parsedCount && parsedCount > 1)) {
        mediaKind = "gallery";
      } else if (!isVideo && /gallery|album|photo|pic|set/i.test(rawHref)) {
        mediaKind = "gallery";
      } else if (!isVideo && !isPicture && !detailUrl) {
        continue;
      }

      const finalDetailUrl = detailUrl || toAbs(`/post/${id}/`);
      const title =
        (titleAnchor && titleAnchor.textContent && titleAnchor.textContent.trim()) ||
        (img && img.getAttribute("alt") && img.getAttribute("alt").trim()) ||
        id;

      const tags = extractTagsFromEl(article, location.href);
      seen.add(id);
      items.push({
        id,
        title,
        media_kind: mediaKind,
        thumbnail_url: thumb,
        video_url: "",
        image_urls: [],
        media_count: mediaKind === "gallery" ? parsedCount : 1,
        tags,
        detail_url: finalDetailUrl || undefined,
        source_url: location.href,
        adapter: "post-card-feed",
      });
    }
    return { items, totalArticles: candidates.length };
  }

  function collectPerformanceMediaUrls() {
    const urls = [];
    const seen = new Set();
    try {
      const entries = performance.getEntriesByType("resource") || [];
      for (const entry of entries) {
        const name = entry && entry.name;
        if (!name || seen.has(name)) continue;
        if (MEDIA_EXT_RE.test(name) && !/\.ts(?:[?#]|$)|\.m4s(?:[?#]|$)/i.test(name)) {
          const abs = toAbs(name);
          if (abs) {
            seen.add(abs);
            urls.push(abs);
          }
        }
      }
    } catch {
      // ignore
    }
    return urls;
  }

  function extractPageVideos(sniffedUrls = []) {
    const items = [];
    const seenUrls = new Set();
    const slug = hostSlug();
    const fallbackPoster = pageOgImage();
    const pageTitle = document.title || location.hostname;

    const addVideo = (videoUrl, poster, label, adapter) => {
      const abs = toAbs(videoUrl);
      if (!abs || seenUrls.has(abs)) return;
      seenUrls.add(abs);
      items.push({
        id: `${slug}-vid-${shortHash(abs)}`,
        title: label || pageTitle,
        media_kind: "video",
        thumbnail_url: poster || fallbackPoster || "",
        video_url: abs,
        image_urls: [],
        media_count: 1,
        source_url: location.href,
        adapter,
      });
    };

    const videos = Array.from(document.querySelectorAll("video"));
    videos.forEach((video, idx) => {
      const poster = toAbs(video.getAttribute("poster")) || fallbackPoster;
      const label =
        video.getAttribute("aria-label") ||
        video.getAttribute("title") ||
        (videos.length > 1 ? `${pageTitle} (#${idx + 1})` : pageTitle);

      const sources = [
        video.getAttribute("src"),
        video.currentSrc,
        ...Array.from(video.querySelectorAll("source")).map((s) => s.getAttribute("src")),
      ];
      for (const src of sources) {
        if (src && !/^blob:/i.test(src.trim())) {
          addVideo(src, poster, label, "page-video");
        }
      }
    });

    const ogVideo = document.querySelector(
      'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]',
    );
    if (ogVideo) {
      const raw = ogVideo.getAttribute("content");
      if (raw && MEDIA_EXT_RE.test(raw)) {
        addVideo(raw, fallbackPoster, pageTitle, "page-video");
      }
    }

    const extraUrls = [...sniffedUrls, ...collectPerformanceMediaUrls()];
    extraUrls.forEach((u, idx) => {
      if (MEDIA_EXT_RE.test(u)) {
        addVideo(u, fallbackPoster, `${pageTitle} (stream ${idx + 1})`, "stream-sniffer");
      }
    });

    return items;
  }

  function extractGalleryImages() {
    const seen = new Set();
    const urls = [];

    const scoped = document.querySelectorAll(".post-media-item img, .post-media-item a[href]");
    const pool =
      scoped.length > 0
        ? Array.from(scoped)
        : Array.from(document.querySelectorAll("main img, article img, img"));

    for (const node of pool) {
      let url = "";
      if (node.tagName === "A") {
        const href = toAbs(node.getAttribute("href"));
        if (href && IMG_EXT_RE.test(href) && !IGNORE_IMG_RE.test(href) && !/\/thumb\//i.test(href)) {
          url = href;
        } else {
          continue;
        }
      } else {
        const img = node;
        const rect = img.getBoundingClientRect();
        const naturalW = img.naturalWidth || 0;
        const naturalH = img.naturalHeight || 0;
        const bigEnough =
          scoped.length > 0 ||
          naturalW >= 260 ||
          naturalH >= 260 ||
          rect.width >= 200 ||
          rect.height >= 200;
        if (!bigEnough) continue;

        // Bila gambar dibungkus <a href="...jpg|png|webp">, utamakan link resolusi penuh.
        const parentA = img.closest("a[href]");
        if (parentA) {
          const href = toAbs(parentA.getAttribute("href"));
          if (href && IMG_EXT_RE.test(href) && !IGNORE_IMG_RE.test(href)) {
            url = href;
          }
        }
        if (!url) url = pickImageUrl(img);
      }
      if (!url || seen.has(url)) continue;
      if (scoped.length === 0 && IGNORE_IMG_RE.test(url)) continue;
      if (/\/thumb\//i.test(url) && !url.startsWith("data:")) continue;

      seen.add(url);
      urls.push(url);
    }

    if (urls.length === 0) return [];
    const slug = hostSlug();
    return [
      {
        id: `${slug}-gal-${shortHash(location.href)}`,
        title: document.title || `Galeri ${location.hostname}`,
        media_kind: "gallery",
        thumbnail_url: urls[0],
        video_url: "",
        image_urls: urls,
        media_count: urls.length,
        source_url: location.href,
        adapter: "gallery-images",
      },
    ];
  }

  function extractGenericLinkFeed() {
    const slug = hostSlug();
    const seen = new Set();
    const items = [];
    const anchors = Array.from(document.querySelectorAll("article a[href], main a[href], a[href]"));

    for (const a of anchors) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || href === location.href || seen.has(href)) continue;
      if (!href.startsWith(location.origin)) continue;

      const img = a.querySelector("img");
      if (!img) continue;
      const rect = img.getBoundingClientRect();
      const natW = img.naturalWidth || 0;
      if (natW < 140 && rect.width < 120) continue;

      const thumb = pickImageUrl(img);
      if (!thumb || IGNORE_IMG_RE.test(thumb)) continue;

      const textTitle =
        (a.getAttribute("title") || "").trim() ||
        (img.getAttribute("alt") || "").trim() ||
        (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120) ||
        new URL(href).pathname;

      if (!textTitle || textTitle.length < 2) continue;

      const looksGallery = /gallery|album|photo|pic|image|set/i.test(href + " " + textTitle);
      seen.add(href);
      items.push({
        id: `${slug}-${shortHash(href)}`,
        title: textTitle,
        media_kind: looksGallery ? "gallery" : "video",
        thumbnail_url: thumb,
        video_url: "",
        image_urls: [],
        media_count: looksGallery ? undefined : 1,
        detail_url: href,
        source_url: location.href,
        adapter: "generic-link-feed",
      });
    }

    return items.length >= 2 ? items : [];
  }

  window.__scrollFpExtract = function (opts) {
    const mode = (opts && opts.mode) || "auto";
    const sniffedUrls = (opts && Array.isArray(opts.sniffedUrls) && opts.sniffedUrls) || [];
    const current_page = detectCurrentPage(location.href);
    const next_page_url = detectNextPage();
    const page_path_template = detectPagePathTemplate();

    const makeResult = (adapter, items, totalArticles = items.length) => ({
      source_url: location.href,
      page_title: document.title || location.hostname,
      adapter,
      current_page,
      next_page_url,
      page_path_template,
      stats: {
        totalArticles,
        kept: items.length,
        videos: items.filter((i) => i.media_kind === "video").length,
        galleries: items.filter((i) => i.media_kind === "gallery").length,
      },
      items,
    });

    if (mode === "feed") {
      const cardRes = extractPostCardFeed();
      if (cardRes.items.length > 0) {
        return makeResult("post-card-feed", cardRes.items, cardRes.totalArticles);
      }
      const generic = extractGenericLinkFeed();
      return makeResult("generic-link-feed", generic);
    }

    if (mode === "video") {
      return makeResult("page-video", extractPageVideos(sniffedUrls));
    }

    if (mode === "gallery") {
      return makeResult("gallery-images", extractGalleryImages());
    }

    // Mode AUTO: prioritaskan struktur paling presisi ke paling umum.
    const cardRes = extractPostCardFeed();
    if (cardRes.items.length > 0) {
      return makeResult("post-card-feed", cardRes.items, cardRes.totalArticles);
    }

    const videos = extractPageVideos(sniffedUrls);
    const gallery = extractGalleryImages();
    if (videos.length > 0 && gallery.length > 0 && gallery[0].image_urls.length >= 2) {
      return makeResult("mixed-media", [...videos, ...gallery]);
    }
    if (videos.length > 0) return makeResult(videos[0].adapter || "page-video", videos);

    if (gallery.length > 0 && gallery[0].image_urls.length >= 2) {
      return makeResult("gallery-images", gallery);
    }

    const generic = extractGenericLinkFeed();
    if (generic.length > 0) return makeResult("generic-link-feed", generic);

    if (gallery.length > 0) return makeResult("gallery-images", gallery);

    return makeResult("none", []);
  };
})();
