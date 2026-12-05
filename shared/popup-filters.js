// shared/popup-filters.js
// Pure filtering, format normalization, sorting, and smart ZIP naming utilities
// shared by the OpenVDH Popup (current tab & all open tabs) and automated test suite.

import { buildSuggestedFilename, extractUrlExtension, getHostname, sanitizeFilename } from './media-utils.js';

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'bmp']);

/**
 * Returns a clean, canonical uppercase format key for any media item or gallery image
 * (e.g. MP4, HLS, DASH, WEBM, MP3, VTT, SRT, JPG, PNG, WEBP).
 */
export function normalizeMediaFormat(item, isImage = false) {
  if (!item) return isImage ? 'JPG' : 'MEDIA';
  if (isImage || item.category === 'image') {
    const rawExt = (item.ext || extractUrlExtension(item.url) || 'jpg').toLowerCase();
    const ext = IMAGE_EXTS.has(rawExt) ? rawExt : 'jpg';
    return ext === 'jpeg' ? 'JPG' : ext.toUpperCase();
  }
  const raw = String(item.format || item.ext || 'MEDIA')
    .toUpperCase()
    .replace(/\s*\(BLOB\)/i, '')
    .trim();
  if (raw === 'JPEG') return 'JPG';
  if (raw === 'M3U8' || raw === 'M3U') return 'HLS';
  if (raw === 'MPD') return 'DASH';
  return raw || 'MEDIA';
}

/**
 * Returns the display filename/name of a media item or gallery image for name filtering & sorting.
 */
export function getFilterDisplayName(item, isImage = false, fallbackPageTitle = '') {
  if (!item) return '';
  if (isImage || item.category === 'image') {
    return String(item.alt || item.pageTitle || extractUrlExtension(item.url) || item.url || '').trim();
  }
  if (item.category === 'subtitle' && item.subtitleLabel) {
    return `${item.subtitleLabel} ${item.pageTitle || ''}`.trim();
  }
  return buildSuggestedFilename({
    pageTitle: item.pageTitle || fallbackPageTitle,
    url: item.url,
    dispositionFilename: item.dispositionFilename,
    ext: item.type === 'hls' || item.type === 'dash' ? 'mp4' : (item.ext || 'mp4')
  });
}

/**
 * Collects format counts sorted by frequency descending: [[fmt, count], ...].
 */
