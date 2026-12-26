// shared/dash-parser.js
// Standards-compliant MPEG-DASH (.mpd) XML parser supporting:
// - SegmentTemplate ($Number$, $Number%0Nd$, $Time$, $RepresentationID$, $Bandwidth$)
// - SegmentTimeline (<S t="" d="" r=""/> including r="-1")
// - SegmentList (<Initialization> + <SegmentURL>)
// - SegmentBase / single-file BaseURL representations
// - Multi-level BaseURL resolution, DRM/ContentProtection detection, audio & subtitle tracks.

import { formatBitrate } from './media-utils.js';

const DRM_SCHEME_NAMES = {
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
  'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady',
  'urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'FairPlay',
  'urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'Common Encryption (CENC)',
  'urn:mpeg:dash:mp4protection:2011': 'CENC (mp4protection)'
};

/**
 * Parses ISO 8601 duration strings such as "PT1H23M45.67S", "PT5M12S", "P0DT0H10M0.000S".
 */
export function parseIsoDuration(str) {
  if (!str || typeof str !== 'string') return 0;
  const match = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(str.trim());
  if (!match) return 0;
  const days = Number(match[3]) || 0;
  const hours = Number(match[4]) || 0;
  const minutes = Number(match[5]) || 0;
  const seconds = Number(match[6]) || 0;
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/**
 * Resolves a relative URL against a base URL.
 */
function resolveDashUrl(rel, base) {
  if (!rel) return base || '';
  try {
    return new URL(rel.trim(), base).href;
  } catch {
    return rel.trim();
  }
}

/**
 * Finds direct child elements matching localName (XML namespace-agnostic).
 */
function directChildren(el, localName) {
  if (!el) return [];
  const out = [];
  const target = localName.toLowerCase();
  for (const child of el.children) {
    if ((child.localName || child.tagName || '').toLowerCase() === target) {
      out.push(child);
    }
  }
  return out;
}

function firstDirectChild(el, localName) {
  return directChildren(el, localName)[0] || null;
}

/**
 * Computes effective BaseURL at an element level given parent BaseURL.
 */
function computeBaseUrl(el, parentBaseUrl) {
  const baseEl = firstDirectChild(el, 'BaseURL');
  if (!baseEl || !baseEl.textContent?.trim()) return parentBaseUrl;
  return resolveDashUrl(baseEl.textContent.trim(), parentBaseUrl);
}

/**
 * Replaces DASH template variables: $RepresentationID$, $Number$, $Number%05d$, $Time$, $Bandwidth$, $$.
 */
export function expandDashTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\$([A-Za-z]*)(?:%0(\d+)d)?\$/g, (full, name, width) => {
    if (name === '') return '$'; // Escaped $$
    let val;
    switch (name) {
      case 'RepresentationID':
        val = vars.representationId ?? '';
        return String(val);
      case 'Number':
        val = vars.number ?? 0;
        break;
      case 'Time':
        val = vars.time ?? 0;
        break;
      case 'Bandwidth':
        val = vars.bandwidth ?? 0;
        break;
      default:
        return full;
    }
    const str = String(Math.floor(Number(val) || 0));
    if (width) {
      return str.padStart(Number(width), '0');
    }
    return str;
  });
}

/**
 * Parses a byte range attribute like "0-740" into { offset, end, length }.
 */
function parseDashRange(rangeStr) {
  if (!rangeStr) return null;
  const parts = rangeStr.trim().split('-');
  if (parts.length !== 2) return null;
  const offset = Number(parts[0]);
  const end = Number(parts[1]);
  if (!Number.isFinite(offset) || !Number.isFinite(end) || end < offset) return null;
  return { offset, end, length: end - offset + 1 };
}

/**
 * Merges SegmentTemplate attributes across Period -> AdaptationSet -> Representation (lowest wins).
 */
function mergeSegmentTemplates(...tplEls) {
  const present = tplEls.filter(Boolean);
  if (present.length === 0) return null;
  const getAttr = (name) => {
    for (let i = present.length - 1; i >= 0; i--) {
      const val = present[i].getAttribute(name);
      if (val !== null) return val;
    }
    return null;
  };
  let timeline = null;
  for (let i = present.length - 1; i >= 0; i--) {
    timeline = firstDirectChild(present[i], 'SegmentTimeline');
    if (timeline) break;
  }

  return {
    media: getAttr('media'),
    initialization: getAttr('initialization'),
    timescale: Number(getAttr('timescale')) || 1,
    duration: Number(getAttr('duration')) || 0,
    startNumber: getAttr('startNumber') !== null ? Number(getAttr('startNumber')) : 1,
    presentationTimeOffset: Number(getAttr('presentationTimeOffset')) || 0,
    timeline
  };
}

/**
 * Builds segments + initSegment for a single Representation.
 */
