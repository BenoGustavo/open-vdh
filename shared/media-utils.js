// shared/media-utils.js
// Pure utilities for media classification, metadata parsing, filenames, and CLI command generation.

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mkv', 'mov', 'ogv', 'flv', '3gp', 'avi', 'wmv'
]);

const AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba'
]);

const HLS_EXTENSIONS = new Set(['m3u8', 'm3u']);
const DASH_EXTENSIONS = new Set(['mpd']);
const SUBTITLE_EXTENSIONS = new Set(['vtt', 'srt', 'ass', 'ssa', 'ttml', 'dfxp']);

const SUBTITLE_MIME_TYPES = new Set([
  'text/vtt',
  'application/x-subrip',
  'text/srt',
  'application/ttml+xml'
]);

// Segment extensions that normally belong to adaptive streams (HLS/DASH chunks)
const SEGMENT_EXTENSIONS = new Set(['m4s', 'm4f', 'cmfv', 'cmfa', 'cmft', 'ts', 'm2ts']);

const HLS_MIME_TYPES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
  'vnd.apple.mpegurl'
]);

const DASH_MIME_TYPES = new Set([
  'application/dash+xml'
]);

const MIME_TO_EXT = {
  'video/mp4': 'mp4',
  'video/x-m4v': 'm4v',
  'video/webm': 'webm',
  'video/x-matroska': 'mkv',
  'video/quicktime': 'mov',
  'video/ogg': 'ogv',
  'video/x-flv': 'flv',
  'video/3gpp': '3gp',
  'video/mp2t': 'ts',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/webm': 'weba',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
  'application/vnd.apple.mpegurl': 'm3u8',
  'application/x-mpegurl': 'm3u8',
  'audio/mpegurl': 'm3u8',
  'audio/x-mpegurl': 'm3u8',
  'application/dash+xml': 'mpd'
};

const RESERVED_WINDOWS_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
]);

const MIN_DIRECT_MEDIA_BYTES = 10 * 1024; // 10 KB — filters out probe/init chunks
const MIN_STANDALONE_TS_BYTES = 5 * 1024 * 1024; // 5 MB — only treat .ts as direct video if large standalone file

/**
 * Normalizes a Content-Type header value by stripping parameters (e.g. "; codecs=...").
 */
export function normalizeMimeType(contentType) {
  if (!contentType || typeof contentType !== 'string') return '';
  return contentType.split(';')[0].trim().toLowerCase();
}

/**
 * Extracts total byte length from an HTTP Content-Range header.
 * Example: "bytes 0-65535/52428800" -> 52428800
 */
