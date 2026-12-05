// shared/subtitle-utils.js
// Utilities for WebVTT (.vtt) -> SubRip (.srt) conversion and merging segmented HLS subtitle playlists.

/**
 * Converts a WebVTT timestamp ("01:02:03.456" or "02:03.456") into SRT format ("01:02:03,456").
 */
function normalizeVttTime(raw) {
  const clean = raw.trim().replace(',', '.');
  const parts = clean.split(':');
  let hh = '00';
  let mm = '00';
  let ssMs = '00.000';

  if (parts.length === 3) {
    [hh, mm, ssMs] = parts;
  } else if (parts.length === 2) {
    [mm, ssMs] = parts;
  } else {
    return '00:00:00,000';
  }

  const [ss, ms = '000'] = ssMs.split('.');
  return `${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:${ss.padStart(2, '0')},${ms.padEnd(3, '0').slice(0, 3)}`;
}

/**
 * Converts WebVTT subtitle text into standard SubRip (.srt) format.
 */
export function vttToSrt(vttText) {
  if (!vttText || typeof vttText !== 'string') return '';

  const normalized = vttText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    if (lines.length === 0) continue;

    // Skip WEBVTT header, NOTE comments, STYLE, REGION blocks
    const firstUpper = lines[0].trim().toUpperCase();
    if (
      firstUpper.startsWith('WEBVTT') ||
      firstUpper.startsWith('NOTE') ||
      firstUpper.startsWith('STYLE') ||
      firstUpper.startsWith('REGION')
    ) {
      continue;
    }

    // Find the timing line containing "-->"
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;

    const timingLine = lines[timeIdx];
    const match = /^([\d:.,]+)\s*-->\s*([\d:.,]+)/.exec(timingLine.trim());
    if (!match) continue;

    const start = normalizeVttTime(match[1]);
    const end = normalizeVttTime(match[2]);
    const textLines = lines
      .slice(timeIdx + 1)
      .map((l) =>
        // Strip VTT voice/class tags like <c.color>, <v Speaker>, <00:01:02.000>, keep basic <i>/<b>/<u>
        l
          .replace(/<(\d{2}:)?\d{2}:\d{2}\.\d{3}>/g, '')
          .replace(/<\/?(?:c|v|lang|ruby|rt)(?:\.[^>]*)?(?:\s[^>]*)?>/gi, '')
          .trim()
      )
      .filter(Boolean);

    if (textLines.length === 0) continue;
    cues.push({ start, end, text: textLines.join('\n') });
  }

  return cues
    .map((cue, idx) => `${idx + 1}\n${cue.start} --> ${cue.end}\n${cue.text}`)
    .join('\n\n') + (cues.length > 0 ? '\n' : '');
}

/**
 * Merges multiple WebVTT cue chunks (e.g. from segmented HLS WebVTT playlists)
 * while deduplicating overlapping cues across segment boundaries.
 */
export function mergeVttChunks(chunks) {
  const seen = new Set();
  const mergedBlocks = ['WEBVTT\n'];

  for (const raw of chunks) {
    if (!raw || typeof raw !== 'string') continue;
    const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);

    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const upper = trimmed.toUpperCase();
      if (upper.startsWith('WEBVTT') || upper.startsWith('NOTE') || upper.startsWith('X-TIMESTAMP-MAP')) {
        continue;
      }
      if (!trimmed.includes('-->')) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      mergedBlocks.push(trimmed);
    }
  }

  return mergedBlocks.join('\n\n') + '\n';
}
