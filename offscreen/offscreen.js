// offscreen/offscreen.js
// Invisible MV3 Offscreen Document engine:
// - Background HLS & DASH downloads (AES-128 + native TS->MP4 remux & Video+Audio MP4 mux)
// - Verified Direct MP4/Audio streaming downloads (magic-byte verified, never saves .htm!)
// - Single-ZIP Batch & Gallery archiver (packs all verified files into 1 .zip download!)

import { parseM3U8 } from '../shared/hls-parser.js';
import { parseMPD } from '../shared/dash-parser.js';
import {
  buildSuggestedFilename,
  detectMediaSignature,
  sanitizeFilename
} from '../shared/media-utils.js';
import { vttToSrt } from '../shared/subtitle-utils.js';
import { DualTrackDownloadJob } from '../downloader/hls-engine.js';
import { pickBestVariant } from '../shared/page-crawler.js';
import { ZipBuilder } from '../shared/zip-builder.js';
import { uploadBlobToGoogleDrive } from '../shared/gdrive-client.js';

const activeJobs = new Map(); // jobId -> { job, dnrRuleIds: Set<number>, cancelled }
const activeBlobUrls = new Map(); // blobUrl -> timerId
const pendingPageStreams = new Map(); // streamId -> (port) => void

if (chrome?.runtime?.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port?.name || !port.name.startsWith('openvdh_pstream_')) return;
    const streamId = port.name.slice('openvdh_pstream_'.length);
    const handler = pendingPageStreams.get(streamId);
    if (handler) {
      pendingPageStreams.delete(streamId);
      handler(port);
    } else {
      try { port.disconnect(); } catch { /* ignore */ }
    }
  });
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function sendToSw(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false });
    });
  });
}

function reportProgress(jobId, patch) {
  sendToSw({ action: 'OFFSCREEN_JOB_PROGRESS', jobId, patch });
}

async function applyDnrForUrls(urls, headers, mediaAccept = false) {
  const res = await sendToSw({
    action: 'OFFSCREEN_SET_DNR',
    urls,
    referer: headers.referer || '',
    origin: headers.origin || '',
    authorization: headers.authorization || '',
    mediaAccept
  });
  return res.ok ? res.ruleId : null;
}

async function removeDnrRule(ruleId) {
  if (!ruleId) return;
  await sendToSw({ action: 'OFFSCREEN_REMOVE_DNR', ruleId });
}

async function fetchManifestViaSw(item, targetUrl = '') {
  const res = await sendToSw({
    action: 'FETCH_MANIFEST_TEXT',
    url: targetUrl || item.url,
    referer: item.referer || '',
    origin: item.origin || '',
    documentUrl: item.documentUrl || '',
    initiator: item.initiator || '',
    authorization: item.authorization || '',
    tabId: item.tabId ?? -1,
    frameId: item.frameId ?? 0,
    syntheticKey: targetUrl ? '' : (item.syntheticKey || '')
  });
  if (!res.ok || !res.text) {
    throw new Error(res.error || 'Falha ao carregar manifesto do stream.');
  }
  return { text: res.text, finalUrl: res.finalUrl || targetUrl || item.url };
}

function collectSampleSegmentUrls(playlist, limit = 8) {
  const urls = [];
  if (!playlist) return urls;
  if (playlist.initSegment?.uri) urls.push(playlist.initSegment.uri);
  const segs = playlist.segments || [];
  for (let i = 0; i < Math.min(limit, segs.length); i++) {
    if (segs[i]?.uri) urls.push(segs[i].uri);
    if (segs[i]?.key?.uri) urls.push(segs[i].key.uri);
  }
  if (segs.length > limit) {
    const last = segs[segs.length - 1];
    if (last?.uri) urls.push(last.uri);
  }
  return urls;
}

async function saveBlobViaSw(jobId, blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  const revokeNow = () => {
    const t = activeBlobUrls.get(blobUrl);
    if (t) clearTimeout(t);
    activeBlobUrls.delete(blobUrl);
    URL.revokeObjectURL(blobUrl);
  };
  const revokeTimer = setTimeout(revokeNow, 300_000);
  activeBlobUrls.set(blobUrl, revokeTimer);

  try {
    const saveRes = await sendToSw({
      action: 'OFFSCREEN_SAVE_BLOB',
      jobId,
      blobUrl,
      filename
    });
    if (!saveRes.ok) {
      revokeNow();
      throw new Error(saveRes.error || 'Falha ao salvar arquivo no navegador.');
    }
    return saveRes;
  } catch (err) {
    revokeNow();
    throw err;
  }
}

/**
 * Delivers a verified final Blob to local disk, Google Drive (resumable 4 MiB chunked upload),
 * or both — reporting live upload speed & progress and supporting pause/resume/cancel.
 */
