// shared/companion-bridge.js
// Demand-managed persistent Native Messaging client for OpenVDH Companion (yt-dlp + ffmpeg).
// Pure JS (zero node:* imports) so it runs in MV3 Service Worker and Node tests via injected connectNative.

import { parseYouTubeUrl, normalizeProbeCacheKey } from './youtube-utils.js';

export const COMPANION_HOST_NAME = 'com.openvdh.companion';

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'error']);

export function buildProbeCacheKey(kind, url, maxItems = 250) {
  if (kind === 'playlist') {
    const parsed = parseYouTubeUrl(url);
    const limit = Number(maxItems) > 0 ? Math.floor(Number(maxItems)) : 250;
    return `playlist:${parsed.playlistUrl || normalizeProbeCacheKey(url)}:${limit}`;
  }
  return `probe:${normalizeProbeCacheKey(url)}`;
}

export function mergeCompanionJobPatch(prevJob, patch) {
  const base = prevJob && typeof prevJob === 'object' ? prevJob : {};
  if (!patch || typeof patch !== 'object') return { ...base };
  const { itemStatePatch, ...rest } = patch;
  const next = { ...base, ...rest };
  if (itemStatePatch && typeof itemStatePatch === 'object') {
    const prevStates = base.itemStates && typeof base.itemStates === 'object' ? base.itemStates : {};
    const mergedStates = { ...prevStates };
    for (const [id, itemPatch] of Object.entries(itemStatePatch)) {
      if (itemPatch && typeof itemPatch === 'object') {
        const prevItem = mergedStates[id] && typeof mergedStates[id] === 'object' ? mergedStates[id] : {};
        mergedStates[id] = { ...prevItem, ...itemPatch };
      }
    }
    next.itemStates = mergedStates;
  }
  return next;
}

export function createCompanionClient({
  connectNative,
  idleTimeoutMs = 60_000,
  onJobProgress,
  onDriveRefreshToken,
  onDisconnect
} = {}) {
  let port = null;
  let reqSeq = 0;
  let idleTimer = null;
  const pendingRpcs = new Map();
  const activeJobIds = new Set();

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const resolvePendingWithError = (error) => {
    for (const entry of pendingRpcs.values()) {
      entry.resolve({ ok: false, error });
    }
    pendingRpcs.clear();
  };

  const disconnect = () => {
    clearIdleTimer();
    if (!port) return;
    const p = port;
    port = null;
    resolvePendingWithError('Conexão com o Companion encerrada.');
    activeJobIds.clear();
    try {
      p.disconnect();
    } catch {
      // already disconnected
    }
  };

  const scheduleIdleDisconnect = () => {
    clearIdleTimer();
    if (!port || pendingRpcs.size > 0 || activeJobIds.size > 0 || !(idleTimeoutMs > 0)) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (port && pendingRpcs.size === 0 && activeJobIds.size === 0) {
        disconnect();
      }
    }, idleTimeoutMs);
  };

  const handlePortDisconnect = (reason) => {
    if (!port) return;
    port = null;
    clearIdleTimer();
    const message =
      (typeof reason === 'string' && reason) ||
      (typeof reason?.message === 'string' && reason.message) ||
      globalThis.chrome?.runtime?.lastError?.message ||
      'Conexão com o Companion encerrada.';
    resolvePendingWithError(message);
    activeJobIds.clear();
    onDisconnect?.(message);
  };

  const ensurePort = () => {
    if (port) return { ok: true, port };
    const connector =
      typeof connectNative === 'function'
        ? connectNative
        : globalThis.chrome?.runtime?.connectNative
          ? (name) => globalThis.chrome.runtime.connectNative(name)
          : null;
    if (!connector) return { ok: false, error: 'Native Messaging indisponível.' };

    let p;
    try {
      p = connector(COMPANION_HOST_NAME);
    } catch (err) {
      return { ok: false, error: err?.message || 'Companion App não instalado.' };
    }
    if (!p) return { ok: false, error: 'Companion App não instalado.' };

    port = p;
    p.onMessage.addListener((msg) => {
      if (p !== port || !msg || typeof msg !== 'object') return;
      if (msg.type === 'keepalive') return;
      if (msg.type === 'response' && msg.reqId) {
        const entry = pendingRpcs.get(msg.reqId);
        if (!entry) return;
        pendingRpcs.delete(msg.reqId);
        const { type: _type, reqId: _reqId, ...rest } = msg;
        entry.resolve(rest);
        scheduleIdleDisconnect();
        return;
      }
      if (msg.type === 'job_progress' && msg.jobId) {
        if (TERMINAL_STATUSES.has(msg.patch?.status)) {
          activeJobIds.delete(msg.jobId);
        }
        onJobProgress?.(msg.jobId, msg.patch || {});
        scheduleIdleDisconnect();
        return;
      }
      if (msg.type === 'drive_refresh_token' && msg.jobId) {
        onDriveRefreshToken?.(msg.jobId, msg.subfolder || '');
      }
    });

    p.onDisconnect.addListener((ev) => {
      if (p === port) handlePortDisconnect(ev);
    });

    return { ok: true, port: p };
  };

  const sendRpc = (payload) => {
    const conn = ensurePort();
    if (!conn.ok) return Promise.resolve({ ok: false, error: conn.error });
    clearIdleTimer();
    const reqId = `r_${++reqSeq}`;
    return new Promise((resolve) => {
      pendingRpcs.set(reqId, { resolve });
      try {
        conn.port.postMessage({ ...payload, reqId });
      } catch (err) {
        pendingRpcs.delete(reqId);
        const message = err?.message || 'Erro ao enviar mensagem ao Companion.';
        handlePortDisconnect(message);
        resolve({ ok: false, error: message });
      }
    });
  };

  const startTrackedJob = async (action, params) => {
    const resp = await sendRpc({ action, ...params });
    if (resp?.ok && params?.jobId) {
      activeJobIds.add(params.jobId);
      clearIdleTimer();
    } else {
      scheduleIdleDisconnect();
    }
    return resp;
  };

  return {
    async ping() {
      const resp = await sendRpc({ action: 'ping' });
      if (!resp?.ok) {
        return { ok: false, installed: false, error: resp?.error || 'Companion App não instalado.' };
      }
      return { ok: true, installed: true, ...resp };
    },
    probe(url) {
      return sendRpc({ action: 'probe', url });
    },
    probePlaylist(url, maxItems = 250) {
      return sendRpc({ action: 'probe_playlist', url, maxItems });
    },
    startDownload(params) {
      return startTrackedJob('download', params);
    },
    startBatchDownload(params) {
      return startTrackedJob('batch_download', params);
    },
    cancelJob(jobId) {
      if (!port || !jobId || !activeJobIds.has(jobId)) return false;
      try {
        port.postMessage({ action: 'cancel', jobId });
        return true;
      } catch {
        return false;
      }
    },
    sendDriveTokenReply({ jobId, ok, accessToken = '', folderId, error = '' }) {
      if (!port || !jobId) return false;
      const payload = ok
        ? {
            action: 'drive_token_reply',
            jobId,
            ok: true,
            accessToken,
            ...(typeof folderId === 'string' ? { folderId } : {})
          }
        : {
            action: 'drive_token_reply',
            jobId,
            ok: false,
            error: error || 'Falha ao renovar token do Google Drive.'
          };
      try {
        port.postMessage(payload);
        return true;
      } catch {
        return false;
      }
    },
    hasActiveActivity() {
      return pendingRpcs.size > 0 || activeJobIds.size > 0;
    },
    disconnect
  };
}
