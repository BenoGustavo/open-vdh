// downloader/hls-engine.js
// Unified concurrent HLS & DASH stream downloader with:
// - Authenticated fetches (credentials: 'include' with CORS fallback)
// - AES-128 Web Crypto decryption, EXT-X-MAP (fMP4), EXT-X-BYTERANGE
// - Automatic in-browser TS -> MP4 remuxing & dual-track Video + Audio lossless MP4 muxing
// - Optional streaming disk writes (File System Access API), pause/resume/cancel, and retries.

import {
  extractTracksFromMp4,
  createMp4FromTracks,
  remuxFmp4ToMp4,
  concatU8
} from '../shared/mp4-muxer.js';
import {
  demuxMpegTs,
  remuxTsToMp4,
  createTrackFromAdts
} from '../shared/ts-remuxer.js';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Download cancelado.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Download cancelado.', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mapKeyOf(map) {
  if (!map?.uri) return '';
  if (map.byteRange) {
    return `${map.uri}#${map.byteRange.offset}-${map.byteRange.end}`;
  }
  return map.uri;
}

/**
 * Extracts elementary tracks from an arbitrary downloaded media buffer (fMP4, MP4, MPEG-TS, or ADTS AAC).
 */
export function extractTracksFromBuffer(u8, containerHint = '') {
  const hint = (containerHint || '').toLowerCase();

  // Check ISO BMFF signature ('ftyp', 'moov', 'styp', 'sidx', 'moof')
  const looksLikeMp4 =
    u8.byteLength >= 8 &&
    ['ftyp', 'styp', 'moov', 'sidx', 'moof', 'free'].includes(
      String.fromCharCode(u8[4], u8[5], u8[6], u8[7])
    );

  if (looksLikeMp4 || hint === 'mp4' || hint === 'm4a') {
    const tracks = extractTracksFromMp4(u8);
    if (tracks.length > 0) return tracks;
  }

  // Check MPEG-TS sync byte (0x47)
  if (hint === 'ts' || (u8.byteLength >= 188 && u8[0] === 0x47)) {
    const tracks = demuxMpegTs(u8);
    if (tracks.length > 0) return tracks;
  }

  // Check raw AAC ADTS syncword (0xFFF)
  if (hint === 'aac' || (u8.byteLength >= 7 && u8[0] === 0xff && (u8[1] & 0xf0) === 0xf0)) {
    return [createTrackFromAdts(u8)];
  }

  // Fallback attempts in order
  if (!looksLikeMp4) {
    try {
      const t = extractTracksFromMp4(u8);
      if (t.length > 0) return t;
    } catch {
      // ignore
    }
  }
  try {
    const t = demuxMpegTs(u8);
    if (t.length > 0) return t;
  } catch {
    // ignore
  }
  return [createTrackFromAdts(u8)];
}

const MAX_IN_MEMORY_REMUX_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024);

/**
 * Combines a downloaded video buffer and optional audio buffer into a clean seekable MP4 Blob.
 * Returns { blob, ext, remuxed, warning }.
 */