export function parseContentRangeTotal(contentRange) {
  if (!contentRange || typeof contentRange !== 'string') return null;
  const match = /\/(\d+)\s*$/.exec(contentRange.trim());
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * Extracts filename from Content-Disposition header (supports filename* RFC 5987 and filename).
 */
export function parseContentDispositionFilename(header) {
  if (!header || typeof header !== 'string') return null;

  // Prefer RFC 5987 filename*=UTF-8''...
  const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (extMatch) {
    try {
      const decoded = decodeURIComponent(extMatch[1].trim().replace(/^["']|["']$/g, ''));
      if (decoded) return decoded;
    } catch {
      // Fallback below
    }
  }

  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch && quotedMatch[1].trim()) {
    return quotedMatch[1].trim();
  }

  const bareMatch = /filename\s*=\s*([^;\s]+)/i.exec(header);
  if (bareMatch && bareMatch[1].trim()) {
    return bareMatch[1].trim().replace(/^["']|["']$/g, '');
  }

  return null;
}

/**
 * Extracts the lowercased file extension from a URL pathname (without leading dot).
 */
export function extractUrlExtension(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || '';
    const lastSegment = pathname.split('/').pop() || '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex <= 0 || dotIndex === lastSegment.length - 1) return '';
    const ext = lastSegment.slice(dotIndex + 1).toLowerCase();
    return /^[a-z0-9]{2,5}$/.test(ext) ? ext : '';
  } catch {
    return '';
  }
}

/**
 * Extracts a clean basename (without extension) from a URL path.
 */
export function extractUrlBasename(url) {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments.pop() || parsed.hostname || 'media';
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      // keep raw
    }
    return decoded.replace(/\.[a-z0-9]{2,5}$/i, '') || parsed.hostname || 'media';
  } catch {
    return 'media';
  }
}

/**
 * Detects whether a URL looks like a fragmented DASH/MSE chunk (e.g. init.mp4 or range chunks).
 */
function isLikelyStreamChunkUrl(url, ext) {
  if (ext === 'm4s' || ext === 'm4f' || ext === 'cmfv' || ext === 'cmfa' || ext === 'cmft') {
    return true;
  }
  try {
    const parsed = new URL(url);
    const lowerPath = parsed.pathname.toLowerCase();
    const lastSeg = lowerPath.split('/').pop() || '';
    // Common fMP4 initialization / numbered segment patterns
    if (/^(init|segment|chunk|frag|seg)[-_]?\d*\.(mp4|m4v|m4a)$/i.test(lastSeg)) {
      return true;
    }
    // Chunked range streaming endpoints (YouTube DASH/MSE chunks have range= or sq=;
    // keep progressive standalone Blogger/GoogleVideo videoplayback MP4s!)
    if (
      parsed.hostname.endsWith('googlevideo.com') &&
      parsed.pathname.includes('/videoplayback') &&
      (parsed.searchParams.has('range') || parsed.searchParams.has('sq'))
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Classifies an HTTP response or DOM media URL into a structured media descriptor,
 * or returns null if it should be ignored.
 */
export function classifyMedia({
  url,
  contentType = '',
  contentLength = null,
  contentRange = '',
  contentDisposition = ''
}) {
  if (!url || typeof url !== 'string') return null;

  // Only inspect http(s) media
  if (!/^https?:\/\//i.test(url)) return null;

  const mime = normalizeMimeType(contentType);
  const ext = extractUrlExtension(url);
  const rangeTotal = parseContentRangeTotal(contentRange);
  const parsedLength =
    contentLength !== null && contentLength !== '' && Number.isFinite(Number(contentLength))
      ? Number(contentLength)
      : null;
  const size = rangeTotal ?? (parsedLength && parsedLength > 0 ? parsedLength : null);
  const dispositionFilename = parseContentDispositionFilename(contentDisposition);

  // 1. HLS playlists (.m3u8 in path, query param, or HLS MIME)
  const hasHlsPattern = HLS_EXTENSIONS.has(ext) || /\.m3u8(?:[/?&#]|$)/i.test(url);
  if (HLS_MIME_TYPES.has(mime) || hasHlsPattern) {
    // Avoid mistaking plain text/html error pages with .m3u8 in query/path
    if (mime.startsWith('text/html') || mime.startsWith('image/')) return null;
    return {
      category: 'stream',
      type: 'hls',
      format: 'HLS',
      ext: 'm3u8',
      mime: mime || 'application/vnd.apple.mpegurl',
      size,
      dispositionFilename
    };
  }

  // 2. DASH manifests (.mpd in path, query param, or DASH MIME)
  const hasDashPattern = DASH_EXTENSIONS.has(ext) || /\.mpd(?:[/?&#]|$)/i.test(url);
  if (DASH_MIME_TYPES.has(mime) || hasDashPattern) {
    if (mime.startsWith('text/html') || mime.startsWith('image/')) return null;
    return {
      category: 'stream',
      type: 'dash',
      format: 'DASH',
      ext: 'mpd',
      mime: mime || 'application/dash+xml',
      size,
      dispositionFilename
    };
  }

  // 2b. Subtitles (.vtt, .srt, .ttml)
  if (SUBTITLE_MIME_TYPES.has(mime) || SUBTITLE_EXTENSIONS.has(ext)) {
    if (mime.startsWith('text/html') || mime.startsWith('image/')) return null;
    const subExt = SUBTITLE_EXTENSIONS.has(ext) ? ext : (mime === 'text/vtt' ? 'vtt' : 'srt');
    return {
      category: 'subtitle',
      type: 'subtitle',
      format: subExt.toUpperCase(),
      ext: subExt,
      mime: mime || 'text/vtt',
      size,
      dispositionFilename
    };
  }

  // Ignore known segmented stream chunks (.m4s, .ts chunks, init.mp4, etc.)
  if (isLikelyStreamChunkUrl(url, ext)) {
    return null;
  }

  // Handle MPEG-TS carefully: ignore HLS .ts segments unless huge standalone file
  if (ext === 'ts' || ext === 'm2ts' || mime === 'video/mp2t') {
    if (!size || size < MIN_STANDALONE_TS_BYTES) {
      return null;
    }
    return {
      category: 'video',
      type: 'direct',
      format: 'TS',
      ext: 'ts',
      mime: mime || 'video/mp2t',
      size,
      dispositionFilename
    };
  }

  // Ignore non-media MIME types even if URL path looks weird
  if (
    mime &&
    !mime.startsWith('video/') &&
    !mime.startsWith('audio/') &&
    mime !== 'application/octet-stream' &&
    mime !== 'binary/octet-stream'
  ) {
    return null;
  }

  // 3. Direct Video (also recognizes extensionless progressive GoogleVideo / Blogger videoplayback MP4s!)
  const isVideoMime = mime.startsWith('video/');
  const isVideoExt = VIDEO_EXTENSIONS.has(ext);
  let isProgressiveGoogleVideo = false;
  if (!isVideoMime && !isVideoExt && (!mime || mime.includes('octet-stream'))) {
    try {
      const parsed = new URL(url);
      if (
        parsed.hostname.endsWith('googlevideo.com') &&
        parsed.pathname.includes('/videoplayback') &&
        !parsed.searchParams.has('range') &&
        !parsed.searchParams.has('sq')
      ) {
        const qMime = (parsed.searchParams.get('mime') || '').toLowerCase();
        if (!qMime || qMime.startsWith('video/')) {
          isProgressiveGoogleVideo = true;
        }
      }
    } catch {
      // ignore
    }
  }

  if (isVideoMime || isProgressiveGoogleVideo || (isVideoExt && (!mime || mime.includes('octet-stream')))) {
    if (size !== null && size < MIN_DIRECT_MEDIA_BYTES) return null;
    const resolvedExt = isVideoExt ? ext : (MIME_TO_EXT[mime] || 'mp4');
    return {
      category: 'video',
      type: 'direct',
      format: resolvedExt.toUpperCase(),
      ext: resolvedExt,
      mime: mime || `video/${resolvedExt}`,
      size,
      dispositionFilename
    };
  }

  // 4. Direct Audio
  const isAudioMime = mime.startsWith('audio/');
  const isAudioExt = AUDIO_EXTENSIONS.has(ext);
  if (isAudioMime || (isAudioExt && (!mime || mime.includes('octet-stream')))) {
    if (size !== null && size < MIN_DIRECT_MEDIA_BYTES) return null;
    const resolvedExt = isAudioExt ? ext : (MIME_TO_EXT[mime] || 'mp3');
    return {
      category: 'audio',
      type: 'direct',
      format: resolvedExt.toUpperCase(),
      ext: resolvedExt,
      mime: mime || `audio/${resolvedExt}`,
      size,
      dispositionFilename
    };
  }

  return null;
}

/**
 * Sanitizes a filename so it is safe on Windows, macOS, and Linux.
 */
export function sanitizeFilename(rawName, fallbackExt = 'mp4') {
  const cleanExt = (fallbackExt || 'mp4').replace(/^\.+/, '').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4';

  let name = String(rawName || '').trim();
  // Remove control chars and forbidden filesystem characters
  name = name
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip extension if it already matches cleanExt to avoid double extensions (.mp4.mp4)
  const extRegex = new RegExp(`\\.${cleanExt}$`, 'i');
  name = name.replace(extRegex, '');

  // Strip trailing dots/spaces (invalid on Windows)
  name = name.replace(/[. ]+$/g, '').trim();

  if (!name) {
    name = 'video';
  }

  // Guard against Windows reserved device names
  if (RESERVED_WINDOWS_NAMES.has(name.toUpperCase())) {
    name = `${name}_media`;
  }

  // Truncate safely
  if (name.length > 110) {
    name = name.slice(0, 110).replace(/[. ]+$/g, '').trim();
  }

  return `${name}.${cleanExt}`;
}

/**
 * Builds a clean suggested filename from page metadata, disposition header, or URL.
 */
export function buildSuggestedFilename({
  pageTitle = '',
  url = '',
  dispositionFilename = '',
  ext = 'mp4',
  variantLabel = '',
  template = ''
}) {
  let base = '';

  if (dispositionFilename && dispositionFilename.length >= 3) {
    base = dispositionFilename.replace(/\.[a-z0-9]{2,5}$/i, '');
  } else if (pageTitle && pageTitle.trim().length >= 2) {
    base = pageTitle.trim();
  } else {
    base = extractUrlBasename(url);
  }

  if (template && template.trim()) {
    const now = new Date();
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const host = getHostname(url) || 'web';
    const rendered = template
      .replace(/\{title\}/gi, base)
      .replace(/\{quality\}/gi, variantLabel || 'orig')
      .replace(/\{host\}/gi, host)
      .replace(/\{date\}/gi, dateStr)
      .replace(/\s*-\s*(?=$|\.)/g, '')
      .trim();
    if (rendered) {
      return sanitizeFilename(rendered, ext);
    }
  }

  if (variantLabel) {
    base = `${base} - ${variantLabel}`;
  }

  return sanitizeFilename(base, ext);
}

/**
 * Formats byte count into human-readable string (pt-BR).
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 'Tamanho desconhecido';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const decimals = unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals).replace('.', ',')} ${units[unitIdx]}`;
}

/**
 * Formats seconds into mm:ss or hh:mm:ss.
 */
export function formatDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return '';
  const rounded = Math.round(totalSeconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${minutes}:${pad(seconds)}`;
}

/**
 * Formats bits-per-second into readable Mbps/kbps.
 */
export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) {
    return `${(bps / 1_000_000).toFixed(1).replace('.', ',')} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
}

/**
 * POSIX single-quotes a CLI argument so copied commands cannot execute
 * $(...), backticks, $VAR, or header/flag injections in shell terminals.
 */
export function quoteArg(value) {
  const safe = String(value ?? '').replace(/[\x00-\x1f\x7f]/g, '');
  return `'${safe.replace(/'/g, "'\\''")}'`;
}

/**
 * Generates ready-to-use ffmpeg and yt-dlp CLI commands for any detected media item.
 */
export function buildCliCommands(item) {
  const url = item.url || '';
  const outExt = item.type === 'hls' || item.type === 'dash' ? 'mp4' : (item.ext || 'mp4');
  const rawOutFile = buildSuggestedFilename({
    pageTitle: item.pageTitle,
    url,
    dispositionFilename: item.dispositionFilename,
    ext: outExt
  });
  const outFile = rawOutFile.startsWith('-') ? `./${rawOutFile}` : rawOutFile;

  const ffmpegHeaders = [];
  if (item.referer) ffmpegHeaders.push(`Referer: ${item.referer}`);
  if (item.origin) ffmpegHeaders.push(`Origin: ${item.origin}`);

  const ffmpegParts = ['ffmpeg'];
  if (ffmpegHeaders.length > 0) {
    ffmpegParts.push('-headers', quoteArg(`${ffmpegHeaders.join('\\r\\n')}\\r\\n`));
  }
  ffmpegParts.push('-i', quoteArg(url), '-c', 'copy', quoteArg(outFile));

  const ytdlpParts = ['yt-dlp'];
  if (item.referer) {
    ytdlpParts.push('--referer', quoteArg(item.referer));
  }
  if (item.origin) {
    ytdlpParts.push('--add-header', quoteArg(`Origin:${item.origin}`));
  }
  ytdlpParts.push('-o', quoteArg(outFile), '--', quoteArg(url));

  return {
    ffmpeg: ffmpegParts.join(' '),
    ytdlp: ytdlpParts.join(' ')
  };
}

/**
 * Inspects the first bytes (magic signature) and HTTP Content-Type of a fetched response
 * to verify whether it is genuine binary media, a disguised HLS/DASH playlist, or an HTML trap/error page.
 */
export function detectMediaSignature(bytes, contentType = '') {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const mime = normalizeMimeType(contentType);

  // Decode up to first 1024 bytes as UTF-8 (automatically strips UTF-8 BOM EF BB BF!)
  const headSlice = u8.subarray(0, Math.min(1024, u8.byteLength));
  const headText = new TextDecoder('utf-8', { fatal: false }).decode(headSlice);
  const trimmed = headText.replace(/^\uFEFF/, '').trimStart();

  // 1. Disguised HLS playlist
  if (trimmed.startsWith('#EXTM3U')) {
    return { isHtml: false, isHls: true, isDash: false, isBinaryMedia: false, isImage: false, ext: 'm3u8', mime: 'application/vnd.apple.mpegurl' };
  }

  // 2. Disguised DASH manifest
  if (/<mpd[\s>]/i.test(trimmed)) {
    return { isHtml: false, isHls: false, isDash: true, isBinaryMedia: false, isImage: false, ext: 'mpd', mime: 'application/dash+xml' };
  }

  // 3. Binary media magic bytes (check BEFORE trusting mime in case CDN sends text/plain or octet-stream!)
  // ISO BMFF (MP4 / MOV / M4A / AVIF / HEIC): 'ftyp' or 'styp' or 'moov' at offset 4
  if (u8.byteLength >= 12) {
    const box4 = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
    if (box4 === 'ftyp') {
      const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]).toLowerCase();
      if (brand === 'avif' || brand === 'avis' || brand === 'heic' || brand === 'mif1') {
        return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'avif', mime: 'image/avif' };
      }
      const isAudio = mime.startsWith('audio/') || brand === 'm4a ';
      return {
        isHtml: false,
        isHls: false,
        isDash: false,
        isBinaryMedia: true,
        isImage: false,
        ext: isAudio ? 'm4a' : 'mp4',
        mime: isAudio ? 'audio/mp4' : 'video/mp4'
      };
    }
    if (box4 === 'styp' || box4 === 'moov' || box4 === 'free' || box4 === 'wide') {
      const isAudio = mime.startsWith('audio/');
      return {
        isHtml: false,
        isHls: false,
        isDash: false,
        isBinaryMedia: true,
        isImage: false,
        ext: isAudio ? 'm4a' : 'mp4',
        mime: isAudio ? 'audio/mp4' : 'video/mp4'
      };
    }
  }

  // EBML (WebM / Matroska MKV): 1A 45 DF A3
  if (u8.byteLength >= 4 && u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'webm', mime: mime || 'video/webm' };
  }

  // MPEG-TS: 0x47 sync byte
  if (u8.byteLength >= 189 && u8[0] === 0x47 && u8[188] === 0x47) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'ts', mime: 'video/mp2t' };
  }

  // Ogg: 'OggS'
  if (trimmed.startsWith('OggS')) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'ogg', mime: mime || 'video/ogg' };
  }

  // FLV: 'FLV'
  if (u8.byteLength >= 4 && u8[0] === 0x46 && u8[1] === 0x4c && u8[2] === 0x56 && u8[3] === 0x01) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'flv', mime: 'video/x-flv' };
  }

  // FLAC: 'fLaC'
  if (trimmed.startsWith('fLaC')) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'flac', mime: 'audio/flac' };
  }

  // RIFF: WAV / AVI / WEBP
  if (u8.byteLength >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) {
    const riffType = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]);
    if (riffType === 'WAVE') return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'wav', mime: 'audio/wav' };
    if (riffType === 'AVI ') return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'avi', mime: 'video/x-msvideo' };
    if (riffType === 'WEBP') return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'webp', mime: 'image/webp' };
  }

  // Images: JPEG, PNG, GIF, BMP
  if (u8.byteLength >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'jpg', mime: 'image/jpeg' };
  }
  if (u8.byteLength >= 8 && u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'png', mime: 'image/png' };
  }
  if (u8.byteLength >= 6 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'gif', mime: 'image/gif' };
  }
  if (u8.byteLength >= 2 && u8[0] === 0x42 && u8[1] === 0x4d && mime.startsWith('image/')) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: 'bmp', mime: 'image/bmp' };
  }

  // MP3 (ID3 tag or valid MPEG Layer III frame sync — rejects UTF-16LE BOM 0xFF 0xFE & ADTS 0xFF 0xF1/0xF9)
  const isValidMp3Sync =
    u8.byteLength >= 4 &&
    u8[0] === 0xff &&
    (u8[1] & 0xe0) === 0xe0 &&
    (u8[1] & 0x18) !== 0x08 &&
    (u8[1] & 0x06) === 0x02 &&
    (u8[2] & 0xf0) !== 0x00 &&
    (u8[2] & 0xf0) !== 0xf0 &&
    (u8[2] & 0x0c) !== 0x0c &&
    !mime.startsWith('text/');
  if (
    (u8.byteLength >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) ||
    isValidMp3Sync
  ) {
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: 'mp3', mime: 'audio/mpeg' };
  }

  // 4. Strict HTML / Error page detection (catches BOM-prefixed HTML, XHTML, fragments, JS redirects!)
  const looksLikeHtmlBytes =
    /^(?:<!doctype\b|<html\b|<head\b|<body\b|<script\b|<meta\b|<title\b|<div\b|<iframe\b|<style\b|<link\b|<center\b|<h[1-6]\b|<p\b|<form\b|<!--|<\?xml\b)/i.test(trimmed) ||
    /<html\b|<head\b|<body\b|<\/html>/i.test(trimmed);

  if (mime === 'text/html' || mime === 'application/xhtml+xml' || looksLikeHtmlBytes) {
    return { isHtml: true, isHls: false, isDash: false, isBinaryMedia: false, isImage: false, ext: 'html', mime: 'text/html' };
  }

  // 5. Declared video/*, audio/*, or image/* MIME (verified NOT HTML above!)
  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    const resolvedExt = MIME_TO_EXT[mime] || (mime.startsWith('audio/') ? 'mp3' : 'mp4');
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: false, ext: resolvedExt, mime };
  }
  if (mime.startsWith('image/') && !mime.includes('svg')) {
    const imgExt = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
    return { isHtml: false, isHls: false, isDash: false, isBinaryMedia: true, isImage: true, ext: imgExt, mime };
  }

  // JSON / plain text error responses or unrecognized text -> reject as non-binary!
  return {
    isHtml: true,
    isHls: false,
    isDash: false,
    isBinaryMedia: false,
    isImage: false,
    ext: 'txt',
    mime: mime || 'text/plain'
  };
}

/**
 * Extracts hostname cleanly from a URL for compact UI display.
 */
export function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
