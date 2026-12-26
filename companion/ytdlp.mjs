// companion/ytdlp.mjs
// Binary discovery, security validation, yt-dlp arg builders, JSON normalization, and progress parsing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scrubSensitiveTokens } from '../shared/gdrive-client.js';

export const ALLOWED_PRESETS = new Set([
  'best',
  'video_2160',
  'video_1440',
  'video_1080',
  'video_720',
  'video_480',
  'video_360',
  'audio_m4a',
  'audio_mp3',
  'subtitle'
]);

const RESERVED_WIN_NAMES_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const SUBTITLE_LANG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/;
const FORMAT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/;
const DRIVE_FOLDER_ID_RE = /^[a-zA-Z0-9_-]{0,128}$/;
const WINGET_PKG_FILTER_RE = /yt-dlp|ffmpeg|gyan|btbn/i;

const VIDEO_BUCKETS = [
  { height: 2160, min: 2000, id: 'video_2160', label: '2160p (4K)', badge: '4K' },
  { height: 1440, min: 1300, id: 'video_1440', label: '1440p (2K)', badge: '2K' },
  { height: 1080, min: 1000, id: 'video_1080', label: '1080p Full HD', badge: 'FHD' },
  { height: 720, min: 680, id: 'video_720', label: '720p HD', badge: 'HD' },
  { height: 480, min: 450, id: 'video_480', label: '480p', badge: 'SD' },
  { height: 360, min: 320, id: 'video_360', label: '360p', badge: 'SD' }
];

const PRIORITY_SUB_LANGS = [
  'pt-BR', 'pt', 'pt-PT', 'en', 'en-US', 'en-GB',
  'es', 'es-419', 'fr', 'de', 'it', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'ru'
];

const MAX_AUTO_SUBTITLES = 15;
let cachedBinaries = null;

/**
 * Safely determines whether the given module URL is the Node.js entrypoint.
 */
export function isMainModule(metaUrl) {
  if (!metaUrl || !process.argv[1]) return false;
  try {
    const modPath = fs.realpathSync(fileURLToPath(metaUrl));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    if (process.platform === 'win32') {
      return modPath.toLowerCase() === entryPath.toLowerCase();
    }
    return modPath === entryPath;
  } catch {
    return false;
  }
}

function truncateCodePoints(str, maxLen) {
  const s = String(str ?? '');
  if (s.length <= maxLen) return s;
  let out = '';
  for (const ch of s) {
    if (out.length + ch.length > maxLen) break;
    out += ch;
  }
  return out;
}