async function deliverBlob({
  jobId,
  blob,
  baseFilename,
  subfolder = '',
  destination = 'local',
  entry,
  reportUploadProgress = true
}) {
  const dest = destination === 'gdrive' || destination === 'both' ? destination : 'local';
  const localPath = subfolder ? `${subfolder}/${baseFilename}` : baseFilename;
  let driveFile = null;

  if (dest === 'local' || dest === 'both') {
    await saveBlobViaSw(jobId, blob, localPath);
  }

  if (dest === 'gdrive' || dest === 'both') {
    if (entry?.cancelled) throw new DOMException('Upload cancelado.', 'AbortError');
    if (reportUploadProgress) {
      reportProgress(jobId, {
        status: 'uploading',
        phase: 'uploading',
        percent: 0,
        filename: baseFilename,
        downloadedBytes: blob.size,
        uploadedBytes: 0
      });
    }

    const ctx = await sendToSw({
      action: 'GDRIVE_GET_UPLOAD_CONTEXT',
      subfolder,
      forceRefresh: false
    });
    if (!ctx?.ok || !ctx.accessToken) {
      throw new Error(ctx?.error || 'Google Drive não conectado. Conecte sua conta nas configurações.');
    }

    const uploadCtrl = new AbortController();
    entry?.registerSubJob({
      cancel: () => uploadCtrl.abort(),
      pause: () => {},
      resume: () => {}
    });

    driveFile = await uploadBlobToGoogleDrive({
      blob,
      filename: baseFilename,
      mimeType: blob.type || 'application/octet-stream',
      accessToken: ctx.accessToken,
      folderId: ctx.folderId || '',
      signal: uploadCtrl.signal,
      waitIfPaused: () => (entry ? entry.waitIfPaused() : Promise.resolve()),
      onTokenExpired: async () => {
        const refreshed = await sendToSw({
          action: 'GDRIVE_GET_UPLOAD_CONTEXT',
          subfolder,
          forceRefresh: true
        });
        return refreshed?.ok ? refreshed.accessToken : '';
      },
      onProgress: (p) => {
        if (!reportUploadProgress) return;
        reportProgress(jobId, {
          status: entry?.paused ? 'paused' : 'uploading',
          phase: 'uploading',
          percent: p.percent,
          uploadedBytes: p.uploadedBytes,
          downloadedBytes: p.totalBytes,
          speedBps: p.speedBps,
          etaSeconds: p.etaSeconds
        });
      }
    });
  }

  return {
    filename: dest === 'gdrive' ? baseFilename : localPath,
    driveFileId: driveFile?.id || '',
    driveWebViewLink: driveFile?.webViewLink || ''
  };
}

// ---------- Reusable Core Downloaders (return verified Blobs) ----------

async function downloadStreamToBlob({
  item,
  settings = {},
  preselectedVariantUrl = '',
  preselectedTrackId = '',
  preferredQuality = 'best',
  entry,
  onProgress = () => {}
}) {
  const headerInfo = {
    referer: item.referer || item.documentUrl || (item.initiator ? `${item.initiator}/` : ''),
    origin: item.origin || '',
    authorization: item.authorization || ''
  };

  const { text, finalUrl } = await fetchManifestViaSw(item);
  if (entry.cancelled) throw new DOMException('Cancelado.', 'AbortError');

  const trimmed = text.trim();
  const isDash = item.type === 'dash' || /<MPD[\s>]/i.test(trimmed);

  let videoPlaylist = null;
  let audioPlaylist = null;
  let variantLabel = '';

  if (isDash) {
    const parsedDash = parseMPD(text, finalUrl);
    if (parsedDash.hasDrm) {
      throw new Error(`Stream protegido por DRM (${parsedDash.drmMethods.join(', ')}).`);
    }

    let chosenVideo = preselectedTrackId
      ? (parsedDash.videoTracks.find((t) => t.id === preselectedTrackId) || null)
      : null;
    if (!chosenVideo) chosenVideo = pickBestVariant(parsedDash.videoTracks, preferredQuality);

    if (chosenVideo) {
      videoPlaylist = chosenVideo.playlist;
      variantLabel = chosenVideo.resolution?.label || '';
      if (settings.autoMergeAudio !== false && parsedDash.audioTracks.length > 0 && videoPlaylist.container !== 'webm') {
        audioPlaylist = parsedDash.audioTracks[0].playlist;
      }
    } else if (parsedDash.audioTracks.length > 0) {
      videoPlaylist = parsedDash.audioTracks[0].playlist;
      variantLabel = 'audio';
    } else {
      throw new Error('Manifesto DASH sem faixas reproduzíveis.');
    }
  } else {
    const parsedHls = parseM3U8(text, finalUrl);
    if (parsedHls.type === 'master') {
      let chosenVariant = preselectedVariantUrl
        ? (parsedHls.variants.find((v) => v.url === preselectedVariantUrl) || null)
        : null;
      if (!chosenVariant) chosenVariant = pickBestVariant(parsedHls.variants, preferredQuality);
      if (!chosenVariant) throw new Error('Playlist master HLS sem variantes válidas.');

      variantLabel = chosenVariant.resolution?.label || '';
      const vFetched = await fetchManifestViaSw(item, chosenVariant.url);
      if (entry.cancelled) throw new DOMException('Cancelado.', 'AbortError');
      const vParsed = parseM3U8(vFetched.text, vFetched.finalUrl);
      if (vParsed.type !== 'media') throw new Error('Variante HLS inválida.');
      if (vParsed.hasDrm) throw new Error(`Stream protegido por DRM (${vParsed.drmMethods.join(', ')}).`);
      videoPlaylist = vParsed;

      const audioCandidates = chosenVariant.audioTracks?.length
        ? chosenVariant.audioTracks
        : (parsedHls.audioTracks || []);
      if (settings.autoMergeAudio !== false && audioCandidates.length > 0) {
        const defaultAudio = audioCandidates.find((a) => a.isDefault) || audioCandidates[0];
        if (defaultAudio?.url) {
          try {
            const aFetched = await fetchManifestViaSw(item, defaultAudio.url);
            const aParsed = parseM3U8(aFetched.text, aFetched.finalUrl);
            if (aParsed.type === 'media' && !aParsed.hasDrm) {
              if (aParsed.container === 'mp4') aParsed.container = 'm4a';
              audioPlaylist = aParsed;
            }
          } catch {
            // Continue without optional audio track
          }
        }
      }
    } else {
      if (parsedHls.hasDrm) throw new Error(`Stream protegido por DRM (${parsedHls.drmMethods.join(', ')}).`);
      videoPlaylist = parsedHls;
    }
  }

  if (entry.cancelled) throw new DOMException('Cancelado.', 'AbortError');

  const allUrls = [
    finalUrl,
    ...collectSampleSegmentUrls(videoPlaylist),
    ...collectSampleSegmentUrls(audioPlaylist)
  ];
  const ruleId = await applyDnrForUrls(allUrls, headerInfo, true);
  if (ruleId) entry.dnrRuleIds.add(ruleId);

  try {
    const job = new DualTrackDownloadJob({
      videoPlaylist,
      audioPlaylist,
      options: {
        concurrency: Number(settings.defaultThreads) || 5,
        remuxToMp4: settings.autoRemuxMp4 !== false,
        onProgress: (p) => onProgress({ ...p, variantLabel })
      }
    });
    entry.registerSubJob(job);
    const result = await job.run();
    if (!result.blob) throw new Error('Falha ao montar arquivo de stream.');
    return {
      blob: result.blob,
      audioBlob: result.audioBlob || null,
      audioExt: audioPlaylist?.container || 'weba',
      ext: result.ext || 'mp4',
      variantLabel,
      remuxed: result.remuxed,
      warning: result.warning || ''
    };
  } finally {
    if (ruleId) {
      entry.dnrRuleIds.delete(ruleId);
      await removeDnrRule(ruleId);
    }
  }
}