function buildRepresentationSegments({
  repEl,
  adaptEl,
  periodEl,
  baseUrl,
  periodDuration,
  representationId,
  bandwidth
}) {
  const periodTpl = firstDirectChild(periodEl, 'SegmentTemplate');
  const adaptTpl = firstDirectChild(adaptEl, 'SegmentTemplate');
  const repTpl = firstDirectChild(repEl, 'SegmentTemplate');
  const tpl = mergeSegmentTemplates(periodTpl, adaptTpl, repTpl);

  const varsBase = { representationId, bandwidth };

  // Mode 1: SegmentTemplate
  if (tpl && tpl.media) {
    const initSegment = tpl.initialization
      ? {
          uri: resolveDashUrl(expandDashTemplate(tpl.initialization, varsBase), baseUrl),
          byteRange: null
        }
      : null;

    const segments = [];
    let totalDuration = 0;

    if (tpl.timeline) {
      const sElements = directChildren(tpl.timeline, 'S');
      let currentTime = 0;
      let segNumber = tpl.startNumber;
      const periodTicks = periodDuration > 0 ? Math.round(periodDuration * tpl.timescale) : 0;
      const firstTAttr = sElements[0]?.getAttribute('t');
      const timelineOrigin =
        tpl.presentationTimeOffset > 0
          ? tpl.presentationTimeOffset
          : firstTAttr !== null && firstTAttr !== ''
            ? (Number(firstTAttr) || 0)
            : 0;

      for (let i = 0; i < sElements.length; i++) {
        const sEl = sElements[i];
        const tAttr = sEl.getAttribute('t');
        if (tAttr !== null && tAttr !== '') {
          currentTime = Number(tAttr) || 0;
        }
        const d = Number(sEl.getAttribute('d')) || 0;
        if (d <= 0) continue;

        let repeat = Number(sEl.getAttribute('r')) || 0;
        if (repeat < 0) {
          // r="-1" means repeat until next S@t or end of Period (offset by PTO / initial S@t)
          const nextTAttr = i + 1 < sElements.length ? sElements[i + 1].getAttribute('t') : null;
          const endTick = nextTAttr ? Number(nextTAttr) : (periodTicks > 0 ? timelineOrigin + periodTicks : 0);
          if (endTick > currentTime) {
            repeat = Math.max(0, Math.ceil((endTick - currentTime) / d) - 1);
          } else {
            repeat = 0;
          }
        }

        // Guard against malformed huge r values
        repeat = Math.min(repeat, 20000);

        for (let r = 0; r <= repeat; r++) {
          const uri = resolveDashUrl(
            expandDashTemplate(tpl.media, {
              ...varsBase,
              number: segNumber,
              time: currentTime
            }),
            baseUrl
          );
          const durSec = d / tpl.timescale;
          segments.push({
            index: segments.length,
            sequence: segNumber,
            uri,
            duration: durSec,
            byteRange: null,
            map: initSegment,
            key: null
          });
          totalDuration += durSec;
          currentTime += d;
          segNumber++;
        }
      }
    } else if (tpl.duration > 0) {
      const segDurSec = tpl.duration / tpl.timescale;
      const count = periodDuration > 0
        ? Math.min(20000, Math.max(1, Math.ceil(periodDuration / segDurSec)))
        : 1;

      for (let i = 0; i < count; i++) {
        const segNumber = tpl.startNumber + i;
        const uri = resolveDashUrl(
          expandDashTemplate(tpl.media, {
            ...varsBase,
            number: segNumber,
            time: i * tpl.duration
          }),
          baseUrl
        );
        segments.push({
          index: i,
          sequence: segNumber,
          uri,
          duration: segDurSec,
          byteRange: null,
          map: initSegment,
          key: null
        });
        totalDuration += segDurSec;
      }
    }

    return { initSegment, segments, totalDuration };
  }

  // Mode 2: SegmentList
  const segList =
    firstDirectChild(repEl, 'SegmentList') ||
    firstDirectChild(adaptEl, 'SegmentList') ||
    firstDirectChild(periodEl, 'SegmentList');

  if (segList) {
    const timescale = Number(segList.getAttribute('timescale')) || 1;
    const duration = Number(segList.getAttribute('duration')) || 0;
    const segDurSec = duration > 0 ? duration / timescale : 0;

    const initEl = firstDirectChild(segList, 'Initialization');
    const initSegment = initEl
      ? {
          uri: resolveDashUrl(initEl.getAttribute('sourceURL') || '', baseUrl),
          byteRange: parseDashRange(initEl.getAttribute('range'))
        }
      : null;

    const segUrls = directChildren(segList, 'SegmentURL');
    const segments = segUrls.map((el, idx) => ({
      index: idx,
      sequence: idx + 1,
      uri: resolveDashUrl(el.getAttribute('media') || '', baseUrl),
      duration: segDurSec,
      byteRange: parseDashRange(el.getAttribute('mediaRange')),
      map: initSegment,
      key: null
    }));

    const totalDuration = periodDuration || segments.reduce((s, x) => s + x.duration, 0);
    return { initSegment, segments, totalDuration };
  }

  // Mode 3: SegmentBase or direct single-file BaseURL (e.g. Reddit DASH_720.mp4)
  if (baseUrl) {
    return {
      initSegment: null,
      segments: [
        {
          index: 0,
          sequence: 1,
          uri: baseUrl,
          duration: periodDuration,
          byteRange: null,
          map: null,
          key: null
        }
      ],
      totalDuration: periodDuration
    };
  }

  return { initSegment: null, segments: [], totalDuration: 0 };
}

