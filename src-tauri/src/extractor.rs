use crate::error::{AppError, AppResult};
use crate::models::{FeedItem, MediaKind};
use regex::Regex;
use reqwest::Client;
use scraper::{Html, Selector};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::OnceLock;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// Kontrak modul pengambil data web (API/scraper) yang terpisah dari UI & player pool.
/// Implementasi nyata cukup mengimplementasikan trait ini tanpa menyentuh frontend.
pub trait WebExtractor: Send + Sync {
    /// Mengambil daftar card dari halaman/endpoint feed.
    fn fetch_feed_page<'a>(&'a self, client: &'a Client, page: u32) -> BoxFuture<'a, AppResult<Vec<FeedItem>>>;

    /// Menyelesaikan `video_url` secara lazy (mis. untuk URL dengan token kedaluwarsa singkat).
    fn resolve_video_url<'a>(&'a self, client: &'a Client, item: &'a FeedItem) -> BoxFuture<'a, AppResult<FeedItem>>;
}

/// Konfigurasi selector untuk situs HTML dengan pola:
/// - Card video: `<article class="post" data-id="171541">` dengan penanda `<i class="icon-video">`
/// - Card galeri: `<article class="post" data-id="171540">` dengan penanda `<i class="icon-picture">`
/// - Pagination: `/page/{page}/`
/// - Link detail: `/post/{id}/`
/// - Video player: `.post-media-item video source[src]` (`/files/src/...mp4`)
/// - Thumbnail: `<img class="lazy" data-src="/files/thumb/...">`
/// - Judul: `<div class="post-details-left"><a href="/post/{id}/">...</a></div>`
#[derive(Debug, Clone)]
pub struct HtmlExtractorConfig {
    pub base_url: String,
    pub page_path_template: String,
    pub article_selector: String,
    pub video_marker_selector: String,
    pub picture_marker_selector: String,
    pub count_selector: String,
    pub thumb_img_selector: String,
    pub title_selector: String,
    pub detail_path_template: String,
    pub user_agent: String,
}

impl HtmlExtractorConfig {
    pub fn for_base_url(base_url: impl Into<String>) -> Self {
        let base = base_url.into().trim_end_matches('/').to_string();
        Self {
            base_url: base,
            page_path_template: "/page/{page}/".to_string(),
            article_selector: "article.post[data-id]".to_string(),
            video_marker_selector: "i.icon-video".to_string(),
            picture_marker_selector: "i.icon-picture".to_string(),
            count_selector: ".post-details-right .post-details-set".to_string(),
            thumb_img_selector: "img.lazy, img[data-src]".to_string(),
            title_selector: ".post-details-left a".to_string(),
            detail_path_template: "/post/{id}/".to_string(),
            user_agent: DEFAULT_USER_AGENT.to_string(),
        }
    }
}

/// Ekstraktor HTML 2-tahap:
/// 1. `fetch_feed_page` mengambil daftar card (`id`, `title`, `thumbnail_url`) dengan `video_url` kosong.
/// 2. `resolve_video_url` dipanggil oleh `PrefetchQueue` (`N+1..N+4`) untuk mengambil URL `.mp4`/`.m3u8` asli + header `Referer`.
pub struct HtmlExtractor {
    config: HtmlExtractorConfig,
}

impl HtmlExtractor {
    pub fn new(config: HtmlExtractorConfig) -> Self {
        Self { config }
    }

    fn absolutize(&self, raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            trimmed.to_string()
        } else if trimmed.starts_with("//") {
            format!("https:{trimmed}")
        } else if trimmed.starts_with('/') {
            format!("{}{trimmed}", self.config.base_url)
        } else {
            format!("{}/{trimmed}", self.config.base_url)
        }
    }

    fn default_headers(&self, referer: &str) -> HashMap<String, String> {
        let mut headers = HashMap::new();
        headers.insert("User-Agent".to_string(), self.config.user_agent.clone());
        headers.insert("Referer".to_string(), referer.to_string());
        headers
    }
}