export async function remuxOrMergeBlobs({
  videoBlob,
  videoContainer = 'ts',
  audioBlob = null,
  audioContainer = 'm4a',
  remuxToMp4 = true
}) {
  const combinedBytes = (videoBlob?.size || 0) + (audioBlob?.size || 0);
  if (combinedBytes > MAX_IN_MEMORY_REMUX_BYTES) {
    return {
      blob: videoBlob,
      audioBlob,
      ext: videoContainer || 'ts',
      remuxed: false,
      warning: 'Arquivo acima de 1,5 GB: remux em memória ignorado para evitar falta de RAM. Faixa salva no formato original (use FFmpeg se desejar converter).'
    };
  }

  // Case 1: Dual track (Video + Audio) -> merge into single MP4
  if (videoBlob && audioBlob) {
    if (videoContainer === 'webm' || audioContainer === 'weba' || audioContainer === 'webm') {
      return {
        blob: videoBlob,
        audioBlob,
        ext: videoContainer || 'webm',
        remuxed: false,
        warning: 'Streams WebM (VP9/Opus) não podem ser mesclados em MP4 sem recodificação; salve as faixas separadamente ou use FFmpeg.'
      };
    }

    try {
      const [vBuf, aBuf] = await Promise.all([
        videoBlob.arrayBuffer().then((b) => new Uint8Array(b)),
        audioBlob.arrayBuffer().then((b) => new Uint8Array(b))
      ]);
      const vTracks = extractTracksFromBuffer(vBuf, videoContainer);
      const aTracks = extractTracksFromBuffer(aBuf, audioContainer);
      const videoTrack = vTracks.find((t) => t.handlerType === 'vide') || vTracks[0];
      const audioTrack = aTracks.find((t) => t.handlerType === 'soun') || aTracks[0];

      if (!videoTrack || !audioTrack) {
        throw new Error('Faixa de vídeo ou áudio incompatível para mesclagem MP4.');
      }

      const merged = createMp4FromTracks([videoTrack, audioTrack]);
      return {
        blob: merged,
        audioBlob: null,
        ext: 'mp4',
        remuxed: true,
        warning: ''
      };
    } catch (err) {
      return {
        blob: videoBlob,
        audioBlob,
        ext: videoContainer || 'ts',
        remuxed: false,
        warning: `Não foi possível mesclar automaticamente (${err?.message || 'codec incompatível'}). Vídeo salvo no formato original.`
      };
    }
  }

  // Case 2: Single track remux to seekable MP4
  if (videoBlob && remuxToMp4 && videoContainer !== 'webm' && videoContainer !== 'weba') {
    try {
      const raw = new Uint8Array(await videoBlob.arrayBuffer());
      if (videoContainer === 'ts') {
        const mp4Blob = remuxTsToMp4(raw);
        return { blob: mp4Blob, audioBlob: null, ext: 'mp4', remuxed: true, warning: '' };
      }
      if (videoContainer === 'mp4') {
        const mp4Blob = remuxFmp4ToMp4(raw);
        return { blob: mp4Blob, audioBlob: null, ext: 'mp4', remuxed: true, warning: '' };
      }
      if (videoContainer === 'm4a') {
        const mp4Blob = remuxFmp4ToMp4(raw);
        return {
          blob: new Blob([mp4Blob], { type: 'audio/mp4' }),
          audioBlob: null,
          ext: 'm4a',
          remuxed: true,
          warning: ''
        };
      }
      if (videoContainer === 'aac') {
        const track = createTrackFromAdts(raw);
        const m4aBlob = createMp4FromTracks([track]);
        return {
          blob: new Blob([m4aBlob], { type: 'audio/mp4' }),
          audioBlob: null,
          ext: 'm4a',
          remuxed: true,
          warning: ''
        };
      }
    } catch (err) {
      return {
        blob: videoBlob,
        audioBlob: null,
        ext: videoContainer || 'ts',
        remuxed: false,
        warning: `Remux automático para MP4 ignorado (${err?.message || 'formato não suportado'}). Salvo no container original (.${videoContainer || 'ts'}).`
      };
    }
  }

  return {
    blob: videoBlob,
    audioBlob: null,
    ext: videoContainer || 'ts',
    remuxed: false,
    warning: ''
  };
}

export class HlsDownloadEngine {
  /**
   * @param {object} playlist - Parsed media playlist (from parseM3U8 or parseMPD)
   * @param {object} options
   * @param {number} [options.concurrency=5]
   * @param {number} [options.maxRetries=3]
   * @param {boolean} [options.includeCredentials=true]
   * @param {typeof fetch} [options.fetchFn]
   * @param {object|null} [options.streamWriter=null]
   * @param {(progress: object) => void} [options.onProgress]
   */
  constructor(playlist, options = {}) {
    if (!playlist || playlist.type !== 'media') {
      throw new Error('Playlist de mídia inválida.');
    }
    if (playlist.hasDrm) {
      throw new Error('Este stream utiliza DRM e não pode ser baixado.');
    }

    this.playlist = playlist;
    const rawConcurrency = Number(options.concurrency ?? 5);
    this.concurrency = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.min(10, Math.floor(rawConcurrency)))
      : 5;
    const rawRetries = Number(options.maxRetries ?? 3);
    this.maxRetries = Number.isFinite(rawRetries)
      ? Math.max(0, Math.min(6, Math.floor(rawRetries)))
      : 3;

