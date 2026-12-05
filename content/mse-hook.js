// content/mse-hook.js
// Runs in MAIN world at document_start:
// 1. Passively detects synthetic Blob playlists (#EXTM3U / <MPD) created via URL.createObjectURL.
// 2. Provides opt-in MediaSource (MSE) SourceBuffer recorder for blob-only video players.

(function initOpenVdhMainHook() {
  if (window.__OPENVDH_MAIN_HOOKED__) return;
  window.__OPENVDH_MAIN_HOOKED__ = true;

  const CHANNEL = '__OPENVDH_BRIDGE__';
  const SESSION_KEY = '__openvdh_mse_capture_enabled__';
  const MAX_BUFFER_BYTES = 1024 * 1024 * 1024; // 1 GB safety cap per track

  let captureEnabled = false;
  try {
    captureEnabled = sessionStorage.getItem(SESSION_KEY) === '1';
  } catch {
    captureEnabled = false;
  }

  // Recorded tracks keyed by kind ('video' | 'audio')
  const recorder = {
    video: { mime: '', chunks: [], bytes: 0 },
    audio: { mime: '', chunks: [], bytes: 0 }
  };

  let lastStatsEmit = 0;

  function postToBridge(type, payload = {}) {
    try {
      window.postMessage({ channel: CHANNEL, direction: 'to-ext', type, ...payload }, '*');
    } catch {
      // ignore cross-origin postMessage restrictions
    }
  }

  function emitStats(force = false) {
    const now = Date.now();
    if (!force && now - lastStatsEmit < 400) return;
    lastStatsEmit = now;
    postToBridge('MSE_STATS', {
      enabled: captureEnabled,
      videoBytes: recorder.video.bytes,
      audioBytes: recorder.audio.bytes,
      videoChunks: recorder.video.chunks.length,
      audioChunks: recorder.audio.chunks.length,
      videoMime: recorder.video.mime,
      audioMime: recorder.audio.mime
    });
  }

  function clearRecorder() {
    recorder.video = { mime: '', chunks: [], bytes: 0 };
    recorder.audio = { mime: '', chunks: [], bytes: 0 };
    emitStats(true);
  }

  // ---------- 1. Passive Synthetic Blob Manifest Detection ----------
  const origCreateObjectURL = URL.createObjectURL;
  if (typeof origCreateObjectURL === 'function') {
    URL.createObjectURL = function patchedCreateObjectURL(obj) {
      const resultUrl = origCreateObjectURL.apply(this, arguments);
      try {
        if (obj instanceof Blob && obj.size >= 24 && obj.size <= 3 * 1024 * 1024) {
          const t = (obj.type || '').toLowerCase();
          const mayBeManifest =
            !t ||
            t.includes('mpegurl') ||
            t.includes('dash') ||
            t.includes('xml') ||
            t.includes('text') ||
            t.includes('octet-stream');

          if (mayBeManifest && typeof obj.slice === 'function') {
            obj
              .slice(0, 256)
              .text()
              .then((head) => {
                const trimmed = head.trim();
                const isHls = trimmed.includes('#EXTM3U');
                const isDash = /<MPD[\s>]/i.test(trimmed);
                if (!isHls && !isDash) return;
                return obj.text().then((fullText) => {
                  postToBridge('SYNTHETIC_MANIFEST', {
                    protocol: isHls ? 'hls' : 'dash',
                    blobUrl: resultUrl,
                    baseUrl: location.href,
                    pageTitle: document.title || '',
                    text: fullText
                  });
                });
              })
              .catch(() => {});
          }
        }
      } catch {
        // Never disrupt the host page
      }
      return resultUrl;
    };
  }

  // ---------- 2. Opt-in MediaSource / SourceBuffer Capture ----------
  function patchMediaSourceCtor(Ctor) {
    if (!Ctor || !Ctor.prototype || !Ctor.prototype.addSourceBuffer) return;
    const origAddSourceBuffer = Ctor.prototype.addSourceBuffer;

    Ctor.prototype.addSourceBuffer = function patchedAddSourceBuffer(mimeType) {
      const sb = origAddSourceBuffer.apply(this, arguments);
      try {
        const mime = String(mimeType || '').toLowerCase();
        const kind = mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : null;

        if (kind && sb && typeof sb.appendBuffer === 'function' && !sb.__openvdhPatched) {
          sb.__openvdhPatched = true;
          const origAppend = sb.appendBuffer;

          sb.appendBuffer = function patchedAppendBuffer(data) {
            if (captureEnabled && data) {
              try {
                let copy = null;
                if (data instanceof ArrayBuffer) {
                  copy = new Uint8Array(data.slice(0));
                } else if (ArrayBuffer.isView(data)) {
                  copy = new Uint8Array(
                    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
                  );
                }
                if (copy && copy.byteLength > 0) {
                  const bucket = recorder[kind];
                  if (bucket.bytes + copy.byteLength <= MAX_BUFFER_BYTES) {
                    if (!bucket.mime) bucket.mime = mime;
                    bucket.chunks.push(copy);
                    bucket.bytes += copy.byteLength;
                    emitStats(false);
                  }
                }
              } catch {
                // Keep playback smooth
              }
            }
            return origAppend.apply(this, arguments);
          };
        }
      } catch {
        // Ignore hook failures
      }
      return sb;
    };
  }

  patchMediaSourceCtor(window.MediaSource);
  if (typeof window.ManagedMediaSource === 'function') {
    patchMediaSourceCtor(window.ManagedMediaSource);
  }

  // ---------- Bridge Control Listener ----------
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'to-page') return;

    if (msg.type === 'MSE_SET_ENABLED') {
      captureEnabled = Boolean(msg.enabled);
      try {
        if (captureEnabled) sessionStorage.setItem(SESSION_KEY, '1');
        else sessionStorage.removeItem(SESSION_KEY);
      } catch {
        // ignore
      }
      emitStats(true);
    } else if (msg.type === 'MSE_GET_STATS') {
      emitStats(true);
    } else if (msg.type === 'MSE_CLEAR') {
      clearRecorder();
    } else if (msg.type === 'MSE_EXPORT') {
      const videoBlob =
        recorder.video.chunks.length > 0
          ? new Blob(recorder.video.chunks, { type: recorder.video.mime || 'video/mp4' })
          : null;
      const audioBlob =
        recorder.audio.chunks.length > 0
          ? new Blob(recorder.audio.chunks, { type: recorder.audio.mime || 'audio/mp4' })
          : null;

      postToBridge('MSE_EXPORT_READY', {
        requestId: msg.requestId || '',
        pageTitle: document.title || 'mse-capture',
        videoMime: recorder.video.mime,
        audioMime: recorder.audio.mime,
        videoBlob,
        audioBlob
      });
    }
  });

  if (captureEnabled) {
    emitStats(true);
  }
})();