fn id_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(\d{4,})").expect("regex id valid"))
}

fn media_url_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?:https?:)?//[^"'\s<>\\]+\.(?:mp4|m3u8|webm|m4v|mpd)(?:\?[^"'\s<>\\]*)?|/[^"'\s<>\\]+\.(?:mp4|m3u8|webm|m4v|mpd)(?:\?[^"'\s<>\\]*)?"#,
        )
        .expect("regex media valid")
    })
}

fn origin_from_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(scheme_pos) = trimmed.find("://") {
        let rest = &trimmed[scheme_pos + 3..];
        let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        return trimmed[..scheme_pos + 3 + host_end].to_string();
    }
    trimmed.trim_end_matches('/').to_string()
}

pub(crate) fn absolutize_with_base(base_url: &str, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else if trimmed.starts_with('/') {
        let origin = origin_from_url(base_url);
        format!("{origin}{trimmed}")
    } else {
        format!("{}/{trimmed}", base_url.trim_end_matches('/'))
    }
}

pub(crate) fn apply_safe_headers(
    mut req: reqwest::RequestBuilder,
    headers: Option<&HashMap<String, String>>,
    fallback_referer: &str,
) -> reqwest::RequestBuilder {
    let mut has_ua = false;
    let mut has_ref = false;
    if let Some(map) = headers {
        for (k, v) in map {
            let ck = k.replace(['\r', '\n'], "").trim().to_string();
            let cv = v.replace(['\r', '\n'], "").trim().to_string();
            if ck.is_empty() || cv.is_empty() {
                continue;
            }
            let lower = ck.to_ascii_lowercase();
            if lower == "host"
                || lower == "content-length"
                || lower == "connection"
                || lower == "transfer-encoding"
            {
                continue;
            }
            if lower == "user-agent" {
                has_ua = true;
            } else if lower == "referer" {
                has_ref = true;
            }
            req = req.header(&ck, &cv);
        }
    }
    if !has_ua {
        req = req.header("User-Agent", DEFAULT_USER_AGENT);
    }
    if !has_ref && !fallback_referer.is_empty() {
        req = req.header("Referer", fallback_referer);
    }
    req
}

fn extract_id_from_href_or_thumb(href: &str, thumb: &str) -> Option<String> {
    id_regex()
        .captures(href)
        .or_else(|| id_regex().captures(thumb))
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

fn image_src_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?:https?:)?//[^"'\s<>\\]+/files/src/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[^"'\s<>\\]*)?|/files/src/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[^"'\s<>\\]*)?"#,
        )
        .expect("regex image src valid")
    })
}

fn parse_count(text: &str) -> Option<u32> {
    let digits: String = text.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<u32>().ok()
    }
}