export function collectFormatCounts(items, isImage = false) {
  const counts = new Map();
  for (const item of items || []) {
    const fmt = normalizeMediaFormat(item, isImage);
    counts.set(fmt, (counts.get(fmt) || 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Collects unique hostnames with counts sorted by frequency descending: [[host, count], ...].
 */
export function collectHostCounts(items) {
  const counts = new Map();
  for (const item of items || []) {
    const host = (item.hostname || getHostname(item.url) || '').toLowerCase();
    if (!host) continue;
    counts.set(host, (counts.get(host) || 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Filters and sorts media items (or gallery images) by category, name query (supports multiple
 * space-separated keywords), format, host, tabId, and minimum byte size.
 */
export function filterAndSortMedia(
  items,
  {
    category = 'all',
    query = '',
    format = 'all',
    host = 'all',
    tabId = 'all',
    minBytes = 0,
    sortBy = 'default',
    isImage = false,
    fallbackPageTitle = ''
  } = {}
) {
  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const fmtTarget = format && format !== 'all' ? String(format).toUpperCase() : '';
  const hostTarget = host && host !== 'all' ? String(host).toLowerCase() : '';
  const tabTarget = tabId !== undefined && tabId !== null && String(tabId) !== 'all' ? String(tabId) : '';
  const minSz = Number(minBytes) || 0;

  const filtered = (items || []).filter((item) => {
    if (!item) return false;

    if (!isImage && category && category !== 'all') {
      if (category === 'direct') {
        if (item.category !== 'video' && item.category !== 'audio') return false;
      } else if (item.category !== category) {
        return false;
      }
    }

    if (tabTarget && String(item.tabId ?? '') !== tabTarget) {
      return false;
    }

    if (fmtTarget && normalizeMediaFormat(item, isImage) !== fmtTarget) {
      return false;
    }

    const itemHost = (item.hostname || getHostname(item.url) || '').toLowerCase();
    if (hostTarget && itemHost !== hostTarget) {
      return false;
    }

    if (!isImage && minSz > 0) {
      // Keep adaptive HLS/DASH streams (their total size isn't known before manifest parsing)
      // unless explicitly filtering direct files, or require size >= minSz for direct files
      const isStream = item.category === 'stream';
      const sz = Number(item.size) || 0;
      if (!isStream && sz < minSz) return false;
    }

    if (tokens.length > 0) {
      const displayName = getFilterDisplayName(item, isImage, fallbackPageTitle);
      const hay = [
        displayName,
        item.pageTitle || '',
        item.tabTitle || '',
        item.alt || '',
        item.subtitleLabel || '',
        itemHost,
        normalizeMediaFormat(item, isImage),
        item.url || ''
      ]
        .join(' ')
        .toLowerCase();

      for (const tok of tokens) {
        if (!hay.includes(tok)) return false;
      }
    }

    return true;
  });

  if (sortBy === 'default') return filtered;

  const sorted = filtered.slice();
  if (sortBy === 'name_asc') {
    sorted.sort((a, b) =>
      getFilterDisplayName(a, isImage, fallbackPageTitle).localeCompare(
        getFilterDisplayName(b, isImage, fallbackPageTitle),
        undefined,
        { numeric: true, sensitivity: 'base' }
      )
    );
  } else if (sortBy === 'name_desc') {
    sorted.sort((a, b) =>
      getFilterDisplayName(b, isImage, fallbackPageTitle).localeCompare(
        getFilterDisplayName(a, isImage, fallbackPageTitle),
        undefined,
        { numeric: true, sensitivity: 'base' }
      )
    );
  } else if (sortBy === 'size_desc') {
    sorted.sort((a, b) => {
      const aVal = isImage ? (a.width || 0) * (a.height || 0) : (Number(a.size) || 0);
      const bVal = isImage ? (b.width || 0) * (b.height || 0) : (Number(b.size) || 0);
      return bVal - aVal;
    });
  } else if (sortBy === 'format') {
    sorted.sort((a, b) => {
      const fa = normalizeMediaFormat(a, isImage);
      const fb = normalizeMediaFormat(b, isImage);
      if (fa !== fb) return fa.localeCompare(fb);
      return getFilterDisplayName(a, isImage, fallbackPageTitle).localeCompare(
        getFilterDisplayName(b, isImage, fallbackPageTitle),
        undefined,
        { numeric: true, sensitivity: 'base' }
      );
    });
  }
  return sorted;
}

/**
 * Generates a descriptive ZIP filename reflecting the active user filters
 * (e.g. "OpenVDH_Zero no Tsukaima_MP4.zip").
 */
export function buildFilteredZipFilename({
  scope = 'all',
  pageTitle = '',
  query = '',
  format = 'all',
  host = 'all',
  isGallery = false
} = {}) {
  const parts = [isGallery ? 'OpenVDH_Galeria' : 'OpenVDH'];
  const cleanQuery = String(query || '').trim();
  if (cleanQuery) {
    parts.push(cleanQuery.slice(0, 42));
  } else if (host && host !== 'all') {
    parts.push(host);
  } else if (scope === 'all') {
    parts.push('Abas_Abertas');
  } else if (pageTitle) {
    parts.push(pageTitle.slice(0, 42));
  } else {
    parts.push('Lote');
  }
  if (format && format !== 'all') {
    parts.push(String(format).toUpperCase());
  }
  return sanitizeFilename(parts.join('_'), 'zip');
}
