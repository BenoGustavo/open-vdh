// shared/hls-parser.js
// Pure RFC 8216 HLS (.m3u8) Master & Media Playlist parser (zero external dependencies).

import { formatBitrate } from './media-utils.js';

/**
 * Parses an HLS attribute-list string such as:
 * BANDWIDTH=5200000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="audio-aac"
 */
export function parseAttributeList(input) {
  const attrs = {};
  if (!input || typeof input !== 'string') return attrs;

  let i = 0;
  const len = input.length;

  while (i < len) {
    // Skip whitespace and commas
    while (i < len && (input[i] === ' ' || input[i] === ',' || input[i] === '\t')) i++;
    if (i >= len) break;

    // Parse key
    const keyStart = i;
    while (i < len && input[i] !== '=' && input[i] !== ',') i++;
    const key = input.slice(keyStart, i).trim().toUpperCase();
    if (i >= len || input[i] !== '=') {
      i++;
      continue;
    }
    i++; // skip '='

    let value = '';
    if (i < len && input[i] === '"') {
      // Quoted string
      i++; // skip opening quote
      const valStart = i;
      while (i < len && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < len) {
          i += 2;
        } else {
          i++;
        }
      }
      value = input.slice(valStart, i);
      if (i < len && input[i] === '"') i++; // skip closing quote
    } else {
      // Unquoted value until comma
      const valStart = i;
      while (i < len && input[i] !== ',') i++;
      value = input.slice(valStart, i).trim();
    }

    if (key) {
      attrs[key] = value;
    }
  }

  return attrs;
}

/**
 * Resolves a potentially relative URI against a base playlist URL.
 */
export function resolveUrl(uri, baseUrl) {
  if (!uri) return '';
  try {
    return new URL(uri.trim(), baseUrl).href;
  } catch {
    return uri.trim();
  }
}

/**
 * Parses an EXT-X-BYTERANGE value like "1024@512" or "1024" (continuing from previousEnd).
 */
export function parseByteRange(rawValue, previousEnd = 0) {
  if (!rawValue) return null;
  const cleaned = rawValue.trim().replace(/^"|"$/g, '');
  const parts = cleaned.split('@');
  const length = Number(parts[0]);
  if (!Number.isFinite(length) || length <= 0) return null;

  const offset = parts.length > 1 && parts[1] !== ''
    ? Number(parts[1])
    : previousEnd;

  if (!Number.isFinite(offset) || offset < 0) return null;

  return {
    offset,
    length,
    end: offset + length - 1,
    nextOffset: offset + length
  };
}

/**
 * Converts a non-negative integer media sequence number to a 16-byte big-endian IV (RFC 8216 §5.2).
 */
export function sequenceToIv(sequenceNumber) {
  const iv = new Uint8Array(16);
  let seq = BigInt(Math.max(0, Math.floor(sequenceNumber || 0)));
  for (let i = 15; i >= 0 && seq > 0n; i--) {
    iv[i] = Number(seq & 0xffn);
    seq >>= 8n;
  }
  return iv;
}

/**
 * Parses a hexadecimal IV string (e.g. "0x00000000000000000000000000000001") into a 16-byte Uint8Array.
 */
export function parseHexIv(hexStr) {
  if (!hexStr || typeof hexStr !== 'string') return null;
  const clean = hexStr.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(clean)) return null;
  const padded = clean.padStart(32, '0').slice(-32);
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    bytes[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Parses a RESOLUTION attribute ("1920x1080") into structured metadata.
 */
function parseResolution(resStr) {
  if (!resStr) return null;
  const match = /^(\d+)x(\d+)$/i.exec(resStr.trim());
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return {
    width,
    height,
    label: `${height}p`
  };
}

/**
 * Checks whether a key tag represents DRM (Widevine / FairPlay / PlayReady / SAMPLE-AES).
 */
function isDrmKey(method, keyFormat) {
  const upperMethod = (method || '').toUpperCase();
  const lowerFormat = (keyFormat || '').toLowerCase();
  if (upperMethod.startsWith('SAMPLE-AES')) return true;
  if (lowerFormat && lowerFormat !== 'identity') return true;
  return false;
}

/**
 * Parses an HLS M3U8 playlist (Master or Media).
 */
export function parseM3U8(text, baseUrl) {
  if (!text || typeof text !== 'string') {
    throw new Error('Conteúdo M3U8 vazio ou inválido.');
  }

  // Strip UTF-8 BOM if present and normalize newlines
  const normalized = text.replace(/^\uFEFF/, '');
  const rawLines = normalized.split(/\r?\n/);
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);

  const hasM3UHeader = lines.some((l) => l.startsWith('#EXTM3U'));
  const hasStreamInf = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));
  const hasExtInf = lines.some((l) => l.startsWith('#EXTINF:'));

  if (!hasM3UHeader && !hasStreamInf && !hasExtInf) {
    throw new Error('O arquivo retornado não é uma playlist M3U8 válida.');
  }

  if (hasStreamInf) {
    return parseMasterPlaylist(lines, baseUrl);
  }

  return parseMediaPlaylist(lines, baseUrl);
}