fn parse_feed_cards(
    html: &str,
    config: &HtmlExtractorConfig,
    base_absolutize: impl Fn(&str) -> String,
) -> Vec<FeedItem> {
    let doc = Html::parse_document(html);
    let article_sel = match Selector::parse(&config.article_selector) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let video_sel = Selector::parse(&config.video_marker_selector).ok();
    let picture_sel = Selector::parse(&config.picture_marker_selector).ok();
    let count_sel = Selector::parse(&config.count_selector).ok();
    let img_sel = match Selector::parse(&config.thumb_img_selector) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let title_sel = Selector::parse(&config.title_selector).ok();

    let mut seen = HashSet::new();
    let mut items = Vec::new();

    for article in doc.select(&article_sel) {
        let is_video = video_sel
            .as_ref()
            .and_then(|sel| article.select(sel).next())
            .is_some();
        let is_picture = picture_sel
            .as_ref()
            .and_then(|sel| article.select(sel).next())
            .is_some();

        let media_kind = if is_video {
            MediaKind::Video
        } else if is_picture {
            MediaKind::Gallery
        } else {
            continue;
        };

        let Some(img) = article.select(&img_sel).next() else {
            continue;
        };

        let raw_thumb = img
            .value()
            .attr("data-src")
            .or_else(|| img.value().attr("src"))
            .unwrap_or_default();
        if raw_thumb.is_empty() {
            continue;
        }

        let id = article
            .value()
            .attr("data-id")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| extract_id_from_href_or_thumb("", raw_thumb));
        let Some(id) = id else {
            continue;
        };
        if !seen.insert(id.clone()) {
            continue;
        }

        let media_count = if media_kind == MediaKind::Gallery {
            count_sel
                .as_ref()
                .and_then(|sel| article.select(sel).next())
                .and_then(|el| parse_count(&el.text().collect::<String>()))
        } else {
            Some(1)
        };

        let title_from_el = title_sel
            .as_ref()
            .and_then(|sel| article.select(sel).next())
            .map(|el| el.text().collect::<String>())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let title = title_from_el
            .or_else(|| {
                img.value()
                    .attr("alt")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| id.clone());

        items.push(FeedItem {
            id,
            title,
            media_kind,
            thumbnail_url: base_absolutize(raw_thumb),
            // Diisi secara lazy oleh `resolve_video_url` saat prefetch N+1..N+4
            video_url: String::new(),
            image_urls: Vec::new(),
            media_count,
            headers: None,
            detail_url: None,
            source_url: None,
            adapter: None,
        });
    }

    items
}

pub(crate) fn extract_media_url(html: &str) -> Option<String> {
    let doc = Html::parse_document(html);

    // 1. Cek selector utama `.post-media-item video source[src]` lalu fallback `video source[src], video[src]`
    for query in [
        ".post-media-item video source[src]",
        "video.post-video source[src]",
        "video source[src], video[src]",
    ] {
        if let Ok(sel) = Selector::parse(query) {
            for el in doc.select(&sel) {
                if let Some(src) = el.value().attr("src") {
                    let lower = src.to_ascii_lowercase();
                    if lower.contains(".mp4")
                        || lower.contains(".m3u8")
                        || lower.contains(".webm")
                        || lower.contains(".m4v")
                        || lower.contains(".mpd")
                    {
                        return Some(src.replace("\\/", "/"));
                    }
                }
            }
        }
    }

    // 2. Fallback meta `og:video` / `og:video:url` / `og:video:secure_url`
    if let Ok(sel) = Selector::parse(
        "meta[property='og:video'], meta[property='og:video:url'], meta[property='og:video:secure_url']",
    ) {
        for el in doc.select(&sel) {
            if let Some(content) = el.value().attr("content") {
                let lower = content.to_ascii_lowercase();
                if lower.contains(".mp4")
                    || lower.contains(".m3u8")
                    || lower.contains(".webm")
                    || lower.contains(".m4v")
                    || lower.contains(".mpd")
                {
                    return Some(content.replace("\\/", "/"));
                }
            }
        }
    }

    // 3. Fallback: cari URL media di `postDownload(...)` / inline <script>
    let unescaped = html.replace("\\/", "/");
    media_url_regex()
        .find(&unescaped)
        .map(|m| m.as_str().to_string())
}

pub(crate) fn extract_gallery_urls(html: &str, absolutize: impl Fn(&str) -> String) -> Vec<String> {
    let doc = Html::parse_document(html);
    let mut seen = HashSet::new();
    let mut urls = Vec::new();

    // 1. Ambil gambar dari `.post-media-item img` (prioritaskan `data-src` lalu `src`).
    if let Ok(sel) = Selector::parse(".post-media-item img") {
        for el in doc.select(&sel) {
            let raw = el
                .value()
                .attr("data-src")
                .or_else(|| el.value().attr("src"))
                .unwrap_or_default();
            if raw.is_empty() || raw.contains("/thumb/") {
                continue;
            }
            let abs = absolutize(&raw.replace("\\/", "/"));
            if seen.insert(abs.clone()) {
                urls.push(abs);
            }
        }
    }

    // 2. Fallback: scan regex untuk URL penuh `/files/src/*.jpg|png|webp|gif`
    if urls.is_empty() {
        let unescaped = html.replace("\\/", "/");
        for m in image_src_regex().find_iter(&unescaped) {
            let abs = absolutize(m.as_str());
            if seen.insert(abs.clone()) {
                urls.push(abs);
            }
        }
    }

    urls
}