/**
 * Streams a protected media file directly from a same-origin browser tab via chrome.runtime.Port
 * (beats Sec-Fetch-Site: same-origin, SameSite=Strict/Lax cookies & Cloudflare 403 while still
 * verifying magic bytes and packing into 1 single ZIP!).
 */
function concatHeadChunks(chunkList, maxBytes = 512) {
  let total = 0;
  for (const c of chunkList) total += c.byteLength;
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunkList) {
    const take = Math.min(c.byteLength, out.byteLength - offset);
    out.set(c.subarray(0, take), offset);
    offset += take;
    if (offset >= out.byteLength) break;
  }
  return out;
}

function validateMediaHead(headBytes, respMime, expectImage, finalUrl, viaPage = false) {
  const sig = detectMediaSignature(headBytes, respMime);
  if (sig.isHtml) {
    throw new Error(
      viaPage
        ? 'Servidor retornou página HTML em vez de mídia binária (mesmo na aba de origem).'
        : 'Servidor retornou página HTML em vez de mídia binária (hotlink/Cloudflare ou URL de player).'
    );
  }
  if (sig.isHls || sig.isDash) {
    return {
      sig,
      redirect: {
        redirectedToStream: true,
        streamType: sig.isDash ? 'dash' : 'hls',
        streamUrl: finalUrl,
        ext: sig.ext
      }
    };
  }
  if (expectImage && !sig.isImage) {
    throw new Error('Conteúdo retornado não é uma imagem válida.');
  }
  if (!expectImage && !sig.isBinaryMedia) {
    throw new Error('Conteúdo retornado não é um arquivo de vídeo/áudio válido.');
  }
  return { sig, redirect: null };
}