function isRunnableFile(candidate, platform) {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    if (platform !== 'win32' && process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function listSubdirsSafe(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

function collectWinGetDirs(localAppData) {
  if (!localAppData) return [];
  const dirs = [path.join(localAppData, 'Microsoft', 'WinGet', 'Links')];
  const pkgRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  for (const pkgDir of listSubdirsSafe(pkgRoot)) {
    if (!WINGET_PKG_FILTER_RE.test(path.basename(pkgDir))) continue;
    dirs.push(pkgDir, path.join(pkgDir, 'bin'));
    for (const childDir of listSubdirsSafe(pkgDir)) {
      dirs.push(childDir, path.join(childDir, 'bin'));
    }
  }
  return dirs;
}

/**
 * Finds an executable path by name, preferring PATH and known OS install locations.
 * On Windows, strictly resolves `.exe` files only (Node `shell: false` rejects `.cmd`/`.bat`).
 */
export function findBinary(name, opts = {}) {
  const rawName = String(name || '').trim();
  if (!rawName || /[\\/]/.test(rawName)) return null;

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const exeName = platform === 'win32'
    ? (rawName.toLowerCase().endsWith('.exe') ? rawName : `${rawName}.exe`)
    : rawName;

  const rawPath = env.PATH || env.Path || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(pathSep)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const extraDirs = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || (homeDir ? path.join(homeDir, 'AppData', 'Local') : '');
    const userProfile = env.USERPROFILE || homeDir;
    extraDirs.push(...collectWinGetDirs(localAppData));
    if (userProfile) extraDirs.push(path.join(userProfile, 'scoop', 'shims'));
    extraDirs.push(path.join(env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'));
  } else if (platform === 'darwin') {
    extraDirs.push('/opt/homebrew/bin', '/usr/local/bin');
    if (homeDir) extraDirs.push(path.join(homeDir, '.local', 'bin'));
  } else {
    extraDirs.push('/usr/local/bin', '/usr/bin');
    if (homeDir) extraDirs.push(path.join(homeDir, '.local', 'bin'));
    extraDirs.push('/snap/bin');
  }

  const seen = new Set();
  for (const dir of [...pathDirs, ...extraDirs]) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = path.join(dir, exeName);
    if (isRunnableFile(candidate, platform)) return candidate;
  }
  return null;
}

function defaultExecRunner(binPath, args) {
  return new Promise((resolve) => {
    try {
      execFile(
        binPath,
        args,
        {
          encoding: 'utf8',
          timeout: 5000,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true
        },
        (err, stdout) => resolve(err ? '' : String(stdout || ''))
      );
    } catch {
      resolve('');
    }
  });
}

/**
 * Probes yt-dlp and ffmpeg installations, versions, and `--js-runtimes` support asynchronously.
 */
export async function detectBinaries(opts = {}) {
  const isDefaultCall = !opts.platform && !opts.env && !opts.homeDir && !opts.execRunner;
  if (isDefaultCall && !opts.refresh && cachedBinaries) {
    return cachedBinaries;
  }

  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? os.homedir();
  const execRunner = opts.execRunner ?? defaultExecRunner;

  const ytdlpPath = findBinary('yt-dlp', { platform, env, homeDir });
  const ffmpegPath = findBinary('ffmpeg', { platform, env, homeDir });

  const [ytdlpVerOut, ytdlpHelpOut, ffOut] = await Promise.all([
    ytdlpPath ? Promise.resolve(execRunner(ytdlpPath, ['--version'])).catch(() => '') : '',
    ytdlpPath ? Promise.resolve(execRunner(ytdlpPath, ['--help'])).catch(() => '') : '',
    ffmpegPath ? Promise.resolve(execRunner(ffmpegPath, ['-version'])).catch(() => '') : ''
  ]);

  const ytdlpVersion = ytdlpPath ? String(ytdlpVerOut || '').trim().split(/\r?\n/)[0] || '' : '';
  const supportsJsRuntimes = ytdlpPath ? /--js-runtimes\b/.test(String(ytdlpHelpOut || '')) : false;
  let ffmpegVersion = '';
  if (ffmpegPath) {
    const ffText = String(ffOut || '');
    const m = /ffmpeg version\s+([^\s]+)/i.exec(ffText);
    ffmpegVersion = m ? m[1] : ffText.trim().split(/\r?\n/)[0] || '';
  }

  const result = {
    platform,
    nodePath: process.execPath,
    nodeVersion: process.version,
    downloadsDir: path.join(homeDir, 'Downloads'),
    ytdlp: {
      installed: Boolean(ytdlpPath),
      path: ytdlpPath,
      version: ytdlpVersion,
      supportsJsRuntimes
    },
    ffmpeg: {
      installed: Boolean(ffmpegPath),
      path: ffmpegPath,
      version: ffmpegVersion
    }
  };

  if (isDefaultCall) cachedBinaries = result;
  return result;
}

/**
 * Builds child process environment with Node, FFmpeg, and yt-dlp directories prepended to PATH.
 */
export function buildChildEnv(binaries, baseEnv = process.env) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const sep = process.platform === 'win32' ? ';' : ':';
  const extra = [
    path.dirname(binaries?.nodePath || process.execPath),
    binaries?.ffmpeg?.path ? path.dirname(binaries.ffmpeg.path) : '',
    binaries?.ytdlp?.path ? path.dirname(binaries.ytdlp.path) : ''
  ].filter(Boolean);
  const existing = String(env[pathKey] || '')
    .split(sep)
    .filter(Boolean);

  const seen = new Set();
  const merged = [];
  for (const dir of [...extra, ...existing]) {
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  env[pathKey] = merged.join(sep);
  env.PYTHONIOENCODING = 'utf-8';
  env.NO_COLOR = '1';
  return env;
}

export function validateHttpUrl(url) {
  if (typeof url !== 'string') throw new Error('URL inválida.');
  if (/[\r\n\0]/.test(url)) throw new Error('URL contém caracteres de controle inválidos.');
  const trimmed = url.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL inválida.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Apenas URLs HTTP/HTTPS são permitidas.');
  }
  return parsed.toString();
}

export function sanitizeFilenameLeaf(name, maxLen = 100) {
  let cleaned = String(name ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned) cleaned = 'video';

  const dotIdx = cleaned.indexOf('.');
  const stem = dotIdx >= 0 ? cleaned.slice(0, dotIdx) : cleaned;
  if (RESERVED_WIN_NAMES_RE.test(stem)) {
    cleaned = `_${cleaned}`;
  }

  cleaned = truncateCodePoints(cleaned, Math.max(1, maxLen)).replace(/[.\s]+$/g, '');
  if (!cleaned) return 'video';

  const finalDot = cleaned.indexOf('.');
  const finalStem = finalDot >= 0 ? cleaned.slice(0, finalDot) : cleaned;
  if (RESERVED_WIN_NAMES_RE.test(finalStem)) {
    cleaned = truncateCodePoints(`_${cleaned}`, Math.max(1, maxLen));
  }
  return cleaned || 'video';
}

export function sanitizeSubfolderName(name) {
  if (name === null || name === undefined) return '';
  if (typeof name !== 'string') throw new Error('Subpasta inválida.');
  if (/[\r\n\0]/.test(name)) throw new Error('Subpasta contém caracteres inválidos.');
  const trimmed = name.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\')) {
    throw new Error('Subpasta absoluta não permitida.');
  }

  const rawSegments = trimmed.split(/[\\/]+/);
  const safeSegments = [];
  for (const seg of rawSegments) {
    const s = seg.trim();
    if (!s || s === '.') continue;
    if (s === '..') throw new Error('Subpasta não pode conter "..".');
    safeSegments.push(sanitizeFilenameLeaf(s, 60));
  }
  return safeSegments.join(path.sep);
}

export function validateSubtitleLang(lang) {
  if (typeof lang !== 'string') throw new Error('Idioma de legenda inválido.');
  const trimmed = lang.trim();
  if (!SUBTITLE_LANG_RE.test(trimmed)) {
    throw new Error('Idioma de legenda inválido.');
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'all' || lower === 'live_chat') {
    throw new Error('Idioma de legenda não permitido.');
  }
  return trimmed;
}

export function validateFormatId(id) {
  if (typeof id !== 'string' || !FORMAT_ID_RE.test(id)) {
    throw new Error('ID de formato inválido.');
  }
  return id;
}

export function validateDriveFolderId(id) {
  if (id === null || id === undefined || id === '') return '';
  if (typeof id !== 'string' || !DRIVE_FOLDER_ID_RE.test(id)) {
    throw new Error('ID de pasta do Google Drive inválido.');
  }
  return id;
}

export function assertSafeDestinationPath(baseDir, targetPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const normBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
  const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
  if (!normTarget.startsWith(prefix)) {
    throw new Error('Caminho de destino fora da pasta permitida.');
  }
  return resolvedTarget;
}

function safeHttpUrlOrEmpty(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    return validateHttpUrl(url);
  } catch {
    return '';
  }
}