/// Mengambil kartu feed dari satu URL halaman memakai konfigurasi selector `HtmlExtractorConfig`
/// beserta header sesi opsional (User-Agent, Referer, Cookie).
pub(crate) async fn fetch_cards_url(
    client: &Client,
    page_url: &str,
    config: &HtmlExtractorConfig,
    headers: Option<&HashMap<String, String>>,
) -> AppResult<Vec<FeedItem>> {
    let referer = format!("{}/", origin_from_url(page_url));
    let req = client
        .get(page_url)
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .header("Accept-Language", "en-US,en;q=0.9,id;q=0.8");
    let resp = apply_safe_headers(req, headers, &referer).send().await?;

    let status = resp.status();
    let html = resp.text().await?;
    if !status.is_success() {
        eprintln!("[HtmlExtractor] fetch_cards_url -> HTTP {status} ({page_url})");
        return Err(AppError::ResolveFailed(format!(
            "HTTP {status} saat mengambil {page_url}"
        )));
    }

    let base_origin = origin_from_url(page_url);
    let mut items = parse_feed_cards(&html, config, |raw| absolutize_with_base(&base_origin, raw));
    for item in &mut items {
        let detail_path = config.detail_path_template.replace("{id}", &item.id);
        item.detail_url = Some(absolutize_with_base(&base_origin, &detail_path));
        item.source_url = Some(page_url.to_string());
    }
    eprintln!(
        "[HtmlExtractor] fetch_cards_url -> HTTP {status}, {} post ditemukan ({page_url})",
        items.len()
    );
    Ok(items)
}

