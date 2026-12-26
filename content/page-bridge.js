// content/page-bridge.js
// Runs in ISOLATED world at document_start:
// - Bridges MAIN-world mse-hook.js with the extension service worker.
// - Performs deep DOM scanning (video, audio, subtitles, OpenGraph/JSON-LD, thumbnails, image gallery).
// - Performs lossless in-page MP4 muxing for MSE captured video+audio buffers (zero serialization overhead).

(function initOpenVdhPageBridge() {
  if (window.__OPENVDH_BRIDGE_INIT__) return;
  window.__OPENVDH_BRIDGE_INIT__ = true;

  const CHANNEL = '__OPENVDH_BRIDGE__';
  const pendingExports = new Map();
  let lastMseStats = {
    enabled: false,
    videoBytes: 0,
    audioBytes: 0,
    videoChunks: 0,
    audioChunks: 0,
    videoMime: '',
    audioMime: ''
  };

  function postToPage(type, payload = {}) {
    window.postMessage({ channel: CHANNEL, direction: 'to-page', type, ...payload }, '*');
  }

  function safeSendRuntime(payload) {
    try {
      chrome.runtime.sendMessage(payload, () => {
        // Consume lastError silently if service worker isn't listening
        void chrome.runtime.lastError;
      });
    } catch {
      // Extension context may be invalidated after reload
    }
  }

  function sanitizeSimpleFilename(title, ext) {
    const clean = String(title || 'video-mse')
      .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '')
      .slice(0, 100);
    return `${clean || 'video-mse'}.${ext}`;
  }

  function triggerLocalDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  async function handleMseExportReady(msg) {
    const resolver = pendingExports.get(msg.requestId);
    if (!resolver) return;
    pendingExports.delete(msg.requestId);

    const { videoBlob, audioBlob, videoMime = '', audioMime = '', pageTitle = 'video-mse' } = msg;
    if (!videoBlob && !audioBlob) {
      if (resolver) resolver({ ok: false, error: 'Nenhum buffer MSE capturado ainda. Dê play no vídeo primeiro.' });
      return;
    }

    try {
      const isMp4Video = !videoBlob || videoMime.includes('mp4');
      const isMp4Audio = !audioBlob || audioMime.includes('mp4');

      if (isMp4Video && isMp4Audio) {
        const muxer = await import(chrome.runtime.getURL('shared/mp4-muxer.js'));
        let finalBlob = null;
        let ext = 'mp4';

        if (videoBlob && audioBlob) {
          const [vBuf, aBuf] = await Promise.all([
            videoBlob.arrayBuffer().then((b) => new Uint8Array(b)),
            audioBlob.arrayBuffer().then((b) => new Uint8Array(b))
          ]);
          finalBlob = muxer.mergeMp4VideoAudio(vBuf, aBuf);
        } else if (videoBlob) {
          const vBuf = new Uint8Array(await videoBlob.arrayBuffer());
          finalBlob = muxer.remuxFmp4ToMp4(vBuf);
        } else {
          const aBuf = new Uint8Array(await audioBlob.arrayBuffer());
          finalBlob = new Blob([muxer.remuxFmp4ToMp4(aBuf)], { type: 'audio/mp4' });
          ext = 'm4a';
        }

        const filename = sanitizeSimpleFilename(`${pageTitle} - MSE`, ext);
        triggerLocalDownload(finalBlob, filename);
        if (resolver) resolver({ ok: true, filename, size: finalBlob.size, muxed: true });
        return;
      }

      // Non-MP4 MSE (e.g. WebM VP9/Opus) -> save captured stream(s) cleanly
      if (videoBlob) {
        const ext = videoMime.includes('webm') ? 'webm' : 'mp4';
        triggerLocalDownload(videoBlob, sanitizeSimpleFilename(`${pageTitle} - MSE video`, ext));
      }
      if (audioBlob) {
        const ext = audioMime.includes('webm') ? 'weba' : 'm4a';
        triggerLocalDownload(audioBlob, sanitizeSimpleFilename(`${pageTitle} - MSE audio`, ext));
      }
      if (resolver) {
        resolver({
          ok: true,
          filename: sanitizeSimpleFilename(`${pageTitle} - MSE`, videoMime.includes('webm') ? 'webm' : 'mp4'),
          muxed: false
        });
      }
    } catch (err) {
      // Fallback: never lose user's captured data!
      if (videoBlob) {
        triggerLocalDownload(videoBlob, sanitizeSimpleFilename(`${pageTitle} - MSE raw`, 'mp4'));
      }
      if (audioBlob) {
        triggerLocalDownload(audioBlob, sanitizeSimpleFilename(`${pageTitle} - MSE audio`, 'm4a'));
      }
      if (resolver) {
        resolver({
          ok: true,
          warning: `Mux automático falhou (${err?.message || 'erro'}). Faixas brutas salvas separadamente.`
        });
      }
    }
  }

  // Listen to MAIN world messages
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL || msg.direction !== 'to-ext') return;

    if (msg.type === 'SYNTHETIC_MANIFEST') {
      safeSendRuntime({
        action: 'RECORD_SYNTHETIC_MANIFEST',
        protocol: msg.protocol,
        blobUrl: msg.blobUrl,
        baseUrl: msg.baseUrl || location.href,
        pageTitle: msg.pageTitle || document.title || '',
        text: msg.text
      });
    } else if (msg.type === 'MSE_STATS') {
      lastMseStats = {
        enabled: Boolean(msg.enabled),
        videoBytes: msg.videoBytes || 0,
        audioBytes: msg.audioBytes || 0,
        videoChunks: msg.videoChunks || 0,
        audioChunks: msg.audioChunks || 0,
        videoMime: msg.videoMime || '',
        audioMime: msg.audioMime || ''
      };
      safeSendRuntime({
        action: 'UPDATE_MSE_STATS',
        stats: lastMseStats
      });
    } else if (msg.type === 'MSE_EXPORT_READY') {
      handleMseExportReady(msg);
    }
  });

  // ---------- Deep Page Media / Subtitles / Gallery Collector ----------
  function parseSrcsetBestUrl(srcset) {
    if (!srcset) return '';
    let bestUrl = '';
    let bestScore = -1;
    for (const part of srcset.split(',')) {
      const tokens = part.trim().split(/\s+/);
      const url = tokens[0];
      if (!url) continue;
      let score = 1;
      if (tokens[1]) {
        const m = /^(\d+(?:\.\d+)?)(w|x)$/i.exec(tokens[1]);
        if (m) score = m[2].toLowerCase() === 'w' ? Number(m[1]) : Number(m[1]) * 1000;
      }
      if (score > bestScore) {
        bestScore = score;
        bestUrl = url;
      }
    }
    return bestUrl;
  }

  function resolveAbs(url) {
    if (!url) return '';
    try {
      const resolved = new URL(url, location.href).href;
      return /^https?:\/\//i.test(resolved) ? resolved : '';
    } catch {
      return '';
    }
  }

  function collectDeepPageMedia(minImagePx = 200) {
    const media = [];
    const subtitles = [];
    const images = [];
    const seenMedia = new Set();
    const seenSubs = new Set();
    const seenImages = new Set();
    let mseCount = 0;

    // Best page thumbnail (og:image / twitter:image / video poster)
    const ogImg =
      document.querySelector('meta[property="og:image"]')?.getAttribute('content') ||
      document.querySelector('meta[name="twitter:image"]')?.getAttribute('content') ||
      '';
    let pageThumbnail = resolveAbs(ogImg);

    // 1. <video>, <audio>, <source>, <track>
    for (const video of document.querySelectorAll('video')) {
      const poster = resolveAbs(video.poster || '');
      if (poster && !pageThumbnail) pageThumbnail = poster;

      const urls = new Set();
      if (video.currentSrc) urls.add(video.currentSrc);
      if (video.src) urls.add(video.src);
      for (const s of video.querySelectorAll('source')) {
        if (s.src) urls.add(s.src);
      }

      for (const raw of urls) {
        if (raw.startsWith('blob:')) {
          mseCount++;
          continue;
        }
        const abs = resolveAbs(raw);
        if (!abs || seenMedia.has(abs)) continue;
        seenMedia.add(abs);
        media.push({
          url: abs,
          tag: 'video',
          width: video.videoWidth || null,
          height: video.videoHeight || null,
          duration: Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null,
          thumbnail: poster || pageThumbnail,
          pageTitle: document.title || '',
          pageUrl: location.href
        });
      }

      // Embedded <track> subtitles
      for (const track of video.querySelectorAll('track')) {
        const abs = resolveAbs(track.src || '');
        if (!abs || seenSubs.has(abs)) continue;
        seenSubs.add(abs);
        subtitles.push({
          url: abs,
          label: track.label || track.srclang || 'Legenda',
          lang: track.srclang || '',
          pageTitle: document.title || '',
          pageUrl: location.href
        });
      }
    }

    for (const audio of document.querySelectorAll('audio')) {
      const urls = new Set();
      if (audio.currentSrc) urls.add(audio.currentSrc);
      if (audio.src) urls.add(audio.src);
      for (const s of audio.querySelectorAll('source')) {
        if (s.src) urls.add(s.src);
      }
      for (const raw of urls) {
        const abs = resolveAbs(raw);
        if (!abs || seenMedia.has(abs)) continue;
        seenMedia.add(abs);
        media.push({
          url: abs,
          tag: 'audio',
          width: null,
          height: null,
          duration: Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null,
          thumbnail: pageThumbnail,
          pageTitle: document.title || '',
          pageUrl: location.href
        });
      }
    }

    // 2. OpenGraph / Twitter meta stream URLs
    const metaSelectors = [
      'meta[property="og:video"]',
      'meta[property="og:video:url"]',
      'meta[property="og:video:secure_url"]',
      'meta[name="twitter:player:stream"]'
    ];
    for (const sel of metaSelectors) {
      for (const m of document.querySelectorAll(sel)) {
        const abs = resolveAbs(m.getAttribute('content') || '');
        if (!abs || seenMedia.has(abs)) continue;
        // Only direct video/playlist URLs (skip HTML embed player pages)
        if (/\.(mp4|webm|m3u8|mpd|mov|mkv)(\?|#|$)/i.test(abs)) {
          seenMedia.add(abs);
          media.push({
            url: abs,
            tag: 'video',
            thumbnail: pageThumbnail,
            pageTitle: document.title || '',
            pageUrl: location.href
          });
        }
      }
    }

    // 3. JSON-LD VideoObject contentUrl
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent || '');
        const nodes = Array.isArray(data) ? data : (data['@graph'] || [data]);
        for (const node of nodes) {
          if (!node || typeof node !== 'object') continue;
          const typeStr = String(node['@type'] || '').toLowerCase();
          if (typeStr.includes('video') && node.contentUrl) {
            const abs = resolveAbs(String(node.contentUrl));
            if (abs && !seenMedia.has(abs) && /\.(mp4|webm|m3u8|mpd|mov)(\?|#|$)/i.test(abs)) {
              seenMedia.add(abs);
              const thumb = Array.isArray(node.thumbnailUrl)
                ? resolveAbs(node.thumbnailUrl[0])
                : resolveAbs(node.thumbnailUrl || '');
              media.push({
                url: abs,
                tag: 'video',
                thumbnail: thumb || pageThumbnail,
                pageTitle: node.name || document.title || '',
                pageUrl: location.href
              });
            }
          }
        }
      } catch {
        // Ignore invalid JSON-LD
      }
    }

    // 4. High-res Gallery Images (top frame or large embedded galleries)
    const minPx = Math.max(80, Number(minImagePx) || 200);
    for (const img of document.querySelectorAll('img')) {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < minPx && h < minPx) continue;

      const bestSrc =
        parseSrcsetBestUrl(img.srcset) ||
        img.currentSrc ||
        img.src ||
        img.dataset?.src ||
        img.dataset?.original ||
        '';
      const abs = resolveAbs(bestSrc);
      if (!abs || seenImages.has(abs)) continue;
      seenImages.add(abs);

      images.push({
        url: abs,
        width: w,
        height: h,
        alt: (img.alt || '').trim().slice(0, 80)
      });
      if (images.length >= 120) break;
    }

    return {
      media,
      subtitles,
      images,
      mseCount,
      mseStats: lastMseStats,
      pageThumbnail,
      pageTitle: document.title || '',
      pageUrl: location.href
    };
  }

  // Expose collector in isolated world so service worker can query all frames cleanly
  window.__OPENVDH_COLLECT_MEDIA__ = collectDeepPageMedia;

  // Listen to commands from popup / service worker
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.action) return false;

    if (message.action === 'COLLECT_DEEP_PAGE_MEDIA') {
      sendResponse({ ok: true, data: collectDeepPageMedia(message.minImagePx) });
      return false;
    }

    if (message.action === 'MSE_SET_ENABLED') {
      postToPage('MSE_SET_ENABLED', { enabled: Boolean(message.enabled) });
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === 'MSE_CLEAR') {
      postToPage('MSE_CLEAR');
      sendResponse({ ok: true });
      return false;
    }

    if (message.action === 'MSE_GET_STATS') {
      postToPage('MSE_GET_STATS');
      sendResponse({ ok: true, stats: lastMseStats });
      return false;
    }

    if (message.action === 'MSE_EXPORT') {
      const requestId = crypto.randomUUID
        ? crypto.randomUUID()
        : `exp_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      const timeout = setTimeout(() => {
        if (pendingExports.has(requestId)) {
          pendingExports.delete(requestId);
          sendResponse({ ok: false, error: 'Tempo esgotado ao exportar buffer MSE.' });
        }
      }, 30_000);

      pendingExports.set(requestId, (res) => {
        clearTimeout(timeout);
        sendResponse(res);
      });

      postToPage('MSE_EXPORT', { requestId });
      return true; // Async response
    }

    return false;
  });
})();