    this.includeCredentials = options.includeCredentials !== false;
    this.customFetchFn = options.fetchFn || null;
    this.streamWriter = options.streamWriter || null;
    this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};

    this.abortController = new AbortController();
    this.paused = false;
    this.pauseResolvers = [];

    this.keyCache = new Map();
    this.mapCache = new Map();

    this.chunks = new Map();
    this.failedIndices = new Set();
    this.completedCount = 0;
    this.downloadedBytes = 0;
    this.startTime = 0;
    this.lastProgressEmit = 0;

    this.nextFlushIndex = 0;
    this.lastWrittenMapKey = '';
    this.flushChain = Promise.resolve();
  }

  pause() {
    this.paused = true;
    this.emitProgress('paused', true);
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    const resolvers = this.pauseResolvers.splice(0);
    for (const r of resolvers) r();
    this.emitProgress('downloading', true);
  }

  cancel() {
    this.abortController.abort();
    const resolvers = this.pauseResolvers.splice(0);
    for (const r of resolvers) r();
    this.emitProgress('cancelled', true);
  }

  async waitIfPaused() {
    if (this.abortController.signal.aborted) {
      throw new DOMException('Download cancelado.', 'AbortError');
    }
    if (!this.paused) return;
    await new Promise((resolve) => {
      this.pauseResolvers.push(resolve);
    });
    if (this.abortController.signal.aborted) {
      throw new DOMException('Download cancelado.', 'AbortError');
    }
  }

  async performFetch(url, headers) {
    if (this.customFetchFn) {
      return this.customFetchFn(url, {
        headers,
        signal: this.abortController.signal
      });
    }

    const baseInit = {
      headers,
      signal: this.abortController.signal
    };

    if (this.includeCredentials) {
      try {
        return await globalThis.fetch(url, { ...baseInit, credentials: 'include' });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // Fallback if server rejects credentials with wildcard CORS
        return await globalThis.fetch(url, { ...baseInit, credentials: 'omit' });
      }
    }

    return globalThis.fetch(url, baseInit);
  }

  async fetchBinary(url, byteRange = null) {
    const headers = {};
    if (byteRange) {
      headers.Range = `bytes=${byteRange.offset}-${byteRange.end}`;
    }

    const response = await this.performFetch(url, headers);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ao baixar segmento.`);
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  async getCryptoKey(keyUri) {
    if (!keyUri) {
      throw new Error('URI da chave AES-128 ausente na playlist.');
    }
    if (!this.keyCache.has(keyUri)) {
      const promise = (async () => {
        const keyBytes = await this.fetchBinary(keyUri);
        if (keyBytes.byteLength !== 16) {
          throw new Error(`Chave AES-128 com tamanho inesperado (${keyBytes.byteLength} bytes).`);
        }
        return crypto.subtle.importKey(
          'raw',
          keyBytes,
          { name: 'AES-CBC' },
          false,
          ['decrypt']
        );
      })().catch((err) => {
        if (this.keyCache.get(keyUri) === promise) this.keyCache.delete(keyUri);
        throw err;
      });
      this.keyCache.set(keyUri, promise);
    }
    return this.keyCache.get(keyUri);
  }

  async getMapBytes(map) {
    const key = mapKeyOf(map);
    if (!key) return null;
    if (!this.mapCache.has(key)) {
      const promise = this.fetchBinary(map.uri, map.byteRange).catch((err) => {
        if (this.mapCache.get(key) === promise) this.mapCache.delete(key);
        throw err;
      });
      this.mapCache.set(key, promise);
    }
    return this.mapCache.get(key);
  }

  async fetchInitSegmentWithRetry(map) {
    let lastError = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.waitIfPaused();
      try {
        return await this.getMapBytes(map);
      } catch (err) {
        if (err?.name === 'AbortError' || this.abortController.signal.aborted) throw err;
        lastError = err;
        if (attempt < this.maxRetries) {
          await sleep(400 * Math.pow(2, attempt), this.abortController.signal);
        }
      }
    }
    throw lastError || new Error('Falha ao baixar segmento de inicialização.');
  }

  async downloadSegmentWithRetry(segment) {
    let lastError = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.waitIfPaused();

      try {
        let data = await this.fetchBinary(segment.uri, segment.byteRange);

        if (segment.key && segment.key.method === 'AES-128') {
          const cryptoKey = await this.getCryptoKey(segment.key.uri);
          const decrypted = await crypto.subtle.decrypt(
            { name: 'AES-CBC', iv: segment.key.iv },
            cryptoKey,
            data
          );
          data = new Uint8Array(decrypted);
        }

        return data;
      } catch (err) {
        if (err?.name === 'AbortError' || this.abortController.signal.aborted) {
          throw err;
        }
        lastError = err;
        if (attempt < this.maxRetries) {
          const delayMs = 450 * Math.pow(2, attempt);
          await sleep(delayMs, this.abortController.signal);
        }
      }
    }

    throw lastError || new Error(`Falha ao baixar segmento #${segment.index}`);
  }

  enqueueStreamFlush() {
    if (!this.streamWriter) return Promise.resolve();

    this.flushChain = this.flushChain.then(async () => {
      const segments = this.playlist.segments;
      while (this.nextFlushIndex < segments.length) {
        if (this.abortController.signal.aborted) return;

        if (this.failedIndices.has(this.nextFlushIndex)) {
          this.nextFlushIndex++;
          continue;
        }

        if (!this.chunks.has(this.nextFlushIndex)) {
          break;
        }

        const seg = segments[this.nextFlushIndex];
        const segMap = seg.map || this.playlist.initSegment;
        const mKey = mapKeyOf(segMap);

        if (mKey && mKey !== this.lastWrittenMapKey) {
          const mapBytes = await this.getMapBytes(segMap);
          if (mapBytes) {
            await this.streamWriter.write(mapBytes);
          }
          this.lastWrittenMapKey = mKey;
        }

        const chunk = this.chunks.get(this.nextFlushIndex);
        this.chunks.delete(this.nextFlushIndex);
        await this.streamWriter.write(chunk);
        this.nextFlushIndex++;
      }
    });

    return this.flushChain;
  }

  emitProgress(status, force = false) {
    const now = Date.now();
    if (!force && now - this.lastProgressEmit < 140) return;
    this.lastProgressEmit = now;

    const total = this.playlist.segments.length;
    const done = this.completedCount + this.failedIndices.size;
    const elapsedSec = Math.max(0.05, (now - this.startTime) / 1000);
    const speedBps = this.downloadedBytes / elapsedSec;
    const avgSegSize = this.completedCount > 0 ? this.downloadedBytes / this.completedCount : 0;
    const remainingSegs = Math.max(0, total - done);
    const etaSeconds =
      speedBps > 0 && avgSegSize > 0
        ? (remainingSegs * avgSegSize) / speedBps
        : null;

    this.onProgress({
      status,
      completed: this.completedCount,
      failed: this.failedIndices.size,
      total,
      percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 100,
      downloadedBytes: this.downloadedBytes,
      speedBps,
      etaSeconds
    });
  }

  async run() {
    const segments = this.playlist.segments;
    if (!segments || segments.length === 0) {
      throw new Error('A playlist não contém segmentos de mídia.');
    }

    this.startTime = Date.now();
    this.emitProgress('downloading', true);

    if (this.playlist.initSegment) {
      await this.fetchInitSegmentWithRetry(this.playlist.initSegment);
    }

    let cursor = 0;

    const worker = async () => {
      while (true) {
        await this.waitIfPaused();
        const idx = cursor++;
        if (idx >= segments.length) break;

        const seg = segments[idx];
        try {
          const data = await this.downloadSegmentWithRetry(seg);
          this.chunks.set(idx, data);
          this.completedCount++;
          this.downloadedBytes += data.byteLength;
          if (this.streamWriter) {
            await this.enqueueStreamFlush();
          }
          this.emitProgress('downloading', false);
        } catch (err) {
          if (err?.name === 'AbortError' || this.abortController.signal.aborted) {
            throw err;
          }
          this.failedIndices.add(idx);
          if (this.streamWriter) {
            await this.enqueueStreamFlush();
          }
          this.emitProgress('downloading', true);
        }
      }
    };

    try {
      const workerCount = Math.min(this.concurrency, segments.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (this.completedCount === 0) {
        throw new Error('Nenhum segmento pôde ser baixado.');
      }

      if (this.streamWriter) {
        await this.enqueueStreamFlush();
        await this.streamWriter.close();
        this.emitProgress('completed', true);
        return {
          mode: 'stream',
          blob: null,
          completed: this.completedCount,
          failed: this.failedIndices.size,
          total: segments.length,
          downloadedBytes: this.downloadedBytes,
          container: this.playlist.container || 'ts'
        };
      }

      const parts = [];
      let lastMapKey = '';
      for (let i = 0; i < segments.length; i++) {
        if (!this.chunks.has(i)) continue;
        const seg = segments[i];
        const segMap = seg.map || this.playlist.initSegment;
        const mKey = mapKeyOf(segMap);
        if (mKey && mKey !== lastMapKey) {
          const mapBytes = await this.getMapBytes(segMap);
          if (mapBytes) parts.push(mapBytes);
          lastMapKey = mKey;
        }
        parts.push(this.chunks.get(i));
      }

      const container = this.playlist.container || 'ts';
      const mimeType =
        container === 'mp4'
          ? 'video/mp4'
          : container === 'm4a'
            ? 'audio/mp4'
            : container === 'webm'
              ? 'video/webm'
              : container === 'weba'
                ? 'audio/webm'
                : container === 'aac'
                  ? 'audio/aac'
                  : 'video/mp2t';

      const blob = new Blob(parts, { type: mimeType });
      this.chunks.clear();
      this.emitProgress('completed', true);

      return {
        mode: 'blob',
        blob,
        completed: this.completedCount,
        failed: this.failedIndices.size,
        total: segments.length,
        downloadedBytes: this.downloadedBytes,
        container
      };
    } catch (err) {
      if (this.streamWriter && typeof this.streamWriter.abort === 'function') {
        try {
          await this.streamWriter.abort();
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }
}

/**
 * High-level controller that downloads a video playlist + optional separate audio playlist,
 * tracks unified progress, supports pause/resume/cancel, and automatically remuxes/merges into MP4.
 */
export class DualTrackDownloadJob {
  constructor({ videoPlaylist, audioPlaylist = null, options = {} }) {
    this.videoPlaylist = videoPlaylist;
    this.audioPlaylist = audioPlaylist;
    this.options = options;
    this.currentEngine = null;
    this.paused = false;
    this.cancelled = false;
  }

  pause() {
    this.paused = true;
    if (this.currentEngine) this.currentEngine.pause();
  }

  resume() {
    this.paused = false;
    if (this.currentEngine) this.currentEngine.resume();
  }

  cancel() {
    this.cancelled = true;
    if (this.currentEngine) this.currentEngine.cancel();
  }

  async run() {
    const onProgress = this.options.onProgress || (() => {});
    const totalVideoSegs = this.videoPlaylist.segments.length;
    const totalAudioSegs = this.audioPlaylist ? this.audioPlaylist.segments.length : 0;
    const grandTotal = totalVideoSegs + totalAudioSegs;

    let videoBytes = 0;

    // 1. Download video track
    this.currentEngine = new HlsDownloadEngine(this.videoPlaylist, {
      ...this.options,
      // Only allow streaming disk writer if single-track & no remux needed
      streamWriter: (!this.audioPlaylist && !this.options.remuxToMp4) ? this.options.streamWriter : null,
      onProgress: (p) => {
        videoBytes = p.downloadedBytes;
        const done = p.completed + p.failed;
        onProgress({
          ...p,
          phase: this.audioPlaylist ? 'video' : 'single',
          completed: p.completed,
          total: grandTotal,
          percent: grandTotal > 0 ? Math.min(99, Math.round((done / grandTotal) * 100)) : p.percent
        });
      }
    });

    if (this.paused) this.currentEngine.pause();
    if (this.cancelled) throw new DOMException('Download cancelado.', 'AbortError');

    const videoRes = await this.currentEngine.run();
    if (videoRes.mode === 'stream') {
      return {
        mode: 'stream',
        blob: null,
        audioBlob: null,
        ext: videoRes.container,
        remuxed: false,
        warning: '',
        completed: videoRes.completed,
        failed: videoRes.failed,
        total: videoRes.total,
        downloadedBytes: videoRes.downloadedBytes
      };
    }

    // 2. Download separate audio track (if present)
    let audioRes = null;
    if (this.audioPlaylist) {
      if (this.cancelled) throw new DOMException('Download cancelado.', 'AbortError');

      this.currentEngine = new HlsDownloadEngine(this.audioPlaylist, {
        ...this.options,
        streamWriter: null,
        onProgress: (p) => {
          const done = totalVideoSegs + p.completed + p.failed;
          onProgress({
            ...p,
            phase: 'audio',
            completed: videoRes.completed + p.completed,
            failed: videoRes.failed + p.failed,
            total: grandTotal,
            downloadedBytes: videoBytes + p.downloadedBytes,
            percent: grandTotal > 0 ? Math.min(99, Math.round((done / grandTotal) * 100)) : 99
          });
        }
      });

      if (this.paused) this.currentEngine.pause();
      audioRes = await this.currentEngine.run();
    }

    this.currentEngine = null;

    // 3. Remux / Merge to seekable MP4
    onProgress({
      status: 'muxing',
      phase: 'muxing',
      completed: videoRes.completed + (audioRes?.completed || 0),
      failed: videoRes.failed + (audioRes?.failed || 0),
      total: grandTotal,
      percent: 99,
      downloadedBytes: videoRes.downloadedBytes + (audioRes?.downloadedBytes || 0),
      speedBps: 0,
      etaSeconds: 0
    });

    const muxed = await remuxOrMergeBlobs({
      videoBlob: videoRes.blob,
      videoContainer: videoRes.container,
      audioBlob: audioRes?.blob || null,
      audioContainer: audioRes?.container || 'm4a',
      remuxToMp4: this.options.remuxToMp4 !== false
    });

    onProgress({
      status: 'completed',
      phase: 'done',
      completed: videoRes.completed + (audioRes?.completed || 0),
      failed: videoRes.failed + (audioRes?.failed || 0),
      total: grandTotal,
      percent: 100,
      downloadedBytes: muxed.blob ? muxed.blob.size : videoRes.downloadedBytes,
      speedBps: 0,
      etaSeconds: 0
    });

    return {
      mode: 'blob',
      blob: muxed.blob,
      audioBlob: muxed.audioBlob,
      ext: muxed.ext,
      remuxed: muxed.remuxed,
      warning: muxed.warning,
      completed: videoRes.completed + (audioRes?.completed || 0),
      failed: videoRes.failed + (audioRes?.failed || 0),
      total: grandTotal,
      downloadedBytes: muxed.blob ? muxed.blob.size : videoRes.downloadedBytes
    };
  }
}

export { concatU8 };