/**
 * Inspects ContentProtection children on Period / AdaptationSet / Representation.
 */
function detectDrm(elements) {
  const methods = new Set();
  for (const el of elements) {
    if (!el) continue;
    for (const cp of directChildren(el, 'ContentProtection')) {
      const scheme = (cp.getAttribute('schemeIdUri') || '').trim().toLowerCase();
      const value = (cp.getAttribute('value') || '').trim();
      if (!scheme) continue;
      const friendly = DRM_SCHEME_NAMES[scheme] || (value ? `${value} (${scheme})` : scheme);
      methods.add(friendly);
    }
  }
  return Array.from(methods);
}

/**
 * Determines track kind: 'video', 'audio', 'subtitle', or 'other'.
 */
function detectTrackKind(adaptEl, repEl) {
  const mime = (repEl.getAttribute('mimeType') || adaptEl.getAttribute('mimeType') || '').toLowerCase();
  const contentType = (adaptEl.getAttribute('contentType') || '').toLowerCase();
  if (mime.startsWith('video/') || contentType === 'video') return 'video';
  if (mime.startsWith('audio/') || contentType === 'audio') return 'audio';
  if (
    mime.includes('vtt') ||
    mime.includes('ttml') ||
    mime.startsWith('text/') ||
    contentType === 'text'
  ) {
    return 'subtitle';
  }
  // Heuristic fallback via width/height or audioSamplingRate
  if (repEl.getAttribute('width') || repEl.getAttribute('height')) return 'video';
  if (repEl.getAttribute('audioSamplingRate')) return 'audio';
  return 'other';
}

function containerFromMime(mime, kind) {
  const m = (mime || '').toLowerCase();
  if (m.includes('webm')) return kind === 'audio' ? 'weba' : 'webm';
  if (m.includes('vtt')) return 'vtt';
  if (m.includes('ttml') || m.includes('xml')) return 'ttml';
  if (kind === 'audio') return 'm4a';
  return 'mp4';
}

/**
 * Parses an MPEG-DASH (.mpd) XML manifest into structured video/audio/subtitle tracks
 * with ready-to-download segment playlists compatible with StreamDownloadEngine.
 */