async function downloadViaPageStreamToBlob({
  item,
  finalUrl,
  entry,
  expectImage = false,
  onProgress = () => {}
}) {
  const targetUrl = finalUrl || item.url;
  const streamId = `ps_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let activePort = null;
    const chunks = [];
    let downloadedBytes = 0;
    let totalBytes = item.size || 0;
    let respMime = '';
    let resolvedFinalUrl = targetUrl;
    let verifiedSig = null;
    const startTime = Date.now();
    let lastEmit = 0;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      pendingPageStreams.delete(streamId);
      if (activePort) {
        try { activePort.disconnect(); } catch { /* ignore */ }
      }
      if (err) reject(err);
      else resolve(val);
    };

    const connectTimer = setTimeout(() => {
      finish(new Error('Tempo esgotado aguardando stream da aba de origem.'));
    }, 20_000);

    entry.registerSubJob({
      cancel: () => finish(new DOMException('Cancelado.', 'AbortError')),
      pause: () => {},
      resume: () => {}
    });

    pendingPageStreams.set(streamId, (port) => {
      clearTimeout(connectTimer);
      activePort = port;
      if (entry.cancelled) {
        finish(new DOMException('Cancelado.', 'AbortError'));
        return;
      }

      port.onMessage.addListener((msg) => {
        if (settled || !msg) return;

        if (msg.type === 'meta') {
          respMime = msg.contentType || '';
          if (msg.totalBytes > 0) totalBytes = msg.totalBytes;
          if (msg.finalUrl) resolvedFinalUrl = msg.finalUrl;
          return;
        }

        if (msg.type === 'error') {
          finish(new Error(msg.error || 'Erro ao baixar via aba de origem.'));
          return;
        }

        if (msg.type === 'chunk' && msg.b64) {
          const u8 = base64ToUint8Array(msg.b64);
          if (u8.byteLength === 0) return;

          chunks.push(u8);
          downloadedBytes += u8.byteLength;

          if (!verifiedSig && downloadedBytes >= 512) {
            try {
              const check = validateMediaHead(concatHeadChunks(chunks), respMime, expectImage, resolvedFinalUrl, true);
              verifiedSig = check.sig;
              if (check.redirect) {
                finish(null, check.redirect);
                return;
              }
            } catch (err) {
              finish(err);
              return;
            }
          }

          const now = Date.now();
          if (now - lastEmit >= 160) {
            lastEmit = now;
            const elapsedSec = Math.max(0.05, (now - startTime) / 1000);
            const speedBps = downloadedBytes / elapsedSec;
            const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 50;
            const etaSeconds = totalBytes > downloadedBytes && speedBps > 0
              ? (totalBytes - downloadedBytes) / speedBps
              : null;
            onProgress({ percent, downloadedBytes, speedBps, etaSeconds });
          }
          return;
        }

        if (msg.type === 'done') {
          if (downloadedBytes === 0) {
            finish(new Error('Arquivo vazio (0 bytes).'));
            return;
          }
          if (!verifiedSig) {
            try {
              const check = validateMediaHead(concatHeadChunks(chunks), respMime, expectImage, resolvedFinalUrl, true);
              verifiedSig = check.sig;
              if (check.redirect) {
                finish(null, check.redirect);
                return;
              }
            } catch (err) {
              finish(err);
              return;
            }
          }
          const finalExt = verifiedSig?.ext || item.ext || (expectImage ? 'jpg' : 'mp4');
          const finalMime = verifiedSig?.mime || (expectImage ? 'image/jpeg' : 'video/mp4');
          finish(null, {
            redirectedToStream: false,
            blob: new Blob(chunks, { type: finalMime }),
            ext: finalExt,
            finalUrl: resolvedFinalUrl
          });
        }
      });

      port.onDisconnect.addListener(() => {
        if (!settled) {
          finish(new Error('Conexão com a aba de origem foi encerrada antes de concluir o download.'));
        }
      });
    });

    sendToSw({
      action: 'START_PAGE_STREAM_TO_OFFSCREEN',
      item,
      url: targetUrl,
      streamId
    }).then((res) => {
      if (!res?.ok) {
        finish(new Error(res?.error || 'Falha ao iniciar stream na aba de origem.'));
      }
    });
  });
}

async function downloadDirectMediaToBlob({
  item,
  finalUrl,
  winningHeaders = {},
  requiresPageContext = false,
  entry,
  expectImage = false,
  onProgress = () => {}
}) {
  if (requiresPageContext) {
    return downloadViaPageStreamToBlob({ item, finalUrl, entry, expectImage, onProgress });
  }

  const targetUrl = finalUrl || item.url;
  const abortController = new AbortController();
  entry.registerSubJob({ cancel: () => abortController.abort(), pause: () => {}, resume: () => {} });

  const ruleId = await applyDnrForUrls(
    [item.url, targetUrl],
    {
      referer: winningHeaders.referer ?? item.referer ?? item.documentUrl ?? '',
      origin: winningHeaders.origin ?? item.origin ?? '',
      authorization: winningHeaders.authorization ?? item.authorization ?? ''
    },
    true
  );
  if (ruleId) entry.dnrRuleIds.add(ruleId);

  try {
    let response;
    try {
      response = await fetch(targetUrl, {
        credentials: 'include',
        headers: { Accept: '*/*' },
        signal: abortController.signal
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      response = await fetch(targetUrl, {
        credentials: 'omit',
        signal: abortController.signal
      });
    }

    if (!response.ok) {
      // Automatic fallback to same-origin tab stream on 403/401!
      if ((response.status === 403 || response.status === 401) && !entry.cancelled) {
        return await downloadViaPageStreamToBlob({ item, finalUrl: targetUrl, entry, expectImage, onProgress });
      }
      throw new Error(`HTTP ${response.status} ao baixar mídia.`);
    }

    const respMime = response.headers.get('content-type') || '';
    const totalBytes = Number(response.headers.get('content-length')) || item.size || 0;
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Stream de leitura indisponível.');

    const chunks = [];
    let downloadedBytes = 0;
    let verifiedSig = null;
    const startTime = Date.now();
    let lastEmit = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      chunks.push(value);
      downloadedBytes += value.byteLength;

      if (!verifiedSig && downloadedBytes >= 512) {
        try {
          const check = validateMediaHead(concatHeadChunks(chunks), respMime, expectImage, response.url || targetUrl, false);
          verifiedSig = check.sig;
          if (check.redirect) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return check.redirect;
          }
        } catch (err) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw err;
        }
      }

      const now = Date.now();
      if (now - lastEmit >= 160) {
        lastEmit = now;
        const elapsedSec = Math.max(0.05, (now - startTime) / 1000);
        const speedBps = downloadedBytes / elapsedSec;
        const percent = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 50;
        const etaSeconds = totalBytes > downloadedBytes && speedBps > 0
          ? (totalBytes - downloadedBytes) / speedBps
          : null;
        onProgress({ percent, downloadedBytes, speedBps, etaSeconds });
      }
    }

    if (downloadedBytes === 0) {
      throw new Error('Arquivo vazio (0 bytes).');
    }

    if (!verifiedSig) {
      const check = validateMediaHead(concatHeadChunks(chunks), respMime, expectImage, response.url || targetUrl, false);
      verifiedSig = check.sig;
      if (check.redirect) return check.redirect;
    }

    const finalExt = verifiedSig?.ext || item.ext || (expectImage ? 'jpg' : 'mp4');
    const finalMime = verifiedSig?.mime || (expectImage ? 'image/jpeg' : 'video/mp4');
    const blob = new Blob(chunks, { type: finalMime });

    return {
      redirectedToStream: false,
      blob,
      ext: finalExt,
      finalUrl: response.url || targetUrl
    };
  } finally {
    if (ruleId) {
      entry.dnrRuleIds.delete(ruleId);
      await removeDnrRule(ruleId);
    }
  }
}

function makeJobEntry() {
  const subJobs = new Set();
  const resumeResolvers = new Set();
  return {
    dnrRuleIds: new Set(),
    cancelled: false,
    paused: false,
    registerSubJob(sj) {
      subJobs.add(sj);
      if (this.cancelled) sj.cancel?.();
      if (this.paused) sj.pause?.();
    },
    waitIfPaused() {
      if (!this.paused || this.cancelled) return Promise.resolve();
      return new Promise((resolve) => resumeResolvers.add(resolve));
    },
    pause() {
      this.paused = true;
      for (const sj of subJobs) sj.pause?.();
    },
    resume() {
      this.paused = false;
      for (const fn of resumeResolvers) fn();
      resumeResolvers.clear();
      for (const sj of subJobs) sj.resume?.();
    },
    cancel() {
      this.cancelled = true;
      this.paused = false;
      for (const fn of resumeResolvers) fn();
      resumeResolvers.clear();
      for (const sj of subJobs) sj.cancel?.();
    }
  };
}

// ---------- Job 1: Single HLS/DASH Stream Download ----------

async function executeStreamJob(payload) {
  const {
    jobId,
    item,
    settings = {},
    preselectedVariantUrl = '',
    preselectedTrackId = '',
    preferredQuality = 'best',
    subfolder = '',
    destination = 'local'
  } = payload;

  const entry = makeJobEntry();
  activeJobs.set(jobId, entry);

  try {
    reportProgress(jobId, { status: 'analyzing', phase: 'analyzing', percent: 0 });
    const res = await downloadStreamToBlob({
      item,
      settings,
      preselectedVariantUrl,
      preselectedTrackId,
      preferredQuality,
      entry,
      onProgress: (p) => {
        reportProgress(jobId, {
          status: p.status === 'paused' ? 'paused' : p.phase === 'muxing' ? 'muxing' : 'downloading',
          phase: p.phase,
          percent: p.percent,
          completed: p.completed,
          failed: p.failed,
          total: p.total,
          downloadedBytes: p.downloadedBytes,
          speedBps: p.speedBps,
          etaSeconds: p.etaSeconds,
          variantLabel: p.variantLabel || ''
        });
      }
    });

    const baseName = buildSuggestedFilename({
      pageTitle: item.pageTitle,
      url: item.url,
      dispositionFilename: item.dispositionFilename,
      ext: res.ext,
      variantLabel: res.variantLabel,
      template: settings.filenameTemplate
    });

    const delivered = await deliverBlob({
      jobId,
      blob: res.blob,
      baseFilename: baseName,
      subfolder,
      destination,
      entry
    });

    if (res.audioBlob) {
      const audioName = buildSuggestedFilename({
        pageTitle: item.pageTitle,
        url: item.url,
        ext: res.audioExt,
        variantLabel: 'audio'
      });
      await deliverBlob({
        jobId: `${jobId}_audio`,
        blob: res.audioBlob,
        baseFilename: audioName,
        subfolder,
        destination,
        entry,
        reportUploadProgress: false
      });
    }

    reportProgress(jobId, {
      status: 'completed',
      phase: 'done',
      percent: 100,
      filename: delivered.filename,
      driveFileId: delivered.driveFileId,
      driveWebViewLink: delivered.driveWebViewLink,
      downloadedBytes: res.blob.size,
      remuxed: res.remuxed,
      warning: res.warning,
      completedAt: Date.now()
    });
  } catch (err) {
    const isCancelled = err?.name === 'AbortError' || entry.cancelled;
    reportProgress(jobId, {
      status: isCancelled ? 'cancelled' : 'error',
      error: isCancelled ? 'Download cancelado.' : (err?.message || 'Erro no download.'),
      completedAt: Date.now()
    });
  } finally {
    for (const rid of entry.dnrRuleIds) await removeDnrRule(rid);
    activeJobs.delete(jobId);
    if (activeJobs.size === 0) {
      sendToSw({ action: 'RELEASE_PAGE_PROXY_TABS' });
    }
  }
}

// ---------- Job 2: Single Verified Direct MP4/Audio/Image Download ----------

async function executeDirectMediaJob(payload) {
  const {
    jobId,
    item,
    finalUrl,
    winningHeaders = {},
    requiresPageContext = false,
    expectImage = false,
    settings = {},
    subfolder = '',
    destination = 'local'
  } = payload;
  const entry = makeJobEntry();
  activeJobs.set(jobId, entry);
  let delegated = false;

  try {
    reportProgress(jobId, { status: 'downloading', phase: 'direct', percent: 0 });
    const res = await downloadDirectMediaToBlob({
      item,
      finalUrl,
      winningHeaders,
      requiresPageContext: Boolean(requiresPageContext),
      entry,
      expectImage: Boolean(expectImage),
      onProgress: (p) => {
        reportProgress(jobId, {
          status: 'downloading',
          phase: 'direct',
          percent: p.percent,
          downloadedBytes: p.downloadedBytes,
          speedBps: p.speedBps,
          etaSeconds: p.etaSeconds
        });
      }
    });

    if (res.redirectedToStream) {
      delegated = true;
      activeJobs.delete(jobId);
      return executeStreamJob({
        ...payload,
        item: { ...item, url: res.streamUrl, type: res.streamType, format: res.streamType.toUpperCase(), ext: res.ext }
      });
    }

    const baseName = buildSuggestedFilename({
      pageTitle: expectImage ? (item.alt || item.pageTitle) : item.pageTitle,
      url: res.finalUrl || item.url,
      dispositionFilename: item.dispositionFilename,
      ext: res.ext,
      template: expectImage ? '' : settings.filenameTemplate
    });

    const delivered = await deliverBlob({
      jobId,
      blob: res.blob,
      baseFilename: baseName,
      subfolder,
      destination,
      entry
    });

    reportProgress(jobId, {
      status: 'completed',
      phase: 'done',
      percent: 100,
      completed: 1,
      total: 1,
      filename: delivered.filename,
      driveFileId: delivered.driveFileId,
      driveWebViewLink: delivered.driveWebViewLink,
      downloadedBytes: res.blob.size,
      completedAt: Date.now()
    });
  } catch (err) {
    const isCancelled = err?.name === 'AbortError' || entry.cancelled;
    reportProgress(jobId, {
      status: isCancelled ? 'cancelled' : 'error',
      error: isCancelled ? 'Download cancelado.' : (err?.message || 'Erro no download direto.'),
      completedAt: Date.now()
    });
  } finally {
    for (const rid of entry.dnrRuleIds) await removeDnrRule(rid);
    if (!delegated) {
      activeJobs.delete(jobId);
      if (activeJobs.size === 0) {
        sendToSw({ action: 'RELEASE_PAGE_PROXY_TABS' });
      }
    }
  }
}

// ---------- Job 3: Single-ZIP Batch & Gallery Archiver ----------

async function executeBatchZipJob(payload) {
  const {
    jobId,
    items = [],
    settings = {},
    preferredQuality = 'best',
    zipFilename = 'OpenVDH_Lote.zip',
    subfolder = '',
    destination = 'local'
  } = payload;

  const entry = makeJobEntry();
  activeJobs.set(jobId, entry);

  const zip = new ZipBuilder();
  const itemStates = {};
  let pendingItemPatch = {};
  let lastProgressPush = 0;
  const skippedLines = [];
  const savedLines = [];
  let doneCount = 0;
  let okCount = 0;
  let totalBytesPacked = 0;

  for (const it of items) {
    itemStates[it.id] = { state: '', label: 'Na fila', detail: '' };
  }

  const setItemState = (id, st) => {
    itemStates[id] = st;
    pendingItemPatch[id] = st;
  };

  const pushBatchProgress = (status = 'downloading', phase = 'batch', force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressPush < 250) return;
    lastProgressPush = now;
    const pct = items.length > 0 ? Math.min(99, Math.round((doneCount / items.length) * 100)) : 0;
    const delta = pendingItemPatch;
    pendingItemPatch = {};
    reportProgress(jobId, {
      status,
      phase,
      percent: pct,
      completed: doneCount,
      okCount,
      failed: doneCount - okCount,
      total: items.length,
      downloadedBytes: totalBytesPacked,
      ...(Object.keys(delta).length > 0 ? { itemStatePatch: delta } : {})
    });
  };

  reportProgress(jobId, {
    status: 'downloading',
    phase: 'batch',
    percent: 0,
    completed: 0,
    okCount: 0,
    failed: 0,
    total: items.length,
    downloadedBytes: 0,
    itemStates: { ...itemStates }
  });
  lastProgressPush = Date.now();

  const packStreamResultIntoZip = async (item, streamRes, resolvedUrl) => {
    const name = buildSuggestedFilename({
      pageTitle: item.pageTitle,
      url: resolvedUrl,
      dispositionFilename: item.dispositionFilename,
      ext: streamRes.ext,
      variantLabel: streamRes.variantLabel,
      template: settings.filenameTemplate
    });
    const storedName = await zip.addEntry(name, streamRes.blob);
    totalBytesPacked += streamRes.blob.size;
    savedLines.push(`[OK] ${storedName} (${streamRes.blob.size} bytes) <- ${item.url}`);
    if (streamRes.audioBlob) {
      const audioExt = streamRes.audioBlob.type?.includes('webm') ? 'weba' : 'm4a';
      const audioName = buildSuggestedFilename({
        pageTitle: item.pageTitle,
        url: resolvedUrl,
        ext: audioExt,
        variantLabel: 'audio',
        template: settings.filenameTemplate
      });
      const storedAudio = await zip.addEntry(audioName, streamRes.audioBlob);
      totalBytesPacked += streamRes.audioBlob.size;
      savedLines.push(`[OK] ${storedAudio} (${streamRes.audioBlob.size} bytes, áudio separado) <- ${item.url}`);
    }
    if (streamRes.warning) {
      savedLines.push(`[AVISO] ${storedName}: ${streamRes.warning}`);
    }
    setItemState(item.id, {
      state: 'done',
      label: 'No ZIP ✓',
      detail: streamRes.warning ? `${storedName} (${streamRes.warning})` : storedName
    });
    okCount++;
  };

  const processOneItem = async (item) => {
    if (entry.cancelled) return;
    setItemState(item.id, { state: 'active', label: 'Verificando...', detail: '' });
    pushBatchProgress('downloading', 'batch');

    try {
      if (item.type === 'hls' || item.type === 'dash') {
        const res = await downloadStreamToBlob({
          item,
          settings,
          preferredQuality,
          entry,
          onProgress: (p) => {
            setItemState(item.id, {
              state: 'active',
              label: p.phase === 'muxing' ? 'Mux MP4...' : `${p.percent || 0}%`,
              detail: ''
            });
            pushBatchProgress('downloading', 'batch');
          }
        });

        await packStreamResultIntoZip(item, res, item.url);
        return;
      }

      if (item.category === 'subtitle') {
        const fetched = await fetchManifestViaSw(item);
        const srtText = item.ext === 'srt' ? fetched.text : vttToSrt(fetched.text);
        if (!srtText.trim()) throw new Error('Legenda vazia.');
        const name = buildSuggestedFilename({
          pageTitle: item.pageTitle,
          url: item.url,
          ext: 'srt',
          variantLabel: item.subtitleLabel || 'legenda'
        });
        const storedName = await zip.addEntry(name, srtText);
        totalBytesPacked += srtText.length;
        savedLines.push(`[OK] ${storedName} <- ${item.url}`);
        setItemState(item.id, { state: 'done', label: 'No ZIP ✓', detail: storedName });
        okCount++;
        return;
      }

      if (item.category === 'image') {
        const res = await downloadDirectMediaToBlob({
          item,
          finalUrl: item.url,
          winningHeaders: { referer: item.referer || item.pageUrl || '' },
          entry,
          expectImage: true
        });
        const name = buildSuggestedFilename({
          pageTitle: item.alt || item.pageTitle || 'imagem',
          url: res.finalUrl || item.url,
          ext: res.ext || 'jpg'
        });
        const storedName = await zip.addEntry(name, res.blob);
        totalBytesPacked += res.blob.size;
        savedLines.push(`[OK] ${storedName} (${res.blob.size} bytes) <- ${item.url}`);
        setItemState(item.id, { state: 'done', label: 'No ZIP ✓', detail: storedName });
        okCount++;
        return;
      }

      // Direct video / audio: pre-flight resilient probe (blocks HTML traps & follows player redirects!)
      const probe = await sendToSw({ action: 'PROBE_DIRECT_MEDIA', item });
      if (!probe.ok) {
        throw new Error(probe.error || 'Servidor bloqueou ou retornou HTML em vez de vídeo.');
      }

      if (probe.sig?.isHls || probe.sig?.isDash) {
        const streamRes = await downloadStreamToBlob({
          item: {
            ...item,
            url: probe.finalUrl || item.url,
            type: probe.sig.isDash ? 'dash' : 'hls',
            referer: probe.winningHeaders?.referer || item.referer || '',
            origin: probe.winningHeaders?.origin || ''
          },
          settings,
          preferredQuality,
          entry,
          onProgress: (p) => {
            setItemState(item.id, {
              state: 'active',
              label: p.phase === 'muxing' ? 'Mux MP4...' : `${p.percent || 0}%`,
              detail: ''
            });
            pushBatchProgress('downloading', 'batch');
          }
        });
        await packStreamResultIntoZip(item, streamRes, probe.finalUrl || item.url);
        return;
      }

      if (probe.sig?.isHtml) {
        throw new Error('Servidor retornou HTML em vez de MP4 (proteção anti-hotlink ou URL de player).');
      }

      const dlRes = await downloadDirectMediaToBlob({
        item: { ...item, ext: probe.sig?.ext || item.ext || 'mp4', size: probe.totalSize || item.size || 0 },
        finalUrl: probe.finalUrl || item.url,
        winningHeaders: probe.winningHeaders || {},
        requiresPageContext: Boolean(probe.requiresPageContext),
        entry,
        expectImage: false,
        onProgress: (p) => {
          setItemState(item.id, { state: 'active', label: `${p.percent || 0}%`, detail: '' });
          pushBatchProgress('downloading', 'batch');
        }
      });

      if (dlRes.redirectedToStream) {
        const streamRes = await downloadStreamToBlob({
          item: {
            ...item,
            url: dlRes.streamUrl,
            type: dlRes.streamType,
            referer: probe.winningHeaders?.referer || item.referer || '',
            origin: probe.winningHeaders?.origin || item.origin || '',
            authorization: probe.winningHeaders?.authorization || item.authorization || ''
          },
          settings,
          preferredQuality,
          entry
        });
        await packStreamResultIntoZip(item, streamRes, dlRes.streamUrl);
        return;
      }

      const name = buildSuggestedFilename({
        pageTitle: item.pageTitle,
        url: dlRes.finalUrl || item.url,
        dispositionFilename: item.dispositionFilename,
        ext: dlRes.ext || 'mp4',
        template: settings.filenameTemplate
      });
      const storedName = await zip.addEntry(name, dlRes.blob);
      totalBytesPacked += dlRes.blob.size;
      savedLines.push(`[OK] ${storedName} (${dlRes.blob.size} bytes) <- ${item.url}`);
      setItemState(item.id, { state: 'done', label: 'No ZIP ✓', detail: storedName });
      okCount++;
    } catch (err) {
      if (err?.name === 'AbortError' || entry.cancelled) {
        setItemState(item.id, { state: 'err', label: 'Cancelado', detail: '' });
      } else {
        const msg = err?.message || 'Erro';
        const shortLbl = msg.toLowerCase().includes('html') ? 'Ignorado (HTML)' : 'Falhou';
        setItemState(item.id, { state: 'err', label: shortLbl, detail: msg });
        skippedLines.push(`[IGNORADO] ${item.url} -> ${msg}`);
      }
    } finally {
      doneCount++;
      pushBatchProgress('downloading', 'batch', true);
    }
  };

  try {
    let cursor = 0;
    const concurrency = Math.min(2, items.length);
    const worker = async () => {
      while (!entry.cancelled) {
        const idx = cursor++;
        if (idx >= items.length) break;
        await processOneItem(items[idx]);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (entry.cancelled) {
      throw new DOMException('Lote cancelado.', 'AbortError');
    }

    if (zip.entryCount === 0) {
      const sampleErr = skippedLines[0] ? ` Exemplo: ${skippedLines[0]}` : '';
      throw new Error(`Nenhum arquivo de mídia binário válido foi baixado (os links retornaram HTML/erro).${sampleErr}`);
    }

    if (skippedLines.length > 0) {
      const report = [
        `OpenVDH — Relatório do Lote (${new Date().toLocaleString('pt-BR')})`,
        `Arquivos incluídos no ZIP: ${okCount}`,
        `Links ignorados (HTML/erro): ${skippedLines.length}`,
        '',
        '--- INCLUÍDOS ---',
        ...savedLines,
        '',
        '--- IGNORADOS ---',
        ...skippedLines,
        ''
      ].join('\n');
      await zip.addEntry('_relatorio_openvdh.txt', report);
    }

    reportProgress(jobId, {
      status: 'muxing',
      phase: 'zipping',
      percent: 99,
      completed: doneCount,
      okCount,
      failed: doneCount - okCount,
      total: items.length,
      itemStates: { ...itemStates }
    });

    const zipBlob = zip.buildBlob();
    const cleanZipName = sanitizeFilename(zipFilename.replace(/\.zip$/i, ''), 'zip');
    const delivered = await deliverBlob({
      jobId,
      blob: zipBlob,
      baseFilename: cleanZipName,
      subfolder,
      destination,
      entry
    });

    reportProgress(jobId, {
      status: 'completed',
      phase: 'done',
      percent: 100,
      completed: doneCount,
      okCount,
      failed: doneCount - okCount,
      total: items.length,
      filename: delivered.filename,
      driveFileId: delivered.driveFileId,
      driveWebViewLink: delivered.driveWebViewLink,
      downloadedBytes: zipBlob.size,
      itemStates: { ...itemStates },
      completedAt: Date.now()
    });
  } catch (err) {
    const isCancelled = err?.name === 'AbortError' || entry.cancelled;
    reportProgress(jobId, {
      status: isCancelled ? 'cancelled' : 'error',
      error: isCancelled ? 'Lote cancelado.' : (err?.message || 'Erro ao gerar ZIP.'),
      itemStates: { ...itemStates },
      completedAt: Date.now()
    });
  } finally {
    for (const rid of entry.dnrRuleIds) await removeDnrRule(rid);
    activeJobs.delete(jobId);
    if (activeJobs.size === 0) {
      sendToSw({ action: 'RELEASE_PAGE_PROXY_TABS' });
    }
  }
}

// ---------- Message Listener ----------

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  switch (message.action) {
    case 'OFFSCREEN_START_STREAM':
      executeStreamJob(message);
      sendResponse({ ok: true });
      return false;

    case 'OFFSCREEN_START_DIRECT':
      executeDirectMediaJob(message);
      sendResponse({ ok: true });
      return false;

    case 'OFFSCREEN_START_BATCH_ZIP':
      executeBatchZipJob(message);
      sendResponse({ ok: true });
      return false;

    case 'OFFSCREEN_PAUSE': {
      const entry = activeJobs.get(message.jobId);
      if (entry) entry.pause();
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_RESUME': {
      const entry = activeJobs.get(message.jobId);
      if (entry) entry.resume();
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_CANCEL': {
      const entry = activeJobs.get(message.jobId);
      if (entry) entry.cancel();
      sendResponse({ ok: true });
      return false;
    }

    case 'OFFSCREEN_REVOKE_BLOB': {
      const url = message.blobUrl;
      if (url && activeBlobUrls.has(url)) {
        clearTimeout(activeBlobUrls.get(url));
        activeBlobUrls.delete(url);
        URL.revokeObjectURL(url);
      }
      sendResponse({ ok: true });
      return false;
    }

    default:
      return false;
  }
});