/// Melakukan resolve URL detail item secara langsung lewat `reqwest` (dipakai oleh `HtmlExtractor`
/// dan fallback `BridgeExtractor` bila extension sedang tidak terhubung).
pub(crate) async fn resolve_detail_url(
    client: &Client,
    detail_url: &str,
    item: &FeedItem,
    headers: Option<&HashMap<String, String>>,
) -> AppResult<FeedItem> {
    let mut resolved = item.clone();
    let base_origin = origin_from_url(detail_url);
    let fallback_referer = item.source_url.as_deref().unwrap_or(&base_origin);

    let req = client
        .get(detail_url)
        .header(
            "Accept",
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .header("Accept-Language", "en-US,en;q=0.9,id;q=0.8");
    let html = apply_safe_headers(req, headers, fallback_referer)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;

    match resolved.media_kind {
        MediaKind::Video => {
            let raw_media = extract_media_url(&html).ok_or_else(|| {
                AppError::ResolveFailed(format!(
                    "URL media video tidak ditemukan pada {detail_url}"
                ))
            })?;
            resolved.video_url = absolutize_with_base(&base_origin, &raw_media);
        }
        MediaKind::Gallery => {
            let imgs = extract_gallery_urls(&html, |raw| absolutize_with_base(&base_origin, raw));
            if imgs.is_empty() {
                return Err(AppError::ResolveFailed(format!(
                    "URL gambar galeri tidak ditemukan pada {detail_url}"
                )));
            }
            resolved.media_count = Some(imgs.len() as u32);
            resolved.image_urls = imgs;
        }
    }

    let mut merged = headers.cloned().unwrap_or_default();
    merged
        .entry("Referer".to_string())
        .or_insert_with(|| detail_url.to_string());
    merged
        .entry("User-Agent".to_string())
        .or_insert_with(|| DEFAULT_USER_AGENT.to_string());
    resolved.headers = Some(merged);
    if resolved.detail_url.is_none() {
        resolved.detail_url = Some(detail_url.to_string());
    }
    Ok(resolved)
}

impl WebExtractor for HtmlExtractor {
    fn fetch_feed_page<'a>(&'a self, client: &'a Client, page: u32) -> BoxFuture<'a, AppResult<Vec<FeedItem>>> {
        let page_url = if page <= 1 {
            format!("{}/", self.config.base_url)
        } else {
            let path = self.config.page_path_template.replace("{page}", &page.to_string());
            self.absolutize(&path)
        };
        let referer = format!("{}/", self.config.base_url);
        let ua = self.config.user_agent.clone();

        Box::pin(async move {
            let resp = client
                .get(&page_url)
                .header("User-Agent", ua)
                .header("Referer", referer)
                .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
                .header("Accept-Language", "en-US,en;q=0.9,id;q=0.8")
                .send()
                .await?;

            let status = resp.status();
            let html = resp.text().await?;
            if !status.is_success() {
                eprintln!("[HtmlExtractor] fetch_feed_page({page}) -> HTTP {status} ({page_url})");
                return Err(AppError::ResolveFailed(format!("HTTP {status} saat mengambil {page_url}")));
            }

            let items = parse_feed_cards(&html, &self.config, |raw| self.absolutize(raw));
            eprintln!("[HtmlExtractor] fetch_feed_page({page}) -> HTTP {status}, {} post ditemukan", items.len());
            Ok(items)
        })
    }

    fn resolve_video_url<'a>(&'a self, client: &'a Client, item: &'a FeedItem) -> BoxFuture<'a, AppResult<FeedItem>> {
        let detail_path = self.config.detail_path_template.replace("{id}", &item.id);
        let detail_url = self.absolutize(&detail_path);
        let ua = self.config.user_agent.clone();
        let mut resolved = item.clone();

        Box::pin(async move {
            if resolved.is_resolved() {
                if resolved.headers.is_none() {
                    resolved.headers = Some(self.default_headers(&detail_url));
                }
                return Ok(resolved);
            }

            let html = client
                .get(&detail_url)
                .header("User-Agent", &ua)
                .header("Referer", format!("{}/", self.config.base_url))
                .send()
                .await?
                .error_for_status()?
                .text()
                .await?;

            match resolved.media_kind {
                MediaKind::Video => {
                    let raw_media = extract_media_url(&html).ok_or_else(|| {
                        AppError::ResolveFailed(format!("URL .mp4/.m3u8 tidak ditemukan pada {detail_url}"))
                    })?;
                    resolved.video_url = self.absolutize(&raw_media);
                }
                MediaKind::Gallery => {
                    let imgs = extract_gallery_urls(&html, |raw| self.absolutize(raw));
                    if imgs.is_empty() {
                        return Err(AppError::ResolveFailed(format!(
                            "URL gambar galeri tidak ditemukan pada {detail_url}"
                        )));
                    }
                    resolved.media_count = Some(imgs.len() as u32);
                    resolved.image_urls = imgs;
                }
            }

            resolved.headers = Some(self.default_headers(&detail_url));
            Ok(resolved)
        })
    }
}

/// Implementasi mock untuk tahap prototipe sebelum ekstraktor web asli disambungkan.
#[derive(Default)]
pub struct MockExtractor;

impl WebExtractor for MockExtractor {
    fn fetch_feed_page<'a>(&'a self, _client: &'a Client, _page: u32) -> BoxFuture<'a, AppResult<Vec<FeedItem>>> {
        Box::pin(async move { Ok(Vec::new()) })
    }

    fn resolve_video_url<'a>(&'a self, _client: &'a Client, item: &'a FeedItem) -> BoxFuture<'a, AppResult<FeedItem>> {
        let mut resolved = item.clone();
        Box::pin(async move {
            if !resolved.is_resolved() && resolved.media_kind == MediaKind::Video {
                // Simulasi latency kecil resolve token URL.
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                resolved.video_url = match resolved.id.as_str() {
                    "vid-003" => "https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8".to_string(),
                    "vid-005" => "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4".to_string(),
                    _ => "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8".to_string(),
                };
            }
            Ok(resolved)
        })
    }
}