function classifyFormatHeight(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w && !h) return 0;
  const shortEdge = w && h ? Math.min(w, h) : Math.max(w, h);
  if (w >= 3840) return Math.max(shortEdge, 2160);
  if (w >= 2560) return Math.max(shortEdge, 1440);
  if (w >= 1920) return Math.max(shortEdge, 1080);
  return shortEdge;
}

function getBucketForHeight(classifiedHeight) {
  return VIDEO_BUCKETS.find((b) => classifiedHeight >= b.min) || null;
}

function positiveSize(fmt) {
  const s = Number(fmt?.filesize || fmt?.filesize_approx);
  return Number.isFinite(s) && s > 0 ? s : 0;
}

function normalizeSubtitleList(subtitlesObj, autoObj, videoLang) {
  const displayNames = (() => {
    try {
      return new Intl.DisplayNames(['pt-BR'], { type: 'language' });
    } catch {
      return null;
    }
  })();

  const langLabel = (lang, tracks, isAuto) => {
    const rawName = Array.isArray(tracks) ? tracks.find((t) => t?.name)?.name : '';
    let label = rawName || '';
    if (!label && displayNames) {
      try {
        label = displayNames.of(lang) || lang;
      } catch {
        label = lang;
      }
    }
    if (!label) label = lang;
    return isAuto && !/\(auto/i.test(label) ? `${label} (auto)` : label;
  };

  const priorityRank = (lang) => {
    if (videoLang && lang.toLowerCase() === String(videoLang).toLowerCase()) return -2;
    if (videoLang && lang.toLowerCase().startsWith(String(videoLang).toLowerCase().split('-')[0])) return -1;
    const idx = PRIORITY_SUB_LANGS.findIndex((p) => p.toLowerCase() === lang.toLowerCase());
    return idx >= 0 ? idx : PRIORITY_SUB_LANGS.length;
  };

  const collect = (mapObj, isAuto) => {
    if (!mapObj || typeof mapObj !== 'object') return [];
    const items = [];
    for (const [rawLang, tracks] of Object.entries(mapObj)) {
      let lang;
      try {
        lang = validateSubtitleLang(rawLang);
      } catch {
        continue;
      }
      if (!Array.isArray(tracks) || tracks.length === 0) continue;
      items.push({ lang, label: langLabel(lang, tracks, isAuto), isAuto });
    }
    items.sort((a, b) => priorityRank(a.lang) - priorityRank(b.lang) || a.lang.localeCompare(b.lang));
    return items;
  };

  const manual = collect(subtitlesObj, false);
  const manualSet = new Set(manual.map((s) => s.lang.toLowerCase()));
  const auto = collect(autoObj, true)
    .filter((s) => !manualSet.has(s.lang.toLowerCase()))
    .slice(0, MAX_AUTO_SUBTITLES);

  return [...manual, ...auto];
}

function parseOptionalDuration(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Normalizes raw `yt-dlp --dump-single-json` video metadata into clean presets and subtitles.
 */
export function normalizeProbeJson(raw, { hasFfmpeg = false } = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const formats = Array.isArray(obj.formats) ? obj.formats : [];
  const liveStatus = String(obj.live_status || '');
  const isLive = Boolean(obj.is_live === true || liveStatus === 'is_live' || liveStatus === 'is_upcoming');
  const duration = parseOptionalDuration(obj.duration);

  const audioOnlyFormats = formats.filter(
    (f) => f && f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none')
  );
  const bestAudioM4a = audioOnlyFormats
    .filter((f) => f.ext === 'm4a' || /mp4a/i.test(String(f.acodec || '')))
    .sort((a, b) => (Number(b.abr || b.tbr) || 0) - (Number(a.abr || a.tbr) || 0))[0] || null;
  const bestAudioAny = [...audioOnlyFormats].sort(
    (a, b) => (Number(b.abr || b.tbr) || 0) - (Number(a.abr || a.tbr) || 0)
  )[0] || null;
  const refAudioSize = positiveSize(bestAudioM4a || bestAudioAny);

  const buckets = new Map();
  for (const fmt of formats) {
    if (!fmt || !fmt.vcodec || fmt.vcodec === 'none') continue;
    const classified = classifyFormatHeight(fmt.width, fmt.height);
    const bucket = getBucketForHeight(classified);
    if (!bucket) continue;
    if (!buckets.has(bucket.id)) buckets.set(bucket.id, { bucket, items: [] });
    buckets.get(bucket.id).items.push(fmt);
  }

  const presets = [];
  for (const bucket of VIDEO_BUCKETS) {
    const entry = buckets.get(bucket.id);
    if (!entry) continue;
    const progressive = entry.items.filter((f) => f.acodec && f.acodec !== 'none');
    const hasProgressive = progressive.length > 0;
    const candidates = hasFfmpeg || !hasProgressive ? entry.items : progressive;
    const score = (f) => {
      const fps = Number(f.fps) || 0;
      const isH264 = /avc1|h264/i.test(String(f.vcodec || ''));
      const isMp4 = f.ext === 'mp4';
      const isProg = Boolean(f.acodec && f.acodec !== 'none');
      return (
        (hasFfmpeg && bucket.height <= 1080 && isH264 ? 1000 : 0) +
        (isMp4 ? 200 : 0) +
        (isProg ? 50 : 0) +
        Math.min(fps, 120) +
        Math.min((Number(f.tbr) || 0) / 100, 100)
      );
    };
    const best = [...candidates].sort((a, b) => score(b) - score(a))[0];
    const isBestProg = Boolean(best.acodec && best.acodec !== 'none');
    const rawSize = positiveSize(best);
    const sizeBytes = rawSize ? rawSize + (isBestProg ? 0 : refAudioSize) : null;
    const fps = Number.isFinite(Number(best.fps)) && Number(best.fps) > 0 ? Math.round(Number(best.fps)) : null;
    const safeFormatId = FORMAT_ID_RE.test(String(best.format_id || '')) ? String(best.format_id) : '';
    const requiresFfmpeg = !hasProgressive;

    presets.push({
      id: bucket.id,
      kind: 'video',
      label: fps && fps >= 50 ? `${bucket.label} · ${fps}fps` : bucket.label,
      badge: bucket.badge,
      height: bucket.height,
      fps,
      codec: String(best.vcodec || ''),
      ext: hasFfmpeg || best.ext === 'mp4' ? 'mp4' : String(best.ext || 'mp4'),
      sizeBytes,
      requiresFfmpeg,
      available: hasProgressive || Boolean(hasFfmpeg),
      formatId: safeFormatId
    });
  }

  const anyAudio = bestAudioM4a || bestAudioAny || formats.find((f) => f && f.acodec && f.acodec !== 'none');
  if (anyAudio) {
    const hasNativeM4a = Boolean(bestAudioM4a);
    const m4aSource = bestAudioM4a || anyAudio;
    presets.push({
      id: 'audio_m4a',
      kind: 'audio',
      label: 'Áudio M4A (Original)',
      badge: 'M4A',
      height: null,
      fps: null,
      codec: String(m4aSource.acodec || 'aac'),
      ext: 'm4a',
      sizeBytes: positiveSize(m4aSource) || null,
      requiresFfmpeg: !hasNativeM4a,
      available: hasNativeM4a || Boolean(hasFfmpeg),
      formatId: FORMAT_ID_RE.test(String(m4aSource.format_id || '')) ? String(m4aSource.format_id) : ''
    });

    const estMp3Bytes = duration !== null ? Math.round((duration * 320_000) / 8) : null;
    presets.push({
      id: 'audio_mp3',
      kind: 'audio',
      label: 'Áudio MP3 (320 kbps)',
      badge: 'MP3',
      height: null,
      fps: null,
      codec: 'mp3',
      ext: 'mp3',
      sizeBytes: estMp3Bytes,
      requiresFfmpeg: true,
      available: Boolean(hasFfmpeg),
      formatId: ''
    });
  }

  if (!isLive && formats.length > 0 && !presets.some((p) => p.kind === 'video')) {
    presets.unshift({
      id: 'best',
      kind: 'video',
      label: 'Melhor qualidade',
      badge: 'BEST',
      height: null,
      fps: null,
      codec: '',
      ext: 'mp4',
      sizeBytes: null,
      requiresFfmpeg: false,
      available: true,
      formatId: ''
    });
  }

  const thumb = safeHttpUrlOrEmpty(obj.thumbnail) ||
    (Array.isArray(obj.thumbnails)
      ? [...obj.thumbnails].reverse().map((t) => safeHttpUrlOrEmpty(t?.url)).find(Boolean) || ''
      : '');

  return {
    title: truncateCodePoints(String(obj.title || 'Sem título').trim(), 180),
    uploader: truncateCodePoints(String(obj.uploader || obj.channel || '').trim(), 80),
    duration,
    thumbnail: thumb,
    isLive,
    liveStatus,
    webpageUrl: safeHttpUrlOrEmpty(obj.webpage_url || obj.original_url),
    extractor: String(obj.extractor_key || obj.extractor || ''),
    presets,
    subtitles: normalizeSubtitleList(obj.subtitles, obj.automatic_captions, obj.language)
  };
}

/**
 * Normalizes raw `yt-dlp --flat-playlist --dump-single-json` output.
 */
export function normalizePlaylistJson(raw, maxItems = 250) {
  const safeMax = Math.max(1, Math.min(250, Math.floor(Number(maxItems) || 250)));
  const obj = raw && typeof raw === 'object' ? raw : {};
  const rawEntries = Array.isArray(obj.entries) ? obj.entries : [];
  const uploader = truncateCodePoints(String(obj.uploader || obj.channel || '').trim(), 80);

  const valid = [];
  for (const e of rawEntries) {
    if (!e || typeof e !== 'object') continue;
    const rawTitle = String(e.title || '').trim();
    if (/^\[(private|deleted) video\]$/i.test(rawTitle)) continue;

    let entryUrl = safeHttpUrlOrEmpty(e.url || e.webpage_url);
    const id = String(e.id || '').trim();
    if (!entryUrl && /^[A-Za-z0-9_-]{11}$/.test(id)) {
      entryUrl = `https://www.youtube.com/watch?v=${id}`;
    }
    if (!entryUrl) continue;

    const duration = parseOptionalDuration(e.duration);
    const thumb = safeHttpUrlOrEmpty(e.thumbnail) ||
      (Array.isArray(e.thumbnails)
        ? [...e.thumbnails].reverse().map((t) => safeHttpUrlOrEmpty(t?.url)).find(Boolean) || ''
        : '');

    valid.push({
      id: id || String(valid.length + 1),
      index: valid.length + 1,
      title: truncateCodePoints(rawTitle || `Vídeo ${valid.length + 1}`, 180),
      url: entryUrl,
      duration,
      uploader: truncateCodePoints(String(e.uploader || e.channel || uploader).trim(), 80),
      thumbnail: thumb
    });
  }

  const truncated = valid.length > safeMax || rawEntries.length > safeMax;
  const entries = valid.slice(0, safeMax);
  return {
    title: truncateCodePoints(String(obj.title || 'Playlist').trim(), 180),
    uploader,
    totalCount: entries.length,
    truncated,
    entries
  };
}

function appendBinaryArgs(args, binaries) {
  if (binaries?.ffmpeg?.installed && binaries.ffmpeg.path) {
    args.push('--ffmpeg-location', path.dirname(binaries.ffmpeg.path));
  }
  if (binaries?.ytdlp?.supportsJsRuntimes) {
    args.push('--js-runtimes', `node:${binaries.nodePath || process.execPath}`);
  }
}

export function buildProbeArgs(url, binaries) {
  const cleanUrl = validateHttpUrl(url);
  const args = [
    '--dump-single-json',
    '--no-playlist',
    '--ignore-config',
    '--no-colors',
    '--no-warnings',
    '--skip-download'
  ];
  appendBinaryArgs(args, binaries);
  args.push('--', cleanUrl);
  return args;
}

export function buildPlaylistProbeArgs(url, maxItems = 250, binaries) {
  const cleanUrl = validateHttpUrl(url);
  const safeMax = Math.max(1, Math.min(250, Math.floor(Number(maxItems) || 250)));
  const args = [
    '--flat-playlist',
    '--yes-playlist',
    '--dump-single-json',
    '--ignore-config',
    '--no-colors',
    '--no-warnings',
    '--playlist-end',
    String(safeMax + 1)
  ];
  appendBinaryArgs(args, binaries);
  args.push('--', cleanUrl);
  return args;
}

export function buildDownloadArgs({ url, preset, formatId = '', outDir, binaries }) {
  const cleanUrl = validateHttpUrl(url);
  if (!ALLOWED_PRESETS.has(preset) || preset === 'subtitle') {
    throw new Error(`Preset inválido: ${String(preset)}`);
  }
  const hasFfmpeg = Boolean(binaries?.ffmpeg?.installed && binaries?.ffmpeg?.path);
  const safeFormatId = formatId ? validateFormatId(formatId) : '';

  const args = [
    '--no-simulate',
    '--progress',
    '--no-colors',
    '--ignore-config',
    '--no-playlist',
    '--newline',
    '--match-filter',
    '!is_live & live_status!=?is_upcoming',
    '--progress-template',
    'download:OVDH_PROG|%(info.vcodec)s|%(info.acodec)s|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate|NA)s|%(progress.speed|NA)s|%(progress.eta|NA)s|%(progress.status)s',
    '--progress-template',
    'postprocess:OVDH_PP|%(progress.postprocessor)s|%(progress.status)s',
    '--print',
    'after_move:OVDH_FILE|%(filepath)s',
    '-o',
    path.join(outDir, 'media.%(ext)s')
  ];

  if (preset === 'audio_m4a') {
    if (hasFfmpeg) {
      args.push('-f', 'ba[ext=m4a]/ba/b', '-x', '--audio-format', 'm4a');
    } else {
      args.push('-f', 'ba[ext=m4a]/b[ext=m4a]/ba/b');
    }
  } else if (preset === 'audio_mp3') {
    if (!hasFfmpeg) {
      throw new Error('FFmpeg é necessário para converter áudio para MP3.');
    }
    args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '320K');
  } else if (preset.startsWith('video_')) {
    const h = Number(preset.slice(6));
    if (hasFfmpeg) {
      args.push(
        '-S',
        h <= 1080 ? `res:${h},vcodec:h264,ext:mp4:m4a` : `res:${h},ext:mp4:m4a`,
        '--merge-output-format',
        'mp4'
      );
    } else if (safeFormatId) {
      args.push('-f', safeFormatId);
    } else {
      args.push('-f', 'b[ext=mp4]/b', '-S', `res:${h}`);
    }
  } else if (safeFormatId) {
    if (hasFfmpeg) {
      args.push('-f', `${safeFormatId}+ba[ext=m4a]/${safeFormatId}+ba/${safeFormatId}`, '--merge-output-format', 'mp4');
    } else {
      args.push('-f', safeFormatId);
    }
  } else if (hasFfmpeg) {
    args.push('-S', 'ext:mp4:m4a', '--merge-output-format', 'mp4');
  } else {
    args.push('-f', 'b[ext=mp4]/b');
  }

  appendBinaryArgs(args, binaries);
  args.push('--', cleanUrl);
  return args;
}

export function buildSubtitleArgs({ url, subtitleLang, subtitleAuto = false, outDir, binaries }) {
  const cleanUrl = validateHttpUrl(url);
  const cleanLang = validateSubtitleLang(subtitleLang);
  const args = [
    '--skip-download',
    '--no-simulate',
    '--no-colors',
    '--ignore-config',
    '--no-playlist',
    '--newline',
    '--sub-format',
    'vtt/best',
    subtitleAuto ? '--write-auto-subs' : '--write-subs',
    `--sub-langs=${cleanLang}`,
    '-o',
    path.join(outDir, 'sub.%(ext)s')
  ];
  appendBinaryArgs(args, binaries);
  args.push('--', cleanUrl);
  return args;
}

export function createProgressTracker() {
  return {
    sawVideoOnly: false,
    sawAudioOnly: false,
    videoBytes: 0,
    audioBytes: 0,
    videoTotal: null,
    audioTotal: null,
    maxPercent: 0,
    phase: 'analyzing'
  };
}

function parseOptNumber(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s === 'NA' || s === 'None') return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Parses a single stdout/stderr line for OVDH_PROG, OVDH_PP, or OVDH_FILE markers.
 */
export function parseProgressLine(line, tracker) {
  const clean = String(line ?? '').replace(/\r?\n$/, '').trim();
  if (!clean) return { type: 'none' };

  if (clean.startsWith('OVDH_FILE|')) {
    const filepath = clean.slice('OVDH_FILE|'.length).trim();
    return filepath ? { type: 'filepath', filepath } : { type: 'none' };
  }

  if (clean.startsWith('OVDH_PP|')) {
    const [, _postprocessor, statusRaw] = clean.split('|');
    const ppStatus = String(statusRaw || '').trim();
    const targetPct = ppStatus === 'finished' ? 99 : 96;
    const percent = Math.max(tracker.maxPercent, targetPct);
    tracker.maxPercent = percent;
    tracker.phase = 'muxing';
    return {
      type: 'postprocess',
      patch: {
        status: 'muxing',
        phase: 'muxing',
        percent,
        speedBps: null,
        etaSeconds: null
      }
    };
  }

  if (clean.startsWith('OVDH_PROG|')) {
    const parts = clean.split('|');
    const vcodec = String(parts[1] || '').trim();
    const acodec = String(parts[2] || '').trim();
    const downloaded = parseOptNumber(parts[3]);
    const total = parseOptNumber(parts[4]);
    const speedBps = parseOptNumber(parts[5]);
    const etaSeconds = parseOptNumber(parts[6]);
    const dlStatus = String(parts[7] || '').trim();

    const hasVideo = Boolean(vcodec && vcodec !== 'NA' && vcodec !== 'none');
    const hasAudio = Boolean(acodec && acodec !== 'NA' && acodec !== 'none');
    const isVideoOnly = hasVideo && !hasAudio;
    const isAudioOnly = !hasVideo && hasAudio;

    if (isVideoOnly) tracker.sawVideoOnly = true;
    if (isAudioOnly) tracker.sawAudioOnly = true;

    let frac = 0;
    if (dlStatus === 'finished') {
      frac = 1;
    } else if (total !== null && total > 0 && downloaded !== null) {
      frac = Math.min(1, Math.max(0, downloaded / total));
    }

    let rawPct;
    let phase;
    if (tracker.sawVideoOnly && isAudioOnly) {
      rawPct = 85 + frac * 10;
      phase = 'audio';
      if (downloaded !== null) tracker.audioBytes = downloaded;
      if (total !== null) tracker.audioTotal = total;
    } else if (isVideoOnly) {
      rawPct = frac * 85;
      phase = 'video';
      if (downloaded !== null) tracker.videoBytes = downloaded;
      if (total !== null) tracker.videoTotal = total;
    } else {
      rawPct = frac * 95;
      phase = isAudioOnly ? 'audio' : 'video';
      if (isAudioOnly) {
        if (downloaded !== null) tracker.audioBytes = downloaded;
        if (total !== null) tracker.audioTotal = total;
      } else {
        if (downloaded !== null) tracker.videoBytes = downloaded;
        if (total !== null) tracker.videoTotal = total;
      }
    }

    const percent = Math.max(tracker.maxPercent, Math.min(95, Math.round(rawPct)));
    tracker.maxPercent = percent;
    tracker.phase = phase;

    const totalKnown = tracker.videoTotal !== null || tracker.audioTotal !== null;
    const downloadedBytes = tracker.sawVideoOnly
      ? tracker.videoBytes + tracker.audioBytes
      : (downloaded ?? (tracker.videoBytes + tracker.audioBytes));
    const totalBytes = totalKnown
      ? (tracker.videoTotal || 0) + (tracker.audioTotal || 0)
      : null;

    return {
      type: 'progress',
      patch: {
        status: 'downloading',
        phase,
        percent,
        downloadedBytes,
        totalBytes,
        speedBps,
        etaSeconds
      }
    };
  }

  return { type: 'none' };
}

/**
 * Translates common yt-dlp stderr errors into concise, token-scrubbed PT-BR messages.
 */
export function mapYtdlpError(stderr) {
  const scrubbed = scrubSensitiveTokens(stderr || '');
  if (/drm|widevine|fairplay|playready|protected/i.test(scrubbed)) {
    return 'Conteúdo protegido por DRM (não suportado).';
  }
  if (/private video|video is private/i.test(scrubbed)) {
    return 'Vídeo privado ou sem permissão de acesso.';
  }
  if (/sign in|cookies|confirm your age|members-only|join this channel|not a bot/i.test(scrubbed)) {
    return 'Vídeo exige login, idade verificada ou verificação do YouTube.';
  }
  if (/not available in your country|geo-?restrict/i.test(scrubbed)) {
    return 'Vídeo bloqueado na sua região.';
  }
  if (/is live|live event will begin|premieres in|does not pass filter/i.test(scrubbed)) {
    return 'Transmissão ao vivo em andamento — aguarde o VOD finalizar ou use a Captura MSE.';
  }
  if (/\b429\b|too many requests/i.test(scrubbed)) {
    return 'Limite de requisições atingido (HTTP 429). Aguarde alguns minutos.';
  }
  if (/ffmpeg is not installed|ffprobe and ffmpeg not found|merging of multiple formats/i.test(scrubbed)) {
    return 'FFmpeg é necessário para mesclar/converter este formato.';
  }
  if (/unavailable|has been removed|does not exist|account has been terminated|\b404\b/i.test(scrubbed)) {
    return 'Vídeo indisponível ou removido.';
  }

  const lines = scrubbed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine = [...lines].reverse().find((l) => /^ERROR:/i.test(l)) || lines[lines.length - 1] || '';
  if (!errLine) return 'Falha ao executar yt-dlp.';
  return truncateCodePoints(errLine.replace(/^ERROR:\s*/i, ''), 220);
}