function parseMasterPlaylist(lines, baseUrl) {
  const mediaGroups = {
    AUDIO: {},
    SUBTITLES: {},
    VIDEO: {}
  };
  const audioTracks = [];
  const subtitleTracks = [];
  const variants = [];
  const seenVariantUrls = new Set();

  let pendingStreamInf = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MEDIA:'.length));
      const mediaType = (attrs.TYPE || '').toUpperCase();
      const groupId = attrs['GROUP-ID'] || 'default';
      const entry = {
        type: mediaType,
        groupId,
        name: attrs.NAME || attrs.LANGUAGE || 'Faixa',
        language: attrs.LANGUAGE || '',
        isDefault: attrs.DEFAULT === 'YES',
        autoselect: attrs.AUTOSELECT === 'YES',
        channels: attrs.CHANNELS || '',
        url: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null
      };

      if (mediaGroups[mediaType]) {
        if (!mediaGroups[mediaType][groupId]) {
          mediaGroups[mediaType][groupId] = [];
        }
        mediaGroups[mediaType][groupId].push(entry);
      }

      if (mediaType === 'AUDIO' && entry.url) {
        audioTracks.push(entry);
      } else if (mediaType === 'SUBTITLES' && entry.url) {
        subtitleTracks.push(entry);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingStreamInf = parseAttributeList(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // URI line following #EXT-X-STREAM-INF
    if (pendingStreamInf) {
      const url = resolveUrl(line, baseUrl);
      if (url && !seenVariantUrls.has(url)) {
        seenVariantUrls.add(url);
        const bandwidth = Number(pendingStreamInf.BANDWIDTH) || 0;
        const averageBandwidth = Number(pendingStreamInf['AVERAGE-BANDWIDTH']) || 0;
        const resolution = parseResolution(pendingStreamInf.RESOLUTION);
        const frameRate = pendingStreamInf['FRAME-RATE'] ? Number(pendingStreamInf['FRAME-RATE']) : null;
        const codecs = pendingStreamInf.CODECS || '';
        const audioGroup = pendingStreamInf.AUDIO || null;
        const subtitlesGroup = pendingStreamInf.SUBTITLES || null;

        const parts = [];
        if (resolution) parts.push(resolution.label);
        if (frameRate && frameRate > 35) parts.push(`${Math.round(frameRate)}fps`);
        const bitrateLabel = formatBitrate(averageBandwidth || bandwidth);
        if (bitrateLabel) parts.push(bitrateLabel);

        variants.push({
          url,
          bandwidth,
          averageBandwidth,
          resolution,
          frameRate,
          codecs,
          audioGroup,
          subtitlesGroup,
          label: parts.join(' · ') || 'Stream padrão'
        });
      }
      pendingStreamInf = null;
    }
  }

  // Link each variant to its matching separate audio renditions (if any)
  for (const variant of variants) {
    if (variant.audioGroup && mediaGroups.AUDIO[variant.audioGroup]) {
      variant.audioTracks = mediaGroups.AUDIO[variant.audioGroup].filter((t) => Boolean(t.url));
    } else {
      variant.audioTracks = [];
    }
    variant.hasSeparateAudio = variant.audioTracks.length > 0;
  }

  // Sort best quality first (highest height, then highest bandwidth)
  variants.sort((a, b) => {
    const hDiff = (b.resolution?.height || 0) - (a.resolution?.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  return {
    type: 'master',
    baseUrl,
    variants,
    mediaGroups,
    audioTracks,
    subtitleTracks
  };
}

function parseMediaPlaylist(lines, baseUrl) {
  let targetDuration = 0;
  let mediaSequence = 0;
  let playlistType = '';
  let hasEndList = false;
  let initSegment = null;
  let currentMap = null;
  let currentKey = { method: 'NONE', uri: null, iv: null, keyFormat: '' };
  let hasDrm = false;
  const drmMethods = new Set();
  let isEncrypted = false;

  const segments = [];
  let pendingDuration = null;
  let pendingByteRange = null;
  let pendingTitle = '';
  let totalDuration = 0;

  // Track previous byteRange end per resolved segment URI (RFC 8216 §4.3.2.2)
  const lastByteEndByUri = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = Number(line.slice('#EXT-X-TARGETDURATION:'.length).trim()) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim()) || 0;
      continue;
    }

    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice('#EXT-X-PLAYLIST-TYPE:'.length).trim().toUpperCase();
      continue;
    }

    if (line === '#EXT-X-ENDLIST') {
      hasEndList = true;
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        const uri = resolveUrl(attrs.URI, baseUrl);
        const byteRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null;
        currentMap = { uri, byteRange };
        if (!initSegment) {
          initSegment = currentMap;
        }
      }
      continue;
    }

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributeList(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      const keyFormat = attrs.KEYFORMAT || '';

      if (method === 'NONE') {
        currentKey = { method: 'NONE', uri: null, iv: null, keyFormat: '' };
      } else if (isDrmKey(method, keyFormat)) {
        hasDrm = true;
        drmMethods.add(keyFormat || method);
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null,
          iv: attrs.IV ? parseHexIv(attrs.IV) : null,
          keyFormat
        };
      } else if (method === 'AES-128') {
        isEncrypted = true;
        currentKey = {
          method: 'AES-128',
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : null,
          iv: attrs.IV ? parseHexIv(attrs.IV) : null,
          keyFormat: keyFormat || 'identity'
        };
      } else {
        // Unknown encryption method -> flag safely
        hasDrm = true;
        drmMethods.add(method);
        currentKey = { method, uri: null, iv: null, keyFormat };
      }
      continue;
    }

    if (line.startsWith('#EXTINF:')) {
      const info = line.slice('#EXTINF:'.length);
      const commaIdx = info.indexOf(',');
      const durStr = commaIdx >= 0 ? info.slice(0, commaIdx) : info;
      pendingDuration = Number(durStr.trim()) || 0;
      pendingTitle = commaIdx >= 0 ? info.slice(commaIdx + 1).trim() : '';
      continue;
    }

    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      continue;
    }

    if (line.startsWith('#')) {
      continue;
    }

    // Media segment URI line
    if (pendingDuration !== null) {
      const uri = resolveUrl(line, baseUrl);
      const seqIndex = mediaSequence + segments.length;

      let byteRange = null;
      if (pendingByteRange) {
        const prevEnd = lastByteEndByUri.get(uri) || 0;
        byteRange = parseByteRange(pendingByteRange, prevEnd);
        if (byteRange) {
          lastByteEndByUri.set(uri, byteRange.nextOffset);
        }
      }

      const keySnapshot =
        currentKey.method === 'AES-128'
          ? {
              method: 'AES-128',
              uri: currentKey.uri,
              iv: currentKey.iv || sequenceToIv(seqIndex)
            }
          : currentKey.method === 'NONE'
            ? null
            : { ...currentKey };

      segments.push({
        index: segments.length,
        sequence: seqIndex,
        uri,
        duration: pendingDuration,
        title: pendingTitle,
        byteRange,
        map: currentMap,
        key: keySnapshot
      });

      totalDuration += pendingDuration;
      pendingDuration = null;
      pendingByteRange = null;
      pendingTitle = '';
    }
  }

  // Detect container format: fMP4 if EXT-X-MAP present or segment extensions are .m4s/.mp4
  let container = 'ts';
  if (initSegment) {
    container = 'mp4';
  } else if (segments.length > 0) {
    const firstPath = segments[0].uri.split('?')[0].toLowerCase();
    if (firstPath.endsWith('.m4s') || firstPath.endsWith('.mp4') || firstPath.endsWith('.m4a')) {
      container = firstPath.endsWith('.m4a') ? 'm4a' : 'mp4';
    } else if (firstPath.endsWith('.aac')) {
      container = 'aac';
    }
  }

  const isLive = !hasEndList && playlistType !== 'VOD';

  return {
    type: 'media',
    baseUrl,
    segments,
    totalDuration,
    targetDuration,
    mediaSequence,
    isLive,
    isEncrypted,
    hasDrm,
    drmMethods: Array.from(drmMethods),
    container,
    initSegment
  };
}
