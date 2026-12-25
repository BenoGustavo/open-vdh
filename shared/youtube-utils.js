// shared/youtube-utils.js
// Pure-JS YouTube URL classifier shared between Chromium MV3 and Node 18+ Companion.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{2,128}$/;

const EMPTY_RESULT = Object.freeze({
  isYouTube: false,
  kind: 'none',
  videoId: '',
  playlistId: '',
  isMix: false,
  isPrivateList: false,
  privateListKind: '',
  canonicalUrl: '',
  playlistUrl: ''
});

function isYouTubeHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'youtu.be' ||
    host === 'www.youtu.be' ||
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtube-nocookie.com' ||
    host.endsWith('.youtube-nocookie.com')
  );
}

/**
 * Classifies a URL into a YouTube video, short, playlist, other YouTube page, or non-YouTube URL.
 */
export function parseYouTubeUrl(url) {
  if (!url || typeof url !== 'string') return { ...EMPTY_RESULT };

  let parsed;
  try {
    parsed = new URL(url.trim());
  } catch {
    return { ...EMPTY_RESULT };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ...EMPTY_RESULT };
  }

  const host = parsed.hostname.toLowerCase();
  if (!isYouTubeHost(host)) {
    return { ...EMPTY_RESULT };
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  let kind = 'other';
  let videoId = '';

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const candidate = segments[0] || '';
    if (VIDEO_ID_RE.test(candidate)) {
      kind = 'video';
      videoId = candidate;
    }
  } else if (parsed.pathname === '/watch') {
    const candidate = (parsed.searchParams.get('v') || '').trim();
    if (VIDEO_ID_RE.test(candidate)) {
      kind = 'video';
      videoId = candidate;
    }
  } else if (segments[0] === 'shorts' && VIDEO_ID_RE.test(segments[1] || '')) {
    kind = 'short';
    videoId = segments[1];
  } else if (
    (segments[0] === 'live' || segments[0] === 'embed' || segments[0] === 'v') &&
    VIDEO_ID_RE.test(segments[1] || '')
  ) {
    kind = 'video';
    videoId = segments[1];
  } else if (parsed.pathname === '/playlist') {
    kind = 'playlist';
  }

  const rawList = (parsed.searchParams.get('list') || '').trim();
  let playlistId = '';
  let isMix = false;
  let isPrivateList = false;
  let privateListKind = '';

  if (rawList) {
    const upper = rawList.toUpperCase();
    if (upper === 'WL' || upper === 'LL') {
      isPrivateList = true;
      privateListKind = upper;
    } else if (/^RD/i.test(rawList)) {
      isMix = true;
    } else if (PLAYLIST_ID_RE.test(rawList)) {
      playlistId = rawList;
    }
  }

  if (kind === 'playlist' && !playlistId && !isMix && !isPrivateList) {
    kind = 'other';
  }

  const playlistUrl = playlistId ? `https://www.youtube.com/playlist?list=${playlistId}` : '';
  let canonicalUrl = '';
  if (kind === 'short' && videoId) {
    canonicalUrl = `https://www.youtube.com/shorts/${videoId}`;
  } else if (videoId) {
    canonicalUrl = `https://www.youtube.com/watch?v=${videoId}`;
  } else if (kind === 'playlist' && playlistUrl) {
    canonicalUrl = playlistUrl;
  }

  return {
    isYouTube: true,
    kind,
    videoId,
    playlistId,
    isMix,
    isPrivateList,
    privateListKind,
    canonicalUrl,
    playlistUrl
  };
}

export function isYouTubeUrl(url) {
  return parseYouTubeUrl(url).isYouTube;
}

export function isYouTubePlaylistUrl(url) {
  const info = parseYouTubeUrl(url);
  return info.isYouTube && info.kind === 'playlist' && Boolean(info.playlistId) && !info.isMix && !info.isPrivateList;
}

export function normalizeProbeCacheKey(url) {
  const info = parseYouTubeUrl(url);
  if (info.isYouTube && info.videoId) {
    return `https://www.youtube.com/watch?v=${info.videoId}`;
  }
  if (info.isYouTube && info.playlistId) {
    return info.playlistUrl;
  }
  try {
    const parsed = new URL(String(url || '').trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.hash = '';
      return parsed.toString();
    }
  } catch {
    // Fall through to trimmed raw input
  }
  return String(url || '').trim();
}
