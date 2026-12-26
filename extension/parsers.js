(function (global) {
  "use strict";

  function isHttpUrl(raw) {
    if (!raw || typeof raw !== "string") return false;
    const trimmed = raw.trim();
    return /^https?:\/\/[^\s"'<>]+$/i.test(trimmed);
  }

  function absolutizeUrl(raw, baseUrl) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim().replace(/\\\//g, "/").replace(/&amp;/g, "&");
    if (!trimmed || /^javascript:/i.test(trimmed) || /^blob:/i.test(trimmed)) return "";
    if (/^data:image\//i.test(trimmed)) return trimmed;
    try {
      const resolved = new URL(trimmed, baseUrl).href;
      return isHttpUrl(resolved) ? resolved : "";
    } catch {
      return "";
    }
  }

  function stripTags(html) {
    return String(html || "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
  }

  function getAttr(tag, name) {
    const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
    const m = tag.match(re);
    return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
  }

  function slicePostMediaRegion(html) {
    const m = html.match(/class\s*=\s*["'][^"']*\bpost-media-item\b[^"']*["']/i);
    if (!m || m.index == null) return "";
    const start = Math.max(0, m.index - 40);
    // Batas besar (300 KB) agar galeri dengan puluhan foto tidak terpotong.
    const tail = html.slice(start, start + 300000);
    const endMatch = tail.search(
      /class\s*=\s*["'][^"']*\b(?:post-details|comments|related|sidebar|footer)\b/i,
    );
    return endMatch > 100 ? tail.slice(0, endMatch) : tail;
  }

  function resolveVideoFromHtml(html, baseUrl) {
    const text = String(html || "");
    const scoped = slicePostMediaRegion(text);
    const searchRegions = scoped ? [scoped, text] : [text];

    const sourcePatterns = [
      /<source\b[^>]*\bsrc\s*=\s*["']([^"']+\.(?:m3u8|mp4|webm|m4v|mpd)(?:\?[^"']*)?)["'][^>]*>/gi,
      /<video\b[^>]*\bsrc\s*=\s*["']([^"']+\.(?:m3u8|mp4|webm|m4v|mpd)(?:\?[^"']*)?)["'][^>]*>/gi,
      /<meta\b[^>]*property=["']og:video(?::url|:secure_url)?["'][^>]*content=["']([^"']+)["'][^>]*>/gi,
      /<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:video(?::url|:secure_url)?["'][^>]*>/gi,
    ];

    // 1. Prioritaskan area `.post-media-item` dulu sebelum memindai seluruh HTML.
    for (const region of searchRegions) {
      const unescaped = region.replace(/\\\//g, "/").replace(/&amp;/g, "&");
      for (const re of sourcePatterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(unescaped)) !== null) {
          const candidate = absolutizeUrl(m[1], baseUrl);
          if (candidate && /\.(?:m3u8|mp4|webm|m4v|mpd)(?:[?#]|$)/i.test(candidate)) {
            return candidate;
          }
        }
      }
    }

    // 2. Fallback regex URL media pada inline script / JSON config player.
    const unescapedAll = text.replace(/\\\//g, "/").replace(/&amp;/g, "&");
    const mediaRe =
      /(?:https?:)?\/\/[^"'\s<>\\]+\.(?:m3u8|mp4|webm|m4v|mpd)(?:\?[^"'\s<>\\]*)?|\/[^"'\s<>\\]+\.(?:m3u8|mp4|webm|m4v|mpd)(?:\?[^"'\s<>\\]*)?/gi;
    const matches = unescapedAll.match(mediaRe) || [];
    for (const raw of matches) {
      const candidate = absolutizeUrl(raw, baseUrl);
      if (candidate && !/preview|thumb|trailer_tiny|sprite/i.test(candidate)) {
        return candidate;
      }
    }
    if (matches.length > 0) {
      return absolutizeUrl(matches[0], baseUrl);
    }
    return "";
  }

  function resolveGalleryFromHtml(html, baseUrl) {
    const text = String(html || "");
    const scoped = slicePostMediaRegion(text);
    const seen = new Set();
    const urls = [];

    const add = (raw) => {
      const abs = absolutizeUrl(raw, baseUrl);
      if (!abs || seen.has(abs)) return;
      if (/\/thumb\/|avatar|emoji|icon|sprite|logo|pixel|spacer|1x1/i.test(abs)) return;
      seen.add(abs);
      urls.push(abs);
    };

    // 1. Prioritaskan `<img data-src|src>` dan `<a href="...jpg|png|webp|avif">` di dalam `.post-media-item`.
    if (scoped) {
      const aRe = /<a\b[^>]*>/gi;
      let am;
      while ((am = aRe.exec(scoped)) !== null) {
        const href = getAttr(am[0], "href");
        if (href && /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(href) && !/\/thumb\//i.test(href)) {
          add(href);
        }
      }
      const imgRe = /<img\b[^>]*>/gi;
      let m;
      while ((m = imgRe.exec(scoped)) !== null) {
        const tag = m[0];
        const raw =
          getAttr(tag, "data-src") ||
          getAttr(tag, "data-original") ||
          getAttr(tag, "data-lazy-src") ||
          getAttr(tag, "data-full-url") ||
          getAttr(tag, "src");
        if (raw && !/\/thumb\//i.test(raw)) add(raw);
      }
      if (urls.length > 0) return urls;
    }

    // 2. Fallback: URL resolusi penuh `/files/src/*.jpg|png|webp|gif|avif` pada seluruh HTML.
    const unescaped = text.replace(/\\\//g, "/").replace(/&amp;/g, "&");
    const srcRe =
      /(?:https?:)?\/\/[^"'\s<>\\]+\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?|\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?/gi;
    for (const m of unescaped.match(srcRe) || []) {
      add(m);
    }
    if (urls.length > 0) return urls;

    // 3. Fallback terakhir: ekstrak `<img ...>` umum yang berupa file gambar.
    const imgRe = /<img\b[^>]*>/gi;
    let m;
    while ((m = imgRe.exec(text)) !== null) {
      const tag = m[0];
      const raw = getAttr(tag, "data-src") || getAttr(tag, "data-original") || getAttr(tag, "src");
      if (raw && /\.(?:jpg|jpeg|png|webp|gif)(?:[?#]|$)/i.test(raw)) {
        add(raw);
      }
    }
    return urls;
  }

  function detectCurrentPageFromUrl(baseUrl) {
    try {
      const u = new URL(baseUrl);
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

  function detectNextPageFromHtml(html, baseUrl) {
    const text = String(html || "");
    const curNum = detectCurrentPageFromUrl(baseUrl);
    const nextNum = curNum + 1;
    const normalize = (u) => {
      try {
        const p = new URL(u);
        p.hash = "";
        return p.href.replace(/\/$/, "");
      } catch {
        return String(u || "").replace(/\/$/, "");
      }
    };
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
    const baseNorm = normalize(baseUrl);
    let baseOrigin = "";
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      // ignore
    }

    const relNextLink = text.match(/<link\b[^>]*rel=["']next["'][^>]*>/i);
    if (relNextLink) {
      const href = absolutizeUrl(getAttr(relNextLink[0], "href"), baseUrl);
      if (href && normalize(href) !== baseNorm && !isWrongJump(href)) return href;
    }

    const aRe = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    let textFallback = null;
    while ((m = aRe.exec(text)) !== null) {
      const openTag = m[0].slice(0, m[0].indexOf(">") + 1);
      const innerText = stripTags(m[1]);
      const rel = getAttr(openTag, "rel").toLowerCase();
      const cls = getAttr(openTag, "class").toLowerCase();
      const aria = getAttr(openTag, "aria-label").toLowerCase();
      const href = absolutizeUrl(
        getAttr(openTag, "data-next-url") || getAttr(openTag, "href"),
        baseUrl,
      );
      if (!href || normalize(href) === baseNorm || isWrongJump(href)) continue;

      if (!baseOrigin || href.startsWith(baseOrigin)) {
        if (explicitPageNum(href) === nextNum) return href;
      }

      if (
        rel.includes("next") ||
        /\bnext\b/.test(cls) ||
        aria.includes("next") ||
        aria.includes("berikutnya") ||
        aria.includes("selanjutnya")
      ) {
        return href;
      }

      if (
        !textFallback &&
        (!baseOrigin || href.startsWith(baseOrigin)) &&
        (/^(next|next page|load more|berikutnya|selanjutnya|›|→|>)$/i.test(innerText) ||
          innerText === String(nextNum))
      ) {
        textFallback = href;
      }
    }

    return textFallback;
  }

  function parseFeedCardsFromHtml(html, baseUrl) {
    const text = String(html || "");
    const seen = new Set();
    const items = [];

    const articleRe = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
    let m;
    while ((m = articleRe.exec(text)) !== null) {
      const openTag = m[0].slice(0, m[0].indexOf(">") + 1);
      const openClass = getAttr(openTag, "class");
      const rawDataId = getAttr(openTag, "data-id");
      if (!/\bpost\b/i.test(openClass) && !rawDataId) continue;
      const inner = m[1];

      const linkMatch = inner.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
      const rawHref = linkMatch ? linkMatch[1] : "";
      const detail_url = rawHref ? absolutizeUrl(rawHref, baseUrl) : "";

      const imgMatch = inner.match(/<img\b[^>]*>/i);
      let rawThumb = "";
      if (imgMatch) {
        const tag = imgMatch[0];
        const srcset = getAttr(tag, "data-srcset") || getAttr(tag, "srcset");
        const firstSet = srcset ? srcset.split(",")[0].trim().split(/\s+/)[0] : "";
        rawThumb =
          getAttr(tag, "data-src") ||
          getAttr(tag, "data-original") ||
          getAttr(tag, "data-lazy-src") ||
          getAttr(tag, "data-thumb") ||
          firstSet ||
          getAttr(tag, "src");
      }
      const thumbnail_url = absolutizeUrl(rawThumb, baseUrl);
      if (!thumbnail_url) continue;

      let id = rawDataId.trim();
      if (!id) {
        const idAttr = getAttr(openTag, "id").match(/(\d{4,})/);
        if (idAttr) id = idAttr[1];
      }
      if (!id) {
        const hrefId = rawHref.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || rawHref.match(/(\d{4,})/);
        if (hrefId) id = hrefId[1];
      }
      if (!id) {
        const thumbId = thumbnail_url.match(/\/(\d{4,})[-_.]/);
        if (thumbId) id = thumbId[1];
      }
      if (!id || seen.has(id)) continue;

      const isVideo = /icon-video|video-icon|fa-video|fa-play|data-type=["']video/i.test(inner);
      const isPicture = /icon-picture|icon-image|icon-photo|icon-gallery|fa-image|fa-photo|fa-camera|data-type=["'](?:gallery|photo|image)/i.test(inner);

      let parsedCount;
      const countMatch = inner.match(/post-details-set[^>]*>([\s\S]*?)<\/[^>]+>/i);
      if (countMatch) {
        const digits = stripTags(countMatch[1]).replace(/\D+/g, "");
        if (digits) parsedCount = Number(digits);
      }

      let mediaKind = "video";
      if (isPicture || (!isVideo && parsedCount && parsedCount > 1)) {
        mediaKind = "gallery";
      } else if (!isVideo && /gallery|album|photo|pic|set/i.test(rawHref)) {
        mediaKind = "gallery";
      } else if (!isVideo && !isPicture && !detail_url) {
        continue;
      }

      let title = "";
      const titleMatch = inner.match(
        /post-details-left[^>]*>[\s\S]*?<a\b[^>]*>([\s\S]*?)<\/a>/i,
      );
      if (titleMatch) title = stripTags(titleMatch[1]);
      if (!title && imgMatch) title = getAttr(imgMatch[0], "alt");
      if (!title) title = id;

      seen.add(id);
      items.push({
        id,
        title,
        media_kind: mediaKind,
        thumbnail_url,
        video_url: "",
        image_urls: [],
        media_count: mediaKind === "gallery" ? parsedCount : 1,
        detail_url: detail_url || absolutizeUrl(`/post/${id}/`, baseUrl),
        source_url: baseUrl,
        adapter: "post-card-feed",
      });
    }

    return {
      items,
      next_page_url: detectNextPageFromHtml(text, baseUrl),
    };
  }

  global.ScrollFpParsers = {
    isHttpUrl,
    absolutizeUrl,
    resolveVideoFromHtml,
    resolveGalleryFromHtml,
    detectNextPageFromHtml,
    parseFeedCardsFromHtml,
  };
})(self);