export function parseMPD(xmlText, baseUrl) {
  if (!xmlText || typeof xmlText !== 'string') {
    throw new Error('Conteúdo MPD vazio ou inválido.');
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText.replace(/^\uFEFF/, ''), 'application/xml');
  const parseErr = doc.querySelector('parsererror');
  if (parseErr) {
    throw new Error('XML do manifesto DASH (.mpd) inválido ou corrompido.');
  }

  const mpdEl = doc.documentElement;
  if (!mpdEl || (mpdEl.localName || mpdEl.tagName || '').toLowerCase() !== 'mpd') {
    throw new Error('O arquivo retornado não é um manifesto DASH (<MPD>) válido.');
  }

  const mpdType = (mpdEl.getAttribute('type') || 'static').toLowerCase();
  const isLive = mpdType === 'dynamic';
  const mpdDuration = parseIsoDuration(mpdEl.getAttribute('mediaPresentationDuration'));
  const mpdBaseUrl = computeBaseUrl(mpdEl, baseUrl);

  const periods = directChildren(mpdEl, 'Period');
  if (periods.length === 0) {
    throw new Error('O manifesto DASH não possui nenhum <Period>.');
  }

  const videoTracks = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const drmSet = new Set();

  // Primary period (first non-empty period with media)
  for (let pIdx = 0; pIdx < periods.length; pIdx++) {
    const periodEl = periods[pIdx];
    const periodBaseUrl = computeBaseUrl(periodEl, mpdBaseUrl);
    let periodDuration = parseIsoDuration(periodEl.getAttribute('duration'));
    if (!periodDuration) {
      if (periods.length === 1) {
        periodDuration = mpdDuration;
      } else {
        const thisStart = parseIsoDuration(periodEl.getAttribute('start'));
        const nextStart = pIdx + 1 < periods.length
          ? parseIsoDuration(periods[pIdx + 1].getAttribute('start'))
          : mpdDuration;
        periodDuration = Math.max(0, nextStart - thisStart);
      }
    }

    const adaptSets = directChildren(periodEl, 'AdaptationSet');
    for (const adaptEl of adaptSets) {
      const adaptBaseUrl = computeBaseUrl(adaptEl, periodBaseUrl);
      const lang = adaptEl.getAttribute('lang') || '';
      const labelEl = firstDirectChild(adaptEl, 'Label');
      const adaptLabel = labelEl?.textContent?.trim() || adaptEl.getAttribute('label') || '';

      const reps = directChildren(adaptEl, 'Representation');
      for (const repEl of reps) {
        const repId = repEl.getAttribute('id') || `rep_${pIdx}_${videoTracks.length + audioTracks.length}`;
        const repBaseUrl = computeBaseUrl(repEl, adaptBaseUrl);
        const kind = detectTrackKind(adaptEl, repEl);
        const mime = repEl.getAttribute('mimeType') || adaptEl.getAttribute('mimeType') || '';
        const codecs = repEl.getAttribute('codecs') || adaptEl.getAttribute('codecs') || '';
        const bandwidth = Number(repEl.getAttribute('bandwidth')) || 0;
        const width = Number(repEl.getAttribute('width') || adaptEl.getAttribute('width')) || 0;
        const height = Number(repEl.getAttribute('height') || adaptEl.getAttribute('height')) || 0;
        const frameRateRaw = repEl.getAttribute('frameRate') || adaptEl.getAttribute('frameRate') || '';
        const frameRate = frameRateRaw.includes('/')
          ? Number(frameRateRaw.split('/')[0]) / (Number(frameRateRaw.split('/')[1]) || 1)
          : (Number(frameRateRaw) || null);

        const repDrm = detectDrm([mpdEl, periodEl, adaptEl, repEl]);
        for (const d of repDrm) drmSet.add(d);

        const built = buildRepresentationSegments({
          repEl,
          adaptEl,
          periodEl,
          baseUrl: repBaseUrl,
          periodDuration,
          representationId: repId,
          bandwidth
        });

        if (built.segments.length === 0) continue;

        const container = containerFromMime(mime, kind);
        const playlist = {
          type: 'media',
          protocol: 'dash',
          baseUrl: repBaseUrl,
          segments: built.segments,
          totalDuration: built.totalDuration || periodDuration || mpdDuration,
          isLive,
          isEncrypted: false,
          hasDrm: repDrm.length > 0,
          drmMethods: repDrm,
          container,
          initSegment: built.initSegment
        };

        if (kind === 'video') {
          const parts = [];
          if (height) parts.push(`${height}p`);
          if (frameRate && frameRate > 35) parts.push(`${Math.round(frameRate)}fps`);
          const br = formatBitrate(bandwidth);
          if (br) parts.push(br);
          if (container === 'webm') parts.push('WebM');

          videoTracks.push({
            id: repId,
            periodIndex: pIdx,
            kind: 'video',
            mime,
            codecs,
            bandwidth,
            resolution: width && height ? { width, height, label: `${height}p` } : null,
            frameRate,
            container,
            label: parts.join(' · ') || `Vídeo ${repId}`,
            hasDrm: repDrm.length > 0,
            drmMethods: repDrm,
            playlist
          });
        } else if (kind === 'audio') {
          const parts = [];
          if (adaptLabel) parts.push(adaptLabel);
          else if (lang) parts.push(lang.toUpperCase());
          else parts.push('Áudio');
          const br = formatBitrate(bandwidth);
          if (br) parts.push(br);
          if (codecs) parts.push(codecs.split('.')[0]);

          audioTracks.push({
            id: repId,
            periodIndex: pIdx,
            kind: 'audio',
            mime,
            codecs,
            bandwidth,
            language: lang,
            name: parts.join(' · '),
            container,
            hasDrm: repDrm.length > 0,
            drmMethods: repDrm,
            playlist
          });
        } else if (kind === 'subtitle') {
          subtitleTracks.push({
            id: repId,
            kind: 'subtitle',
            language: lang,
            name: adaptLabel || lang || 'Legenda',
            mime,
            url: built.segments[0]?.uri || repBaseUrl,
            container
          });
        }
      }
    }

    // Usually first period with playable media is the main content (subsequent periods are often ads)
    if (videoTracks.length > 0 || audioTracks.length > 0) break;
  }

  videoTracks.sort((a, b) => {
    const hDiff = (b.resolution?.height || 0) - (a.resolution?.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });

  audioTracks.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));

  return {
    type: 'dash',
    baseUrl: mpdBaseUrl,
    duration: mpdDuration,
    isLive,
    hasDrm: drmSet.size > 0,
    drmMethods: Array.from(drmSet),
    videoTracks,
    audioTracks,
    subtitleTracks
  };
}
