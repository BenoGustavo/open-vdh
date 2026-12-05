// shared/page-crawler.js
// Multi-page HTML media extractor with player-iframe discovery, Base64 URL decoding,
// JSON-escaped script scanning, and smart stream quality selection (zero external deps).

import { classifyMedia, extractUrlExtension, getHostname } from './media-utils.js';

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp']);

// Matches direct & JSON-escaped media URLs embedded in HTML/inline player configs
const EMBEDDED_MEDIA_URL_REGEX = /https?(?::\\\/\\\/|:\/\/)(?:\\\/|[^"'`\s<>\\)])+?\.(?:m3u8|mpd|mp4|m4v|webm|mkv|mov|mp3|m4a|ogg|wav|flac|vtt|srt)(?:\?(?:\\u0026|\\\/|[^"'`\s<>\\)])*)?/gi;

// Matches progressive GoogleVideo / Blogger videoplayback URLs (extensionless MP4s inside player JS/JSON)
const GOOGLEVIDEO_URL_REGEX = /https?(?::\\\/\\\/|:\/\/)[^"'`\s<>\\)]*?googlevideo\.com(?:\\\/|\/)videoplayback(?:\?(?:\\u0026|\\\/|[^"'`\s<>\\)])+)*/gi;

// Matches Blogger video.g player embed URLs
const BLOGGER_EMBED_REGEX = /https?(?::\\\/\\\/|:\/\/)(?:www\.)?blogger\.com(?:\\\/|\/)video\.g\?(?:\\u0026|\\\/|[^"'`\s<>\\)])+/gi;

// Matches common Base64-encoded http(s):// URLs ("aHR0c" = "http") inside player scripts/data-attrs
const BASE64_HTTP_REGEX = /aHR0c[A-Za-z0-9+/_=-]{16,800}/g;

// Known non-video/ad/tracking iframe hosts to skip during recursive iframe crawling
const IGNORED_IFRAME_HOST_REGEX = /(?:doubleclick\.net|googlesyndication\.com|googletagmanager\.com|google-analytics\.com|facebook\.com|connect\.facebook\.net|platform\.twitter\.com|disqus\.com|recaptcha|hcaptcha|challenges\.cloudflare\.com|adservice\.|popads|exoclick|juicyads|trafficjunky|propellerads|chatango|discord\.com\/widget)/i;

/**
 * Detects URLs that look like disguised HTML player/proxy routes ending in .mp4
 * (e.g. /<base64_blogspot_url>/6/bg.mp4?p=2&q=<base64_title>&nocache...)
 * so crawlers treat them as player iframes to unwrap/probe rather than trusting them blindly.
 */
export function isLikelyDisguisedPlayerUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    // Base64-encoded http(s) URL embedded directly inside the path before a fake .mp4 leaf
    if (/\/aHR0c[A-Za-z0-9+/_=-]{16,}\//i.test(u.pathname)) return true;
    // Common anime/blogger proxy player route naming (bg.mp4?p=..., player.mp4?..., embed/...mp4)
    if (/(?:^|\/)(?:bg|player|embed|iframe)\.mp4$/i.test(u.pathname) && u.searchParams.has('p')) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Pure-regex HTML/JS extractor (works in Service Workers without DOMParser!)
 * used to unwrap HTML player wrapper pages into real video/stream/iframe URLs.
 */
export function extractCandidateUrlsFromHtmlText(htmlText, baseUrl = '') {
  const mediaUrls = [];
  const iframeUrls = [];
  const seenMedia = new Set();
  const seenIframe = new Set();
  const text = String(htmlText || '');

  const addMedia = (raw) => {
    const abs = resolveAbs(raw, baseUrl);
    if (!abs || abs === baseUrl || seenMedia.has(abs)) return;
    if (isLikelyDisguisedPlayerUrl(abs)) {
      addIframe(abs);
      return;
    }
    const c = classifyMedia({ url: abs });
    if (!c) return;
    seenMedia.add(abs);
    mediaUrls.push({ url: abs, classified: c });
  };

  const addIframe = (raw) => {
    const abs = resolveAbs(raw, baseUrl);
    if (!abs || abs === baseUrl || seenIframe.has(abs)) return;
    if (IGNORED_IFRAME_HOST_REGEX.test(abs)) return;
    seenIframe.add(abs);
    iframeUrls.push(abs);
  };

  // 1. Progressive GoogleVideo / Blogger videoplayback URLs (highest priority in player wrappers!)
  let m;
  GOOGLEVIDEO_URL_REGEX.lastIndex = 0;
  let count = 0;
  while ((m = GOOGLEVIDEO_URL_REGEX.exec(text)) !== null && count < 40) {
    count++;
    addMedia(m[0]);
  }

  // 2. Direct / escaped media URLs (.m3u8, .mpd, .mp4, etc.)
  EMBEDDED_MEDIA_URL_REGEX.lastIndex = 0;
  count = 0;
  while ((m = EMBEDDED_MEDIA_URL_REGEX.exec(text)) !== null && count < 120) {
    count++;
    addMedia(m[0]);
  }

  // 3. Blogger video.g embeds
  BLOGGER_EMBED_REGEX.lastIndex = 0;
  count = 0;
  while ((m = BLOGGER_EMBED_REGEX.exec(text)) !== null && count < 15) {
    count++;
    addIframe(m[0]);
  }

  // 4. <iframe src="..."> tags
  const iframeTagRe = /<iframe\b[^>]*?\b(?:src|data-src|data-lazy-src|data-litespeed-src)\s*=\s*["']([^"']+)["']/gi;
  count = 0;
  while ((m = iframeTagRe.exec(text)) !== null && count < 20) {
    count++;
    addIframe(m[1]);
  }

  // 5. Base64-encoded http(s) URLs
  BASE64_HTTP_REGEX.lastIndex = 0;
  count = 0;
  while ((m = BASE64_HTTP_REGEX.exec(text)) !== null && count < 30) {
    count++;
    const decoded = tryDecodeBase64Url(m[0]);
    if (!decoded) continue;
    addMedia(decoded);
    if (!seenMedia.has(decoded) && /(?:player|embed|video|stream|watch|blogger|googlevideo|blogspot)/i.test(decoded)) {
      addIframe(decoded);
    }
  }

  return { mediaUrls, iframeUrls };
}

function resolveAbs(raw, baseUrl) {
  if (!raw || typeof raw !== 'string') return '';
  let cleaned = raw
    .trim()
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/gi, '&')
    .replace(/^["']|["']$/g, '');
  if (!cleaned || cleaned.startsWith('data:') || cleaned.startsWith('blob:') || cleaned.startsWith('javascript:')) {
    return '';
  }
  try {
    const resolved = new URL(cleaned, baseUrl).href;
    return /^https?:\/\//i.test(resolved) ? resolved : '';
  } catch {
    return '';
  }
}

function parseBestSrcset(srcset) {
  if (!srcset) return '';
  let bestUrl = '';
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const u = tokens[0];
    if (!u) continue;
    let score = 1;
    if (tokens[1]) {
      const m = /^(\d+(?:\.\d+)?)(w|x)$/i.exec(tokens[1]);
      if (m) score = m[2].toLowerCase() === 'w' ? Number(m[1]) : Number(m[1]) * 1000;
    }
    if (score > bestScore) {
      bestScore = score;
      bestUrl = u;
    }
  }
  return bestUrl;
}

function tryDecodeBase64Url(token) {
  try {
    const normalized = token.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = atob(normalized + pad).trim();
    if (/^https?:\/\/[^\s"'<>]{8,}$/i.test(decoded)) {
      return decoded;
    }
  } catch {
    // Not valid base64
  }
  return '';
}

/**
 * Picks the best matching variant from a sorted HLS variants or DASH videoTracks array.
 * @param {Array} variants
 * @param {'best'|'1080'|'720'|'480'|'360'|'lowest'} preferred
 */
export function pickBestVariant(variants, preferred = 'best') {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  if (preferred === 'best') return variants[0];
  if (preferred === 'lowest') return variants[variants.length - 1];

  const targetHeight = Number(preferred);
  if (!Number.isFinite(targetHeight) || targetHeight <= 0) return variants[0];

  const within = variants.filter((v) => (v.resolution?.height || 0) > 0 && v.resolution.height <= targetHeight);
  if (within.length > 0) return within[0];

  return variants.reduce((best, cur) => {
    const bDiff = Math.abs((best.resolution?.height || 0) - targetHeight);
    const cDiff = Math.abs((cur.resolution?.height || 0) - targetHeight);
    return cDiff < bDiff ? cur : best;
  }, variants[0]);
}

/**
 * Parses an HTML document string and extracts all discoverable videos, HLS/DASH streams,
 * audio files, subtitles, images, AND candidate embedded player iframe URLs for recursive crawling.
 */
export function extractMediaFromHtml(
  htmlText,
  pageUrl,
  { includeImages = true, refererUrl = '', overridePageTitle = '', overridePageUrl = '' } = {}
) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlText || '', 'text/html');

  const extractedTitle = (
    doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
    doc.querySelector('title')?.textContent ||
    getHostname(pageUrl) ||
    'pagina'
  ).trim();

  const pageTitle = overridePageTitle || extractedTitle;
  const canonicalPageUrl = overridePageUrl || pageUrl;
  const effectiveReferer = refererUrl || pageUrl;

  const ogImg = resolveAbs(
    doc.querySelector('meta[property="og:image"]')?.getAttribute('content') ||
    doc.querySelector('meta[name="twitter:image"]')?.getAttribute('content') ||
    '',
    pageUrl
  );

  const items = [];
  const iframeUrls = [];
  const seen = new Set();
  const seenIframes = new Set();

  const pushMedia = (rawUrl, extra = {}) => {
    const url = resolveAbs(rawUrl, pageUrl);
    if (!url || seen.has(url)) return;
    const classified =
      classifyMedia({ url, contentType: extra.contentType || '' }) ||
      (extra.fallbackMime ? classifyMedia({ url, contentType: extra.fallbackMime }) : null);
    if (!classified) return;
    seen.add(url);
    items.push({
      id: `b_${items.length}_${Math.abs(url.length * 31)}`,
      ...classified,
      url,
      pageTitle,
      pageUrl: canonicalPageUrl,
      referer: effectiveReferer,
      documentUrl: pageUrl,
      origin: '',
      hostname: getHostname(url),
      thumbnail: extra.thumbnail || ogImg || '',
      subtitleLabel: extra.subtitleLabel || '',
      source: extra.source || 'html'
    });
  };

  const pushIframe = (rawUrl) => {
    const url = resolveAbs(rawUrl, pageUrl);
    if (!url || url === pageUrl || seenIframes.has(url)) return;
    if (IGNORED_IFRAME_HOST_REGEX.test(url)) return;
    seenIframes.add(url);
    iframeUrls.push(url);
  };

  const pushImage = (rawUrl, extra = {}) => {
    if (!includeImages) return;
    const url = resolveAbs(rawUrl, pageUrl);
    if (!url || seen.has(url)) return;
    const ext = extractUrlExtension(url);
    if (ext === 'svg' || ext === 'ico') return;
    if (/favicon|logo|sprite|icon|avatar|emoji|pixel|tracker/i.test(url) && !extra.force) return;
    const resolvedExt = IMAGE_EXTENSIONS.has(ext) ? ext : 'jpg';
    seen.add(url);
    items.push({
      id: `img_${items.length}_${url.length}`,
      category: 'image',
      type: 'image',
      format: resolvedExt.toUpperCase(),
      ext: resolvedExt,
      mime: `image/${resolvedExt === 'jpg' ? 'jpeg' : resolvedExt}`,
      url,
      pageTitle,
      pageUrl: canonicalPageUrl,
      referer: effectiveReferer,
      origin: '',
      hostname: getHostname(url),
      thumbnail: url,
      alt: extra.alt || '',
      width: extra.width || null,
      height: extra.height || null,
      source: 'html'
    });
  };

  // 1. Collect candidate player <iframe> elements FIRST so Step 6 regex never mistakes
  //    an <iframe src=".../bg.mp4?..."> player wrapper for a downloadable MP4 file!
  for (const iframe of doc.querySelectorAll('iframe')) {
    for (const attr of ['src', 'data-src', 'data-lazy-src', 'data-litespeed-src', 'data-embed', 'data-url']) {
      const val = iframe.getAttribute(attr);
      if (val) pushIframe(val);
    }
  }

  // 2. <video>, <audio>, <source>, <track>
  for (const video of doc.querySelectorAll('video')) {
    const poster = resolveAbs(video.getAttribute('poster') || '', pageUrl);
    if (video.getAttribute('src')) pushMedia(video.getAttribute('src'), { fallbackMime: 'video/mp4', thumbnail: poster, source: 'video-tag' });
    for (const s of video.querySelectorAll('source')) {
      if (s.getAttribute('src')) {
        pushMedia(s.getAttribute('src'), { contentType: s.getAttribute('type') || '', fallbackMime: 'video/mp4', thumbnail: poster, source: 'video-tag' });
      }
    }
    for (const tr of video.querySelectorAll('track')) {
      if (tr.getAttribute('src')) {
        pushMedia(tr.getAttribute('src'), {
          fallbackMime: 'text/vtt',
          subtitleLabel: tr.getAttribute('label') || tr.getAttribute('srclang') || ''
        });
      }
    }
  }

  for (const audio of doc.querySelectorAll('audio')) {
    if (audio.getAttribute('src')) pushMedia(audio.getAttribute('src'), { fallbackMime: 'audio/mpeg', source: 'video-tag' });
    for (const s of audio.querySelectorAll('source')) {
      if (s.getAttribute('src')) {
        pushMedia(s.getAttribute('src'), { contentType: s.getAttribute('type') || '', fallbackMime: 'audio/mpeg', source: 'video-tag' });
      }
    }
  }

  // Also inspect common anime/video player server switcher buttons (data-video / data-iframe / data-embed / data-src)
  for (const el of doc.querySelectorAll('[data-video], [data-embed], [data-iframe], [data-player], [data-url]')) {
    if (el.tagName === 'IFRAME' || el.tagName === 'IMG') continue;
    for (const attr of ['data-video', 'data-embed', 'data-iframe', 'data-player', 'data-url']) {
      const val = el.getAttribute(attr);
      if (!val) continue;
      if (/^https?:\/\//i.test(val.trim()) || val.trim().startsWith('/')) {
        const resolved = resolveAbs(val, pageUrl);
        if (resolved && !seenIframes.has(resolved) && !isLikelyDisguisedPlayerUrl(resolved)) {
          pushMedia(resolved, { source: 'data-attr' });
        }
        if (resolved && !seen.has(resolved)) pushIframe(resolved);
      } else if (val.trim().startsWith('aHR0c')) {
        const decoded = tryDecodeBase64Url(val.trim());
        if (decoded) {
          if (!seenIframes.has(decoded) && !isLikelyDisguisedPlayerUrl(decoded)) {
            pushMedia(decoded, { source: 'base64' });
          }
          if (!seen.has(decoded)) pushIframe(decoded);
        }
      }
    }
  }

  // 3. OpenGraph / Twitter meta tags
  for (const sel of [
    'meta[property="og:video"]',
    'meta[property="og:video:url"]',
    'meta[property="og:video:secure_url"]',
    'meta[name="twitter:player:stream"]'
  ]) {
    for (const m of doc.querySelectorAll(sel)) {
      pushMedia(m.getAttribute('content') || '');
    }
  }

  // 4. JSON-LD VideoObject / AudioObject
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent || '');
      const nodes = Array.isArray(data) ? data : (data['@graph'] || [data]);
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue;
        const t = String(node['@type'] || '').toLowerCase();
        const thumb = Array.isArray(node.thumbnailUrl) ? node.thumbnailUrl[0] : (node.thumbnailUrl || '');
        if (t.includes('video')) {
          if (node.contentUrl) pushMedia(String(node.contentUrl), { thumbnail: resolveAbs(String(thumb), pageUrl) });
          if (node.embedUrl) pushIframe(String(node.embedUrl));
        } else if (t.includes('audio') && node.contentUrl) {
          pushMedia(String(node.contentUrl), { fallbackMime: 'audio/mpeg' });
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }

  // 5. Direct links (<a href>)
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || '';
    const abs = resolveAbs(href, pageUrl);
    if (!abs) continue;
    const ext = extractUrlExtension(abs);
    if (IMAGE_EXTENSIONS.has(ext)) {
      pushImage(abs, { alt: (a.textContent || '').trim().slice(0, 60), force: true });
    } else if (ext) {
      pushMedia(abs);
    }
  }

  // 6. Embedded URLs inside inline JS / JSON configs (handles escaped https:\/\/..., skips iframe wrappers!)
  let match;
  GOOGLEVIDEO_URL_REGEX.lastIndex = 0;
  let gvMatches = 0;
  while ((match = GOOGLEVIDEO_URL_REGEX.exec(htmlText || '')) !== null && gvMatches < 40) {
    gvMatches++;
    pushMedia(match[0], { source: 'script' });
  }

  BLOGGER_EMBED_REGEX.lastIndex = 0;
  let bgMatches = 0;
  while ((match = BLOGGER_EMBED_REGEX.exec(htmlText || '')) !== null && bgMatches < 15) {
    bgMatches++;
    pushIframe(match[0]);
  }

  EMBEDDED_MEDIA_URL_REGEX.lastIndex = 0;
  let scannedMatches = 0;
  while ((match = EMBEDDED_MEDIA_URL_REGEX.exec(htmlText || '')) !== null && scannedMatches < 250) {
    scannedMatches++;
    const abs = resolveAbs(match[0], pageUrl);
    if (!abs) continue;
    // Never blindly classify an <iframe src> or disguised player route (e.g. .../6/bg.mp4?p=2) as an MP4!
    if (seenIframes.has(abs) || isLikelyDisguisedPlayerUrl(abs)) {
      pushIframe(abs);
      continue;
    }
    pushMedia(abs, { source: 'script' });
  }

  // 7. Base64-encoded http(s):// video or player embed URLs inside scripts/HTML
  BASE64_HTTP_REGEX.lastIndex = 0;
  let b64Count = 0;
  while ((match = BASE64_HTTP_REGEX.exec(htmlText || '')) !== null && b64Count < 40) {
    b64Count++;
    const decoded = tryDecodeBase64Url(match[0]);
    if (!decoded) continue;
    if (seenIframes.has(decoded) || isLikelyDisguisedPlayerUrl(decoded)) {
      pushIframe(decoded);
      continue;
    }
    pushMedia(decoded, { source: 'base64' });
    if (!seen.has(decoded) && /(?:player|embed|video|stream|watch|animes|blogger|blogspot)/i.test(decoded)) {
      pushIframe(decoded);
    }
  }

  // 8. <img> & <picture> gallery images
  if (includeImages) {
    let imgCount = 0;
    for (const img of doc.querySelectorAll('img')) {
      const w = Number(img.getAttribute('width')) || null;
      const h = Number(img.getAttribute('height')) || null;
      if (w && h && w < 120 && h < 120) continue;
      const best =
        parseBestSrcset(img.getAttribute('srcset')) ||
        img.getAttribute('data-original') ||
        img.getAttribute('data-src') ||
        img.getAttribute('data-lazy-src') ||
        img.getAttribute('src') ||
        '';
      if (best) {
        pushImage(best, { alt: (img.getAttribute('alt') || '').trim().slice(0, 60), width: w, height: h });
        if (++imgCount >= 80) break;
      }
    }
  }

  return {
    pageUrl: canonicalPageUrl,
    pageTitle,
    thumbnail: ogImg,
    items,
    iframeUrls: iframeUrls.slice(0, 8)
  };
}

/**
 * Parses a multi-line textarea of URLs into clean deduplicated http(s) URLs.
 */
export function parseUrlBatchInput(text) {
  if (!text || typeof text !== 'string') return [];
  const seen = new Set();
  const urls = [];
  for (const rawLine of text.split(/[\r\n\s]+/)) {
    const line = rawLine.trim();
    if (!line || !/^https?:\/\//i.test(line)) continue;
    try {
      const normalized = new URL(line).href;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        urls.push(normalized);
      }
    } catch {
      // skip invalid URLs
    }
  }
  return urls;
}
