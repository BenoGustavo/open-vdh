// background/service-worker.js
// OpenVDH v2.1 Manifest V3 Service Worker:
// - Network sniffing capturing Referer, Origin, Authorization, frameId, documentUrl & initiator
// - 3-tier anti-403 manifest fetcher (DNR domain rule -> documentUrl retry -> originating-frame fetch)
// - Offscreen Document background download orchestrator (1-click direct HLS/DASH downloads from popup!)
// - Deep background-tab scanner for Multi-Page Batch Explorer (handles JS-rendered players!)
// - Subtitles VTT->SRT, gallery batch downloads, settings, and optional Companion App bridge.

import {
  classifyMedia,
  detectMediaSignature,
  parseContentRangeTotal,
  buildSuggestedFilename,
  sanitizeFilename,
  getHostname
} from '../shared/media-utils.js';
import {
  extractCandidateUrlsFromHtmlText,
  isLikelyDisguisedPlayerUrl
} from '../shared/page-crawler.js';
import { vttToSrt } from '../shared/subtitle-utils.js';
import {
  allocateRuleId,
  applyBackgroundHeaderRule,
  removeHeaderRule
} from '../shared/dnr-rules.js';
import { getSettings, saveSettings } from '../shared/settings.js';
import {
  buildProbeCacheKey,
  mergeCompanionJobPatch,
  createCompanionClient
} from '../shared/companion-bridge.js';
import {
  getExtensionRedirectUri,
  extractDriveFolderId,
  readDriveAuthState,
  authenticateGoogleDrive,
  getValidDriveToken,
  disconnectGoogleDrive,
  ensureDriveFolderPath,
  uploadBlobToGoogleDrive
} from '../shared/gdrive-client.js';

const SW_VERSION = '3.1.0';
const MAX_ITEMS_PER_TAB = 100;
const DIRECT_OFFSCREEN_MAX_BYTES = 450 * 1024 * 1024; // Stream <= 450MB via verified Offscreen Blob; larger via DNR direct download
const MAX_BG_DOWNLOADS = 30;
const REQUEST_HEADER_TTL_MS = 60_000;
const BG_DOWNLOADS_KEY = 'bg_downloads';
const POOLED_TABS_KEY = 'pooled_proxy_tab_ids';
const COMPANION_PROBE_TTL_MS = 10 * 60 * 1000;
const COMPANION_PROBE_MAX_ENTRIES = 40;
const COMPANION_PROGRESS_COALESCE_MS = 280;
const COMPANION_ACTIVE_STATUSES = new Set(['analyzing', 'downloading', 'muxing', 'uploading', 'paused']);
const COMPANION_TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'error']);

const requestHeadersMap = new Map();
const tabWriteQueues = new Map();
const tabBaseUrls = new Map();
const tabHtmlUrls = new Map(); // tabId -> Set<url> confirmed text/html responses (never mistake for MP4!)
const tabRedirectSources = new Map(); // tabId -> Map<sourceUrl, targetUrl>
const batchOriginTabs = new Map(); // origin -> { tabId, idleTimer } (pooled hidden same-origin tabs for 403 bypass)
const downloadRuleMap = new Map();
const downloadBlobUrlMap = new Map(); // downloadId -> blobUrl
const pendingFilenameByUrl = new Map(); // blobUrl -> exact desired filename (for onDeterminingFilename!)

let bgDownloadsWriteQueue = Promise.resolve();
let creatingOffscreenPromise = null;

function tabStorageKey(tabId) {
  return `tab_media_${tabId}`;
}

function stripHash(url) {
  if (!url) return '';
  const idx = url.indexOf('#');
  return idx >= 0 ? url.slice(0, idx) : url;
}

function getHeaderValue(headers, targetName) {
  if (!Array.isArray(headers)) return '';
  const lower = targetName.toLowerCase();
  for (const h of headers) {
    if (h?.name && h.name.toLowerCase() === lower) {
      return h.value || '';
    }
  }
  return '';
}

function pruneRequestHeadersMap() {
  if (requestHeadersMap.size < 450) return;
  const cutoff = Date.now() - REQUEST_HEADER_TTL_MS;
  for (const [reqId, info] of requestHeadersMap) {
    if (info.ts < cutoff) requestHeadersMap.delete(reqId);
  }
}

function enqueueTabUpdate(tabId, fn) {
  const prev = tabWriteQueues.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (tabWriteQueues.get(tabId) === next) {
      tabWriteQueues.delete(tabId);
    }
  });
  tabWriteQueues.set(tabId, next);
  return next;
}

function enqueueBgDownloadsUpdate(fn) {
  bgDownloadsWriteQueue = bgDownloadsWriteQueue.then(fn, fn);
  return bgDownloadsWriteQueue;
}

async function readBgDownloads() {
  const res = await chrome.storage.session.get(BG_DOWNLOADS_KEY);
  return Array.isArray(res[BG_DOWNLOADS_KEY]) ? res[BG_DOWNLOADS_KEY] : [];
}

async function writeBgDownloads(list) {
  const trimmed = list.slice(0, MAX_BG_DOWNLOADS);
  await chrome.storage.session.set({ [BG_DOWNLOADS_KEY]: trimmed });
  return trimmed;
}

function markBgJobError(jobId, errorMsg) {
  return enqueueBgDownloadsUpdate(async () => {
    const list = await readBgDownloads();
    const idx = list.findIndex((j) => j.jobId === jobId);
    if (idx >= 0) {
      list[idx].status = 'error';
      list[idx].error = errorMsg;
      list[idx].completedAt = Date.now();
      await writeBgDownloads(list);
    }
  });
}

async function persistPooledTabIds() {
  try {
    const ids = Array.from(batchOriginTabs.values()).map((e) => e.tabId);
    await chrome.storage.session.set({ [POOLED_TABS_KEY]: ids });
  } catch {
    // ignore
  }
}

// Reclaim hidden proxy tabs orphaned if the MV3 service worker was terminated mid-batch.
(async () => {
  try {
    const stored = await chrome.storage.session.get(POOLED_TABS_KEY);
    const ids = Array.isArray(stored[POOLED_TABS_KEY]) ? stored[POOLED_TABS_KEY] : [];
    if (ids.length > 0) {
      await chrome.storage.session.remove(POOLED_TABS_KEY);
      for (const tid of ids) {
        try {
          await chrome.tabs.remove(tid);
        } catch {
          // already closed
        }
      }
    }
  } catch {
    // ignore
  }
})();

const companionProbeCache = new Map();
function getCachedProbe(key) {
  const hit = companionProbeCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > COMPANION_PROBE_TTL_MS) { companionProbeCache.delete(key); return null; }
  return hit.data;
}
function setCachedProbe(key, data) {
  companionProbeCache.delete(key);
  companionProbeCache.set(key, { ts: Date.now(), data });
  if (companionProbeCache.size > COMPANION_PROBE_MAX_ENTRIES) companionProbeCache.delete(companionProbeCache.keys().next().value);
}

const companionPendingPatches = new Map();
const companionJobMeta = new Map();
const companionPendingAckIds = new Set();
const companionCancelledBeforeAck = new Set();
let lastCompanionFfmpegInstalled = null;

function combineRawCompanionPatches(prevPatch, nextPatch) {
  const merged = { ...prevPatch, ...nextPatch };
  if (prevPatch.itemStatePatch || nextPatch.itemStatePatch) {
    merged.itemStatePatch = { ...(prevPatch.itemStatePatch || {}) };
    for (const [id, itemPatch] of Object.entries(nextPatch.itemStatePatch || {})) {
      if (itemPatch && typeof itemPatch === 'object') {
        merged.itemStatePatch[id] = { ...(merged.itemStatePatch[id] || {}), ...itemPatch };
      }
    }
  }
  return merged;
}

function applyCompanionPatchNow(jobId, patch) {
  return enqueueBgDownloadsUpdate(async () => {
    const list = await readBgDownloads();
    const idx = list.findIndex((j) => j.jobId === jobId);
    if (idx >= 0) {
      list[idx] = mergeCompanionJobPatch(list[idx], patch);
      await writeBgDownloads(list);
    }
  });
}

function clearPendingCompanionPatch(jobId) {
  const entry = companionPendingPatches.get(jobId);
  if (!entry) return null;
  if (entry.timer !== null) clearTimeout(entry.timer);
  companionPendingPatches.delete(jobId);
  return entry.patch;
}

function scheduleCompanionJobPatch(jobId, patch) {
  if (!jobId || !patch || typeof patch !== 'object') return;
  const prevMeta = companionJobMeta.get(jobId) || {};
  const statusChanged = Boolean(patch.status && prevMeta.status && patch.status !== prevMeta.status);
  const phaseChanged = Boolean(patch.phase && prevMeta.phase && patch.phase !== prevMeta.phase);
  const isTerminal = COMPANION_TERMINAL_STATUSES.has(patch.status);
  if (isTerminal) {
    companionJobMeta.delete(jobId);
  } else {
    companionJobMeta.set(jobId, {
      status: patch.status || prevMeta.status || '',
      phase: patch.phase || prevMeta.phase || ''
    });
  }

  const prevBuffered = companionPendingPatches.get(jobId)?.patch || null;
  const combined = prevBuffered ? combineRawCompanionPatches(prevBuffered, patch) : patch;
  if (isTerminal || statusChanged || phaseChanged) {
    clearPendingCompanionPatch(jobId);
    applyCompanionPatchNow(jobId, combined);
    return;
  }
  const existing = companionPendingPatches.get(jobId);
  if (existing) {
    existing.patch = combined;
    return;
  }
  const timer = setTimeout(() => {
    const flushed = clearPendingCompanionPatch(jobId);
    if (flushed) applyCompanionPatchNow(jobId, flushed);
  }, COMPANION_PROGRESS_COALESCE_MS);
  companionPendingPatches.set(jobId, { patch: combined, timer });
}

async function reconcileOrphanedCompanionJobs(reason = 'Conexão com o Companion interrompida.') {
  for (const entry of companionPendingPatches.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer);
  }
  companionPendingPatches.clear();
  companionJobMeta.clear();
  companionCancelledBeforeAck.clear();
  await enqueueBgDownloadsUpdate(async () => {
    const list = await readBgDownloads();
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      if (list[i]?.source === 'companion' && COMPANION_ACTIVE_STATUSES.has(list[i].status)) {
        list[i] = { ...list[i], status: 'error', error: reason };
        changed = true;
      }
    }
    if (changed) await writeBgDownloads(list);
  });
}

const companionClient = createCompanionClient({
  onJobProgress: (jobId, patch) => {
    scheduleCompanionJobPatch(jobId, patch);
  },
  onDriveRefreshToken: async (jobId, subfolder) => {
    try {
      const ctx = await resolveDriveUploadContext({ subfolder, forceRefresh: true });
      companionClient.sendDriveTokenReply({
        jobId,
        ok: true,
        accessToken: ctx.accessToken,
        folderId: ctx.folderId
      });
    } catch (err) {
      companionClient.sendDriveTokenReply({
        jobId,
        ok: false,
        error: err?.message || 'Falha ao renovar token do Google Drive.'
      });
    }
  },
  onDisconnect: () => {
    reconcileOrphanedCompanionJobs('Conexão com o Companion interrompida.').catch(() => {});
  }
});

reconcileOrphanedCompanionJobs('Conexão com o Companion interrompida.').catch(() => {});

async function readTabState(tabId) {
  const key = tabStorageKey(tabId);
  const res = await chrome.storage.session.get(key);
  return res[key] || {
    tabUrl: '',
    pageTitle: '',
    pageThumbnail: '',
    items: [],
    images: [],
    mseCount: 0,
    mseStats: {
      enabled: false,
      videoBytes: 0,
      audioBytes: 0,
      videoChunks: 0,
      audioChunks: 0,
      videoMime: '',
      audioMime: ''
    },
    updatedAt: Date.now()
  };
}

async function removeSyntheticKeysFromItems(items) {
  const keys = (items || []).map((i) => i?.syntheticKey).filter(Boolean);
  if (keys.length === 0) return;
  try {
    await chrome.storage.session.remove(keys);
  } catch {
    // ignore cleanup failures
  }
}

async function writeTabState(tabId, state) {
  const key = tabStorageKey(tabId);
  state.updatedAt = Date.now();
  await chrome.storage.session.set({ [key]: state });
  const mediaCount = state.items.filter((i) => i.category !== 'subtitle').length;
  await updateTabBadge(tabId, mediaCount || state.items.length);
}

async function updateTabBadge(tabId, count) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
    await chrome.action.setBadgeText({ tabId, text });
    if (count > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
      }
    }
  } catch {
    // Tab closed
  }
}

function createItemId(url) {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i++) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `m_${(hash >>> 0).toString(36)}_${url.length}`;
}

async function recordMediaItem(tabId, itemData) {
  return enqueueTabUpdate(tabId, async () => {
    let tab = null;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return;
    }

    if (tab?.url && tab.url.startsWith('chrome-extension://')) {
      return;
    }

    const state = await readTabState(tabId);
    if (tab?.title) state.pageTitle = tab.title;
    if (tab?.url) state.tabUrl = tab.url;
    if (itemData.thumbnail && !state.pageThumbnail) {
      state.pageThumbnail = itemData.thumbnail;
    }

    // Best Referer priority: captured Referer -> iframe/page documentUrl -> initiator -> tab.url
    const fallbackReferer =
      itemData.referer ||
      itemData.documentUrl ||
      (itemData.initiator && /^https?:\/\//i.test(itemData.initiator) ? `${itemData.initiator}/` : '') ||
      tab?.url ||
      '';

    const existingIdx = state.items.findIndex((x) => x.url === itemData.url);
    const now = Date.now();

    let replacedSynKey = '';
    if (existingIdx >= 0) {
      const existing = state.items[existingIdx];
      if (itemData.syntheticKey && existing.syntheticKey && existing.syntheticKey !== itemData.syntheticKey) {
        replacedSynKey = existing.syntheticKey;
      }
      state.items[existingIdx] = {
        ...existing,
        size: Math.max(existing.size || 0, itemData.size || 0) || existing.size || itemData.size || null,
        referer: itemData.referer || existing.referer || fallbackReferer,
        origin: itemData.origin || existing.origin || '',
        authorization: itemData.authorization || existing.authorization || '',
        documentUrl: itemData.documentUrl || existing.documentUrl || '',
        initiator: itemData.initiator || existing.initiator || '',
        tabId,
        frameId: itemData.frameId ?? existing.frameId ?? 0,
        dispositionFilename: itemData.dispositionFilename || existing.dispositionFilename || '',
        pageTitle: tab?.title || existing.pageTitle || itemData.pageTitle || '',
        thumbnail: itemData.thumbnail || existing.thumbnail || state.pageThumbnail || '',
        width: itemData.width || existing.width || null,
        height: itemData.height || existing.height || null,
        duration: itemData.duration || existing.duration || null,
        subtitleLabel: itemData.subtitleLabel || existing.subtitleLabel || '',
        syntheticKey: itemData.syntheticKey || existing.syntheticKey || '',
        source: existing.source === 'network' ? 'network' : itemData.source,
        detectedAt: now
      };
    } else {
      const newItem = {
        id: createItemId(itemData.url),
        url: itemData.url,
        category: itemData.category,
        type: itemData.type,
        format: itemData.format,
        ext: itemData.ext,
        mime: itemData.mime || '',
        size: itemData.size || null,
        dispositionFilename: itemData.dispositionFilename || '',
        referer: fallbackReferer,
        origin: itemData.origin || '',
        authorization: itemData.authorization || '',
        documentUrl: itemData.documentUrl || '',
        initiator: itemData.initiator || '',
        tabId,
        frameId: itemData.frameId ?? 0,
        pageTitle: tab?.title || itemData.pageTitle || '',
        pageUrl: tab?.url || itemData.pageUrl || '',
        thumbnail: itemData.thumbnail || state.pageThumbnail || '',
        hostname: getHostname(itemData.url),
        width: itemData.width || null,
        height: itemData.height || null,
        duration: itemData.duration || null,
        subtitleLabel: itemData.subtitleLabel || '',
        syntheticKey: itemData.syntheticKey || '',
        source: itemData.source || 'network',
        detectedAt: now
      };

      state.items.unshift(newItem);
      if (state.items.length > MAX_ITEMS_PER_TAB) {
        const evicted = state.items.splice(MAX_ITEMS_PER_TAB);
        await removeSyntheticKeysFromItems(evicted);
      }
    }

    if (replacedSynKey) {
      await removeSyntheticKeysFromItems([{ syntheticKey: replacedSynKey }]);
    }

    await writeTabState(tabId, state);
  });
}

// ---------- Offscreen Document Manager ----------

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL('offscreen/offscreen.html');

  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  } else if (chrome.offscreen?.hasDocument && (await chrome.offscreen.hasDocument())) {
    return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['BLOBS', 'DOM_PARSER'],
    justification: 'Download HLS/DASH segments, decrypt AES-128, parse MPD XML, and mux MP4 Blobs in the background.'
  });

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

function sendToOffscreen(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ ...payload, target: 'offscreen' }, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: true });
    });
  });
}

// ---------- WebRequest Listeners ----------

function handleBeforeSendHeaders(details) {
  if (details.tabId < 0) return;
  if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;

  const referer = getHeaderValue(details.requestHeaders, 'referer');
  const origin = getHeaderValue(details.requestHeaders, 'origin');
  const authorization = getHeaderValue(details.requestHeaders, 'authorization');

  if (referer || origin || authorization) {
    requestHeadersMap.set(details.requestId, {
      referer,
      origin,
      authorization,
      ts: Date.now()
    });
    pruneRequestHeadersMap();
  }
}

function recordTabHtmlUrl(tabId, url) {
  if (!Number.isInteger(tabId) || tabId < 0 || !url) return;
  let set = tabHtmlUrls.get(tabId);
  if (!set) {
    set = new Set();
    tabHtmlUrls.set(tabId, set);
  }
  if (set.size > 250) set.clear();
  set.add(url);
}

function recordTabRedirect(tabId, fromUrl, toUrl) {
  if (!Number.isInteger(tabId) || tabId < 0 || !fromUrl || !toUrl) return;
  let map = tabRedirectSources.get(tabId);
  if (!map) {
    map = new Map();
    tabRedirectSources.set(tabId, map);
  }
  if (map.size > 250) map.clear();
  map.set(fromUrl, toUrl);
}

function handleBeforeRedirect(details) {
  if (details.tabId < 0) return;
  if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
  if (details.url && details.redirectUrl) {
    recordTabRedirect(details.tabId, details.url, details.redirectUrl);
  }
}

function handleHeadersReceived(details) {
  if (details.tabId < 0) return;
  if (details.initiator && details.initiator.startsWith('chrome-extension://')) return;
  if (details.documentUrl && details.documentUrl.startsWith('chrome-extension://')) return;

  const status = details.statusCode || 0;
  // Ignore 3xx redirects so temporary redirectors (e.g. .../bg.mp4 -> 302 -> googlevideo)
  // are NEVER recorded instead of the real 200/206 media response!
  if (status < 200 || status >= 300) return;

  const contentType = getHeaderValue(details.responseHeaders, 'content-type');
  const lowerCt = contentType.toLowerCase();
  if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
    recordTabHtmlUrl(details.tabId, details.url);
    return;
  }

  const contentLength = getHeaderValue(details.responseHeaders, 'content-length');
  const contentRange = getHeaderValue(details.responseHeaders, 'content-range');
  const contentDisposition = getHeaderValue(details.responseHeaders, 'content-disposition');

  const classified = classifyMedia({
    url: details.url,
    contentType,
    contentLength,
    contentRange,
    contentDisposition
  });

  if (!classified) return;

  const captured = requestHeadersMap.get(details.requestId) || {};
  recordMediaItem(details.tabId, {
    ...classified,
    url: details.url,
    referer: captured.referer || '',
    origin: captured.origin || '',
    authorization: captured.authorization || '',
    documentUrl: details.documentUrl || '',
    initiator: details.initiator || '',
    frameId: details.frameId ?? 0,
    source: 'network'
  });
}

function cleanupRequestHeader(details) {
  requestHeadersMap.delete(details.requestId);
}

const reqFilter = { urls: ['<all_urls>'] };
try {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    handleBeforeSendHeaders,
    reqFilter,
    ['requestHeaders', 'extraHeaders']
  );
} catch {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    handleBeforeSendHeaders,
    reqFilter,
    ['requestHeaders']
  );
}

chrome.webRequest.onBeforeRedirect.addListener(handleBeforeRedirect, reqFilter);

try {
  chrome.webRequest.onHeadersReceived.addListener(
    handleHeadersReceived,
    reqFilter,
    ['responseHeaders', 'extraHeaders']
  );
} catch {
  chrome.webRequest.onHeadersReceived.addListener(
    handleHeadersReceived,
    reqFilter,
    ['responseHeaders']
  );
}

chrome.webRequest.onCompleted.addListener(cleanupRequestHeader, reqFilter);
chrome.webRequest.onErrorOccurred.addListener(cleanupRequestHeader, reqFilter);

// ---------- Tab & Download Lifecycle ----------

chrome.tabs.onRemoved.addListener(async (tabId) => {
  tabBaseUrls.delete(tabId);
  tabHtmlUrls.delete(tabId);
  tabRedirectSources.delete(tabId);
  let pooledChanged = false;
  for (const [origin, entry] of batchOriginTabs) {
    if (entry.tabId === tabId) {
      clearTimeout(entry.idleTimer);
      batchOriginTabs.delete(origin);
      pooledChanged = true;
    }
  }
  if (pooledChanged) await persistPooledTabIds();
  try {
    const prev = await readTabState(tabId);
    const synKeys = (prev.items || []).map((i) => i?.syntheticKey).filter(Boolean);
    await chrome.storage.session.remove([tabStorageKey(tabId), ...synKeys]);
  } catch {
    // ignore
  }
  await removeHeaderRule(allocateRuleId(tabId));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const newBase = stripHash(changeInfo.url);
    const cachedPrev = tabBaseUrls.get(tabId);
    tabBaseUrls.set(tabId, newBase);

    enqueueTabUpdate(tabId, async () => {
      const state = await readTabState(tabId);
      const prevBase = cachedPrev || stripHash(state.tabUrl);

      if (prevBase && prevBase !== newBase) {
        tabHtmlUrls.delete(tabId);
        tabRedirectSources.delete(tabId);
        await removeSyntheticKeysFromItems(state.items);
        await writeTabState(tabId, {
          tabUrl: changeInfo.url,
          pageTitle: tab?.title || '',
          pageThumbnail: '',
          items: [],
          images: [],
          mseCount: 0,
          mseStats: {
            enabled: state.mseStats?.enabled || false,
            videoBytes: 0,
            audioBytes: 0,
            videoChunks: 0,
            audioChunks: 0,
            videoMime: '',
            audioMime: ''
          }
        });
      } else if (!state.tabUrl) {
        state.tabUrl = changeInfo.url;
        await writeTabState(tabId, state);
      }
    });
  } else if (changeInfo.title) {
    enqueueTabUpdate(tabId, async () => {
      const state = await readTabState(tabId);
      if (state.pageTitle !== changeInfo.title) {
        state.pageTitle = changeInfo.title;
        for (const item of state.items) {
          if (!item.pageTitle) item.pageTitle = changeInfo.title;
        }
        await writeTabState(tabId, state);
      }
    });
  }
});

// Enforce exact .mp4/.zip filenames on blob: URLs (prevents Chrome UUID / .htm overrides!)
if (chrome.downloads?.onDeterminingFilename) {
  chrome.downloads.onDeterminingFilename.addListener((downloadItem, suggest) => {
    const desired = pendingFilenameByUrl.get(downloadItem.url);
    if (desired) {
      pendingFilenameByUrl.delete(downloadItem.url);
      suggest({ filename: desired, conflictAction: 'uniquify' });
    }
  });
}

chrome.downloads.onChanged.addListener((delta) => {
  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    if (downloadRuleMap.has(delta.id)) {
      const ruleId = downloadRuleMap.get(delta.id);
      downloadRuleMap.delete(delta.id);
      removeHeaderRule(ruleId);
    }
    if (downloadBlobUrlMap.has(delta.id)) {
      const blobUrl = downloadBlobUrlMap.get(delta.id);
      downloadBlobUrlMap.delete(delta.id);
      sendToOffscreen({ action: 'OFFSCREEN_REVOKE_BLOB', blobUrl });
    }
  }
});

// ---------- 3-Tier Anti-403 Manifest Fetcher ----------

async function attemptDirectFetch(url, headerOpts) {
  const ruleId = await applyBackgroundHeaderRule(url, headerOpts);
  try {
    let response;
    try {
      response = await fetch(url, { credentials: 'include' });
    } catch {
      response = await fetch(url, { credentials: 'omit' });
    }
    if (!response.ok) {
      return { ok: false, status: response.status, error: `HTTP ${response.status} ao carregar manifesto.` };
    }
    const text = await response.text();
    return { ok: true, text, finalUrl: response.url || url };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Erro de rede ao carregar manifesto.' };
  } finally {
    if (ruleId) await removeHeaderRule(ruleId);
  }
}

async function attemptInPageFrameFetch(url, tabId, frameId = 0) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    return { ok: false, error: 'Aba de origem indisponível.' };
  }
  try {
    const target = Number.isInteger(frameId) && frameId >= 0
      ? { tabId, frameIds: [frameId] }
      : { tabId };
    const results = await chrome.scripting.executeScript({
      target,
      func: async (targetUrl) => {
        try {
          const resp = await fetch(targetUrl, { credentials: 'include' });
          if (!resp.ok) return { ok: false, status: resp.status };
          return { ok: true, text: await resp.text(), finalUrl: resp.url || targetUrl };
        } catch (e) {
          return { ok: false, error: e?.message || 'fetch failed' };
        }
      },
      args: [url]
    });
    const r = results?.[0]?.result;
    if (r?.ok) return r;
    return { ok: false, status: r?.status || 0, error: r?.error || `HTTP ${r?.status || 403}` };
  } catch (err) {
    return { ok: false, error: err?.message || 'Falha no fallback na página.' };
  }
}

async function fetchManifestTextResilient({
  url,
  referer = '',
  origin = '',
  documentUrl = '',
  initiator = '',
  authorization = '',
  tabId = -1,
  frameId = 0
}) {
  // Tier 1: Extension fetch with exact captured Referer, Origin (or removed Origin), Authorization
  const primaryReferer = referer || documentUrl || (initiator ? `${initiator}/` : '');
  const res1 = await attemptDirectFetch(url, {
    referer: primaryReferer,
    origin,
    authorization
  });
  if (res1.ok) return res1;

  // Tier 2: If 403/401, retry with alternate iframe/initiator Referer & Origin explicitly stripped
  if (res1.status === 403 || res1.status === 401 || res1.status === 400) {
    const altReferer =
      documentUrl && documentUrl !== primaryReferer
        ? documentUrl
        : initiator && `${initiator}/` !== primaryReferer
          ? `${initiator}/`
          : primaryReferer;
    const res2 = await attemptDirectFetch(url, {
      referer: altReferer,
      origin: '',
      authorization
    });
    if (res2.ok) return res2;

    // Tier 2b: Retry with NO Referer at all (some CDNs block non-whitelisted referers but allow empty)
    const res2b = await attemptDirectFetch(url, {
      referer: '',
      origin: '',
      authorization
    });
    if (res2b.ok) return res2b;

    // Tier 3: Execute fetch inside the originating browser tab/iframe (100% identical cookies, Sec-Fetch, TLS, Referer)
    if (Number.isInteger(tabId) && tabId >= 0) {
      const res3 = await attemptInPageFrameFetch(url, tabId, frameId);
      if (res3.ok) return res3;
      if (frameId !== 0) {
        const res3Top = await attemptInPageFrameFetch(url, tabId, 0);
        if (res3Top.ok) return res3Top;
      }
    }
  }

  return res1;
}

// ---------- Same-Origin Live Tab Proxy (Beats Sec-Fetch-Site / SameSite / Cloudflare 403) ----------

function getUrlOrigin(url) {
  if (!url || typeof url !== 'string') return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function waitForTabLoad(tabId, maxMs = 12_000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done();
    };
    const timer = setTimeout(done, maxMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || tab?.status === 'complete') done();
    });
  });
}

async function releasePooledOriginTabs() {
  const entries = Array.from(batchOriginTabs.entries());
  batchOriginTabs.clear();
  await persistPooledTabIds();
  for (const [, entry] of entries) {
    clearTimeout(entry.idleTimer);
    try {
      await chrome.tabs.remove(entry.tabId);
    } catch {
      // already closed
    }
  }
}

function refreshPooledTabTimer(origin, entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(async () => {
    if (batchOriginTabs.get(origin) === entry) {
      batchOriginTabs.delete(origin);
      await persistPooledTabIds();
      try {
        await chrome.tabs.remove(entry.tabId);
      } catch {
        // ignore
      }
    }
  }, 25_000);
}

/**
 * Finds or creates a real browser tab matching targetUrl's origin so chrome.scripting.executeScript
 * runs with genuine Sec-Fetch-Site: same-origin, SameSite=Strict/Lax cookies, cf_clearance & Referer.
 */
async function acquireSameOriginTab(targetUrl, fallbackPageUrl = '', preferredTabId = -1, { keepPooled = true } = {}) {
  const targetOrigin = getUrlOrigin(targetUrl);
  if (!targetOrigin) return null;

  // 1. Check preferred tabId first
  if (Number.isInteger(preferredTabId) && preferredTabId >= 0) {
    try {
      const tab = await chrome.tabs.get(preferredTabId);
      if (tab?.url && !tab.discarded && getUrlOrigin(tab.url) === targetOrigin) {
        return { tabId: tab.id, tabUrl: tab.url, created: false, pooled: false };
      }
    } catch {
      // tab closed
    }
  }

  // 2. Check pooled background tab for this origin
  const pooled = batchOriginTabs.get(targetOrigin);
  if (pooled) {
    try {
      const tab = await chrome.tabs.get(pooled.tabId);
      if (tab?.url && !tab.discarded && getUrlOrigin(tab.url) === targetOrigin) {
        refreshPooledTabTimer(targetOrigin, pooled);
        return { tabId: tab.id, tabUrl: tab.url, created: false, pooled: true };
      }
    } catch {
      clearTimeout(pooled.idleTimer);
      batchOriginTabs.delete(targetOrigin);
      await persistPooledTabIds();
    }
  }

  // 3. Check any already-open normal tab on the same origin (prefer exact fallbackPageUrl match)
  try {
    const allTabs = await chrome.tabs.query({});
    const sameOriginTabs = allTabs.filter(
      (t) => t.id !== undefined && !t.discarded && t.url && getUrlOrigin(t.url) === targetOrigin
    );
    if (sameOriginTabs.length > 0) {
      const exact = fallbackPageUrl ? sameOriginTabs.find((t) => t.url === fallbackPageUrl) : null;
      const chosen = exact || sameOriginTabs[0];
      return { tabId: chosen.id, tabUrl: chosen.url, created: false, pooled: false };
    }
  } catch {
    // ignore
  }

  // 4. Open a muted background tab on the same origin (exact episode page if same origin, else origin root)
  const openUrl =
    fallbackPageUrl && getUrlOrigin(fallbackPageUrl) === targetOrigin
      ? fallbackPageUrl
      : `${targetOrigin}/`;

  try {
    const createdTab = await chrome.tabs.create({ url: openUrl, active: false });
    try {
      await chrome.tabs.update(createdTab.id, { muted: true });
    } catch {
      // ignore
    }
    await waitForTabLoad(createdTab.id, 12_000);
    if (keepPooled) {
      const entry = { tabId: createdTab.id, idleTimer: null };
      refreshPooledTabTimer(targetOrigin, entry);
      batchOriginTabs.set(targetOrigin, entry);
      await persistPooledTabIds();
      return { tabId: createdTab.id, tabUrl: openUrl, created: false, pooled: true };
    }
    return { tabId: createdTab.id, tabUrl: openUrl, created: true, pooled: false };
  } catch {
    return null;
  }
}

async function probeInsideSameOriginTab(tabId, targetUrl, frameId = 0) {
  try {
    const target = Number.isInteger(frameId) && frameId > 0
      ? { tabId, frameIds: [frameId] }
      : { tabId };
    const results = await chrome.scripting.executeScript({
      target,
      func: async (url) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 14_000);
        try {
          const resp = await fetch(url, { credentials: 'include', signal: ctrl.signal });
          if (!resp.ok) {
            return { ok: false, status: resp.status, error: `HTTP ${resp.status} (aba)` };
          }
          const contentType = resp.headers.get('content-type') || '';
          const contentRange = resp.headers.get('content-range') || '';
          const contentLength = Number(resp.headers.get('content-length')) || 0;
          const finalUrl = resp.url || url;

          const lowerCt = contentType.toLowerCase();
          if (lowerCt.includes('text/html') || lowerCt.includes('application/xhtml+xml')) {
            const text = await resp.text();
            const sample = Array.from(new TextEncoder().encode(text.slice(0, 1024)));
            return {
              ok: true,
              status: resp.status,
              finalUrl,
              contentType,
              contentRange,
              contentLength,
              sampleArr: sample,
              htmlText: text.slice(0, 500_000)
            };
          }

          let sampleArr = [];
          if (resp.body?.getReader) {
            const reader = resp.body.getReader();
            const chunks = [];
            let readLen = 0;
            try {
              while (readLen < 4096) {
                const { done, value } = await reader.read();
                if (done || !value) break;
                chunks.push(value);
                readLen += value.byteLength;
              }
            } finally {
              try { await reader.cancel(); } catch { /* ignore */ }
              try { ctrl.abort(); } catch { /* ignore */ }
            }
            const merged = new Uint8Array(readLen);
            let off = 0;
            for (const c of chunks) {
              merged.set(c, off);
              off += c.byteLength;
            }
            sampleArr = Array.from(merged);
          }

          return {
            ok: true,
            status: resp.status,
            finalUrl,
            contentType,
            contentRange,
            contentLength,
            sampleArr,
            htmlText: ''
          };
        } catch (e) {
          return { ok: false, status: 0, error: e?.message || 'Erro no fetch em aba.' };
        } finally {
          clearTimeout(timer);
        }
      },
      args: [targetUrl]
    });

    const r = results?.[0]?.result;
    if (!r || !r.ok) {
      return r || { ok: false, status: 0, error: 'Falha ao sondar na aba de origem.' };
    }

    const sampleBytes = new Uint8Array(r.sampleArr || []);
    const sig = detectMediaSignature(sampleBytes, r.contentType || '');
    const totalSize = parseContentRangeTotal(r.contentRange || '') || (r.status === 200 ? r.contentLength : 0);

    let htmlText = r.htmlText || '';
    if (sig.isHtml && !htmlText) {
      // Server returned HTML without text/html Content-Type -> fetch full HTML text in same tab for unwrapping
      try {
        const htmlRes = await chrome.scripting.executeScript({
          target,
          func: async (u) => {
            try {
              const resp = await fetch(u, { credentials: 'include' });
              return resp.ok ? (await resp.text()).slice(0, 500_000) : '';
            } catch {
              return '';
            }
          },
          args: [r.finalUrl || targetUrl]
        });
        htmlText = htmlRes?.[0]?.result || '';
      } catch {
        // ignore
      }
    }

    return {
      ok: true,
      finalUrl: r.finalUrl || targetUrl,
      contentType: r.contentType || '',
      totalSize,
      sig,
      sampleBytes,
      htmlText,
      requiresPageContext: true,
      proxyTabId: tabId,
      winningHeaders: { referer: '', origin: '', authorization: '' }
    };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Aba inacessível.' };
  }
}

async function startPageStreamToOffscreen({ item, url, streamId }) {
  const targetUrl = url || item?.url;
  if (!targetUrl || !streamId) {
    return { ok: false, error: 'Parâmetros ausentes para stream em aba.' };
  }

  const acquired = await acquireSameOriginTab(
    targetUrl,
    item?.pageUrl || item?.referer || '',
    item?.tabId ?? -1,
    { keepPooled: true }
  );
  if (!acquired) {
    return { ok: false, error: 'Não foi possível abrir aba de mesma origem para baixar o vídeo.' };
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: acquired.tabId },
      func: (fetchUrl, sid) => {
        const port = chrome.runtime.connect({ name: `openvdh_pstream_${sid}` });
        const ctrl = new AbortController();
        let aborted = false;

        port.onDisconnect.addListener(() => {
          aborted = true;
          try { ctrl.abort(); } catch { /* ignore */ }
        });

        const u8ToBase64 = (u8) => {
          let bin = '';
          const step = 0x8000;
          for (let i = 0; i < u8.length; i += step) {
            bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
          }
          return btoa(bin);
        };

        (async () => {
          try {
            const resp = await fetch(fetchUrl, { credentials: 'include', signal: ctrl.signal });
            if (!resp.ok) {
              if (!aborted) port.postMessage({ type: 'error', error: `HTTP ${resp.status} (aba)` });
              return;
            }
            const contentType = resp.headers.get('content-type') || '';
            const totalBytes = Number(resp.headers.get('content-length')) || 0;
            if (!aborted) {
              port.postMessage({
                type: 'meta',
                contentType,
                totalBytes,
                finalUrl: resp.url || fetchUrl
              });
            }

            if (!resp.body?.getReader) {
              const buf = new Uint8Array(await resp.arrayBuffer());
              if (!aborted) {
                port.postMessage({ type: 'chunk', b64: u8ToBase64(buf) });
                port.postMessage({ type: 'done' });
              }
              return;
            }

            const reader = resp.body.getReader();
            const FLUSH_SIZE = 512 * 1024;
            let pending = [];
            let pendingLen = 0;

            const flush = () => {
              if (pendingLen === 0 || aborted) return;
              const merged = new Uint8Array(pendingLen);
              let off = 0;
              for (const p of pending) {
                merged.set(p, off);
                off += p.byteLength;
              }
              pending = [];
              pendingLen = 0;
              port.postMessage({ type: 'chunk', b64: u8ToBase64(merged) });
            };

            let firstFlushed = false;
            while (!aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              pending.push(value);
              pendingLen += value.byteLength;
              // Flush first chunk immediately so Offscreen can verify magic bytes right away!
              if (!firstFlushed || pendingLen >= FLUSH_SIZE) {
                firstFlushed = true;
                flush();
              }
            }
            flush();
            if (!aborted) port.postMessage({ type: 'done' });
          } catch (e) {
            if (!aborted) {
              port.postMessage({ type: 'error', error: e?.message || 'Erro no stream da aba.' });
            }
          }
        })();
      },
      args: [targetUrl, streamId]
    });
    return { ok: true, tabId: acquired.tabId };
  } catch (err) {
    return { ok: false, error: err?.message || 'Falha ao injetar downloader na aba de origem.' };
  }
}

// ---------- Direct Media Pre-flight Probe & HTML-Trap Protection ----------

async function probeOnce(url, headerOpts, useRange = true) {
  const ruleId = await applyBackgroundHeaderRule(url, { ...headerOpts, mediaAccept: true });
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 12_000);
  try {
    const fetchHeaders = useRange ? { Range: 'bytes=0-2047', Accept: '*/*' } : undefined;
    let response;
    try {
      response = await fetch(url, {
        credentials: 'include',
        ...(fetchHeaders ? { headers: fetchHeaders } : {}),
        signal: ctrl.signal
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      response = await fetch(url, {
        credentials: 'omit',
        ...(fetchHeaders ? { headers: fetchHeaders } : {}),
        signal: ctrl.signal
      });
    }

    if (!response.ok) {
      return { ok: false, status: response.status, error: `HTTP ${response.status}` };
    }

    const contentType = response.headers.get('content-type') || '';
    const contentRange = response.headers.get('content-range') || '';
    const contentLength = Number(response.headers.get('content-length')) || 0;
    const totalSize = parseContentRangeTotal(contentRange) || (response.status === 200 ? contentLength : 0);

    // Read only up to first ~4 KB so we never download the whole movie during probe!
    let sampleBytes = new Uint8Array(0);
    if (response.body?.getReader) {
      const reader = response.body.getReader();
      const chunks = [];
      let readLen = 0;
      try {
        while (readLen < 4096) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          chunks.push(value);
          readLen += value.byteLength;
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
        try { ctrl.abort(); } catch { /* ignore */ }
      }
      sampleBytes = new Uint8Array(readLen);
      let off = 0;
      for (const c of chunks) {
        sampleBytes.set(c, off);
        off += c.byteLength;
      }
    }

    const sig = detectMediaSignature(sampleBytes, contentType);
    return {
      ok: true,
      finalUrl: response.url || url,
      contentType,
      totalSize,
      sig,
      sampleBytes,
      requiresPageContext: false,
      winningHeaders: headerOpts
    };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'Erro de rede na verificação.' };
  } finally {
    clearTimeout(timeout);
    if (ruleId) await removeHeaderRule(ruleId);
  }
}

async function unwrapHtmlCandidates(htmlText, baseUrl, item, depth) {
  if (!htmlText || depth >= 2) return null;
  const { mediaUrls, iframeUrls } = extractCandidateUrlsFromHtmlText(htmlText, baseUrl);

  for (const cand of mediaUrls.slice(0, 4)) {
    if (!cand.url || cand.url === item.url) continue;
    const probed = await probeDirectMediaResilient(
      {
        ...item,
        url: cand.url,
        referer: baseUrl,
        documentUrl: baseUrl
      },
      depth + 1
    );
    if (probed.ok && !probed.sig?.isHtml) return probed;
  }

  for (const ifrUrl of iframeUrls.slice(0, 3)) {
    if (!ifrUrl || ifrUrl === item.url || ifrUrl === baseUrl) continue;
    const probed = await probeDirectMediaResilient(
      {
        ...item,
        url: ifrUrl,
        referer: baseUrl,
        documentUrl: baseUrl
      },
      depth + 1
    );
    if (probed.ok && !probed.sig?.isHtml) return probed;
  }

  return null;
}

async function probeDirectMediaResilient(item, depth = 0) {
  const primaryReferer =
    item.referer ||
    item.documentUrl ||
    (item.initiator && /^https?:\/\//i.test(item.initiator) ? `${item.initiator}/` : '');
  const originReferer = getUrlOrigin(primaryReferer || item.url)
    ? `${getUrlOrigin(primaryReferer || item.url)}/`
    : '';

  // Tier 1: Fast Range probe (2 KB)
  const rangeAttempts = [
    { referer: primaryReferer, origin: item.origin || '', authorization: item.authorization || '' }
  ];
  if (item.documentUrl && item.documentUrl !== primaryReferer) {
    rangeAttempts.push({ referer: item.documentUrl, origin: '', authorization: item.authorization || '' });
  }

  let lastResult = null;
  for (const opts of rangeAttempts) {
    const res = await probeOnce(item.url, opts, true);
    lastResult = res;
    if (res.ok && !res.sig.isHtml) return res;
  }

  // Tier 2: NO-Range streaming probe (avoids CORS preflight & PHP/WAF Range-403!)
  if (!lastResult?.ok || lastResult.sig?.isHtml) {
    const noRangeAttempts = [];
    if (primaryReferer) {
      noRangeAttempts.push({ referer: primaryReferer, origin: '', authorization: item.authorization || '' });
    }
    if (originReferer && originReferer !== primaryReferer) {
      noRangeAttempts.push({ referer: originReferer, origin: '', authorization: item.authorization || '' });
    }
    noRangeAttempts.push({
      referer: '',
      origin: '',
      authorization: item.authorization || '',
      removeRefererIfMissing: true
    });

    for (const opts of noRangeAttempts) {
      const res = await probeOnce(item.url, opts, false);
      lastResult = res;
      if (res.ok && !res.sig.isHtml) return res;
    }
  }

  // Tier 3: HTML wrapper unwrapping (when SW got 200 text/html player page)
  if (depth < 2 && lastResult?.ok && lastResult.sig?.isHtml) {
    const htmlFetch = await attemptDirectFetch(lastResult.finalUrl || item.url, {
      referer: primaryReferer,
      origin: ''
    });
    if (htmlFetch.ok && htmlFetch.text) {
      const unwrapped = await unwrapHtmlCandidates(htmlFetch.text, htmlFetch.finalUrl || item.url, item, depth);
      if (unwrapped) return unwrapped;
    }
  }

  // Tier 4: Same-Origin Live Tab Probe (beats Sec-Fetch-Site: same-origin, SameSite cookies, Cloudflare 403!)
  if (depth < 2 && (!lastResult?.ok || lastResult.sig?.isHtml)) {
    const acquired = await acquireSameOriginTab(
      item.url,
      item.pageUrl || item.referer || '',
      item.tabId ?? -1,
      { keepPooled: true }
    );
    if (acquired) {
      const tabProbe = await probeInsideSameOriginTab(acquired.tabId, item.url, item.frameId ?? 0);
      if (tabProbe.ok && !tabProbe.sig?.isHtml) {
        // If the same-origin endpoint redirected to a different CDN (e.g. googlevideo.com),
        // check if SW/Offscreen can fetch that final CDN URL directly for maximum speed!
        if (tabProbe.finalUrl && getUrlOrigin(tabProbe.finalUrl) !== getUrlOrigin(item.url)) {
          const directCheck = await probeOnce(tabProbe.finalUrl, { referer: '', origin: '', removeRefererIfMissing: true }, false);
          if (directCheck.ok && !directCheck.sig?.isHtml) {
            return directCheck;
          }
        }
        return tabProbe;
      }
      if (tabProbe.ok && tabProbe.sig?.isHtml && tabProbe.htmlText) {
        const unwrapped = await unwrapHtmlCandidates(tabProbe.htmlText, tabProbe.finalUrl || item.url, item, depth);
        if (unwrapped) return unwrapped;
        lastResult = tabProbe;
      } else if (tabProbe.status && !lastResult?.status) {
        lastResult = tabProbe;
      }
    }
  }

  return lastResult || { ok: false, error: 'Falha ao verificar resposta do servidor.' };
}

async function tryInPageVerifiedMediaDownload(item, filename) {
  const targetUrl = item.url;
  const acquired = await acquireSameOriginTab(
    targetUrl,
    item.pageUrl || item.referer || '',
    item.tabId ?? -1,
    { keepPooled: false }
  );
  if (!acquired) {
    return { ok: false, error: 'Não foi possível abrir aba de mesma origem para o download.' };
  }

  const tabId = acquired.tabId;
  const frameId = !acquired.created && Number.isInteger(item.frameId) && item.frameId > 0 ? item.frameId : 0;

  try {
    const target = frameId > 0 ? { tabId, frameIds: [frameId] } : { tabId };
    const results = await chrome.scripting.executeScript({
      target,
      func: async (url, outName) => {
        try {
          const resp = await fetch(url, { credentials: 'include' });
          if (!resp.ok) return { ok: false, error: `HTTP ${resp.status} na página` };
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html') || ct.includes('xhtml')) {
            return { ok: false, error: 'Página de origem também recebeu HTML em vez de vídeo.' };
          }
          const blob = await resp.blob();
          const headBytes = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
          const headStr = new TextDecoder('utf-8', { fatal: false }).decode(headBytes).replace(/^\uFEFF/, '').trimStart();
          if (/^(?:<!doctype\b|<html\b|<head\b|<body\b|<script\b|<div\b|<iframe\b)/i.test(headStr)) {
            return { ok: false, error: 'Conteúdo recebido é HTML, não um arquivo de vídeo.' };
          }
          const objUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = objUrl;
          a.download = outName;
          a.style.display = 'none';
          (document.body || document.documentElement).appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 60_000);
          return { ok: true, filename: outName, size: blob.size };
        } catch (e) {
          return { ok: false, error: e?.message || 'Erro no fetch dentro da página.' };
        }
      },
      args: [targetUrl, filename]
    });

    const result = results?.[0]?.result || { ok: false, error: 'Falha ao executar download na aba de origem.' };
    if (acquired.created) {
      // Give Chrome a moment to hand off the blob download before closing temporary tab
      setTimeout(() => chrome.tabs.remove(tabId).catch(() => {}), result.ok ? 4000 : 200);
    }
    return result;
  } catch (err) {
    if (acquired.created) chrome.tabs.remove(tabId).catch(() => {});
    return { ok: false, error: err?.message || 'Frame de origem inacessível.' };
  }
}

// ---------- Deep Page / DOM / Gallery Scanner ----------

async function sendToTabFrame(tabId, message, frameId = 0) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, message, { frameId }, (res) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res || null);
      });
    } catch {
      resolve(null);
    }
  });
}

async function scanTabDeep(tabId) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return readTabState(tabId);
  }

  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) {
    return readTabState(tabId);
  }

  const settings = await getSettings();
  let framePayloads = [];

  try {
    let results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (minPx) =>
        typeof window.__OPENVDH_COLLECT_MEDIA__ === 'function'
          ? window.__OPENVDH_COLLECT_MEDIA__(minPx)
          : null,
      args: [settings.minGalleryImagePx]
    });

    if (!results?.some((r) => r?.result)) {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content/page-bridge.js']
      });
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: (minPx) =>
          typeof window.__OPENVDH_COLLECT_MEDIA__ === 'function'
            ? window.__OPENVDH_COLLECT_MEDIA__(minPx)
            : null,
        args: [settings.minGalleryImagePx]
      });
    }

    framePayloads = (results || [])
      .filter((r) => r?.result)
      .map((r) => ({ frameId: r.frameId, data: r.result }));
  } catch {
    const fallbackRes = await sendToTabFrame(tabId, {
      action: 'COLLECT_DEEP_PAGE_MEDIA',
      minImagePx: settings.minGalleryImagePx
    }, 0);
    if (fallbackRes?.data) {
      framePayloads = [{ frameId: 0, data: fallbackRes.data }];
    }
  }

  if (framePayloads.length === 0) {
    return readTabState(tabId);
  }

  let totalMseCount = 0;
  let bestThumbnail = '';
  let bestMseStats = null;
  let bestMseFrameId = 0;
  const allImages = [];
  const seenImgUrls = new Set();

  for (const { frameId, data } of framePayloads) {
    totalMseCount += data.mseCount || 0;
    if (data.pageThumbnail && !bestThumbnail) bestThumbnail = data.pageThumbnail;

    const frameMseTotal = (data.mseStats?.videoBytes || 0) + (data.mseStats?.audioBytes || 0);
    const bestMseTotal = (bestMseStats?.videoBytes || 0) + (bestMseStats?.audioBytes || 0);
    if (!bestMseStats || frameMseTotal > bestMseTotal || (data.mseStats?.enabled && !bestMseStats.enabled)) {
      bestMseStats = data.mseStats;
      if (frameMseTotal > 0 || !bestMseFrameId) bestMseFrameId = frameId;
    }

    for (const img of data.images || []) {
      if (seenImgUrls.has(img.url)) continue;
      seenImgUrls.add(img.url);
      allImages.push(img);
      if (allImages.length >= 120) break;
    }

    const knownHtmlSet = tabHtmlUrls.get(tabId);
    const knownRedirects = tabRedirectSources.get(tabId);
    const currentSnapshot = await readTabState(tabId);
    const hasNetworkMedia = (currentSnapshot.items || []).some(
      (i) => i.source === 'network' && (i.category === 'stream' || i.category === 'video')
    );

    for (const entry of data.media || []) {
      // Never re-add a DOM URL that Chrome's network stack ALREADY proved returned text/html!
      if (knownHtmlSet?.has(entry.url)) continue;
      // If entry.url redirected (e.g. bg.mp4 -> 302 -> googlevideo) and we already sniffed the real target, skip redirector!
      if (knownRedirects?.has(entry.url) && hasNetworkMedia) continue;

      const fallbackMime = entry.tag === 'audio' ? 'audio/mpeg' : 'video/mp4';
      const classified =
        classifyMedia({ url: entry.url }) ||
        classifyMedia({ url: entry.url, contentType: fallbackMime });

      if (classified) {
        await recordMediaItem(tabId, {
          ...classified,
          url: entry.url,
          width: entry.width,
          height: entry.height,
          duration: entry.duration,
          thumbnail: entry.thumbnail || data.pageThumbnail || bestThumbnail || '',
          referer: entry.pageUrl || tab.url,
          documentUrl: entry.pageUrl || tab.url,
          frameId,
          pageTitle: tab.title || entry.pageTitle,
          pageUrl: tab.url,
          source: 'dom'
        });
      }
    }

    for (const sub of data.subtitles || []) {
      const classified =
        classifyMedia({ url: sub.url }) ||
        classifyMedia({ url: sub.url, contentType: 'text/vtt' });
      if (classified) {
        await recordMediaItem(tabId, {
          ...classified,
          url: sub.url,
          subtitleLabel: sub.label || sub.lang || '',
          referer: sub.pageUrl || tab.url,
          documentUrl: sub.pageUrl || tab.url,
          frameId,
          pageTitle: tab.title || sub.pageTitle,
          pageUrl: tab.url,
          source: 'dom'
        });
      }
    }
  }

  return enqueueTabUpdate(tabId, async () => {
    const state = await readTabState(tabId);
    state.mseCount = totalMseCount;
    if (bestMseStats) {
      const prevBytes = (state.mseStats?.videoBytes || 0) + (state.mseStats?.audioBytes || 0);
      const nextBytes = (bestMseStats.videoBytes || 0) + (bestMseStats.audioBytes || 0);
      if (nextBytes >= prevBytes || bestMseStats.enabled !== state.mseStats?.enabled) {
        state.mseStats = bestMseStats;
        state.mseFrameId = bestMseFrameId;
      }
    }
    if (bestThumbnail) {
      state.pageThumbnail = bestThumbnail;
      for (const item of state.items) {
        if (!item.thumbnail) item.thumbnail = bestThumbnail;
      }
    }
    state.images = allImages;
    if (tab.title) state.pageTitle = tab.title;
    if (tab.url) state.tabUrl = tab.url;
    await writeTabState(tabId, state);
    return state;
  });
}

// ---------- Deep Background-Tab URL Scanner (with Player Awakener & Early Exit) ----------

function playerAwakenerFunc() {
  let actions = 0;

  // 1. Promote lazy-loaded iframes so background tabs actually load embedded video players
  for (const iframe of document.querySelectorAll('iframe')) {
    try {
      if (iframe.loading === 'lazy') {
        iframe.loading = 'eager';
        actions++;
      }
      const curSrc = iframe.getAttribute('src') || '';
      if (!curSrc || curSrc === 'about:blank') {
        for (const attr of ['data-src', 'data-lazy-src', 'data-litespeed-src', 'data-embed']) {
          const val = iframe.getAttribute(attr);
          if (val && /^https?:|^\/\//i.test(val.trim())) {
            iframe.setAttribute('src', val.trim());
            actions++;
            break;
          }
        }
      }
      iframe.scrollIntoView({ behavior: 'instant', block: 'center' });
    } catch {
      // ignore
    }
  }

  // 2. Wake <video> elements directly (muted so playback stays silent)
  for (const video of document.querySelectorAll('video')) {
    try {
      video.muted = true;
      video.preload = 'auto';
      if (video.readyState === 0) video.load();
      if (video.paused) {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
        actions++;
      }
    } catch {
      // ignore
    }
  }

  // 3. Click standard video player play-overlay buttons (never click external <a> ad links)
  const playSelectors = [
    '.vjs-big-play-button',
    '.jw-display-icon-container',
    '.jw-icon-display',
    '.plyr__control--overlaid',
    '.play-button',
    '.btn-play',
    '.player-play',
    '.ytp-large-play-button',
    '[class*="play-btn" i]',
    '[class*="play_btn" i]',
    'button[aria-label*="play" i]',
    'button[title*="play" i]'
  ];

  for (const sel of playSelectors) {
    const el = document.querySelector(sel);
    if (!el || el.tagName === 'A') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      try {
        el.click();
        actions++;
        break;
      } catch {
        // ignore
      }
    }
  }

  // 4. If neither <video> nor loaded <iframe> exists yet, click first safe anime/player server tab
  if (document.querySelectorAll('video').length === 0 && document.querySelectorAll('iframe[src^="http"]').length === 0) {
    const serverTabSelectors = [
      '.tab-video:not(.active)',
      '.player-option',
      '[data-player]:not(a)',
      '[data-video]:not(a)',
      '.options li'
    ];
    for (const sel of serverTabSelectors) {
      const el = document.querySelector(sel);
      if (!el || el.tagName === 'A') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        try {
          el.click();
          actions++;
          break;
        } catch {
          // ignore
        }
      }
    }
  }

  return actions;
}

async function wakePlayersInTab(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: playerAwakenerFunc
    });
  } catch {
    // Restricted or frame not ready yet
  }
}

function formatTabStateForBatch(state, fallbackUrl, sourceLabel) {
  const pageUrl = state.tabUrl || fallbackUrl;
  const pageTitle = state.pageTitle || getHostname(pageUrl);

  const imageItems = (state.images || []).map((img, idx) => {
    const extMatch = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(img.url || '');
    const ext = extMatch && /^(jpg|jpeg|png|webp|gif|avif|bmp)$/i.test(extMatch[1])
      ? extMatch[1].toLowerCase()
      : 'jpg';
    return {
      id: `bimg_${Date.now().toString(36)}_${idx}`,
      category: 'image',
      type: 'image',
      format: ext.toUpperCase(),
      ext,
      mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`,
      url: img.url,
      pageTitle,
      pageUrl,
      referer: pageUrl,
      hostname: getHostname(img.url),
      thumbnail: img.url,
      width: img.width,
      height: img.height,
      alt: img.alt || '',
      source: sourceLabel
    };
  });

  const mediaItems = (state.items || []).map((item) => ({
    ...item,
    pageTitle: item.pageTitle || pageTitle,
    pageUrl: item.pageUrl || pageUrl
  }));

  return {
    pageUrl,
    pageTitle,
    items: [...mediaItems, ...imageItems]
  };
}

async function scanUrlInBackgroundTab(url, maxWaitMs = 10_500) {
  let createdTab = null;
  try {
    createdTab = await chrome.tabs.create({ url, active: false });
    const tabId = createdTab.id;
    try {
      await chrome.tabs.update(tabId, { muted: true });
    } catch {
      // ignore
    }

    // Wait for initial document load (up to 14s max)
    await waitForTabLoad(tabId, 14_000);

    // Pass 1: promote lazy iframes & wake players
    await wakePlayersInTab(tabId);

    // Poll dynamically for real NETWORK-verified video/streams with early exit
    const waitBudget = Math.max(4000, Math.min(18_000, maxWaitMs));
    const startedWait = Date.now();
    const deadline = startedWait + waitBudget;
    let secondWakeDone = false;
    let thirdWakeDone = false;
    let firstNetworkVideoAt = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 550));

      const current = await readTabState(tabId);
      const hasNetworkVideoOrStream = (current.items || []).some(
        (i) => (i.source === 'network' || i.source === 'synthetic') && (i.category === 'stream' || i.category === 'video')
      );

      if (hasNetworkVideoOrStream) {
        if (!firstNetworkVideoAt) {
          firstNetworkVideoAt = Date.now();
        } else if (Date.now() - firstNetworkVideoAt >= 1300) {
          // Collected real network media + 1.3s grace period for variants/subtitles -> exit early!
          break;
        }
      } else {
        const elapsed = Date.now() - startedWait;
        if (!secondWakeDone && elapsed >= 1800) {
          secondWakeDone = true;
          await wakePlayersInTab(tabId);
        } else if (!thirdWakeDone && elapsed >= 4500) {
          thirdWakeDone = true;
          await wakePlayersInTab(tabId);
        }
      }
    }

    const state = await scanTabDeep(tabId);
    const formatted = formatTabStateForBatch(state, url, 'deep-tab');

    return {
      ok: true,
      ...formatted
    };
  } catch (err) {
    return { ok: false, pageUrl: url, error: err?.message || 'Erro ao escanear aba em segundo plano.' };
  } finally {
    if (createdTab?.id !== undefined) {
      try {
        await chrome.tabs.remove(createdTab.id);
      } catch {
        // ignore
      }
    }
  }
}

function isScannableHttpTab(tab) {
  if (!tab || !Number.isInteger(tab.id) || tab.id < 0) return false;
  const url = tab.url || '';
  if (!/^https?:\/\//i.test(url)) return false;
  if (/^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) return false;
  return true;
}

async function readAllOpenTabsSnapshot(currentWindowOnly = false) {
  const queryOpts = currentWindowOnly ? { currentWindow: true } : {};
  const tabs = await chrome.tabs.query(queryOpts);
  const httpTabs = tabs.filter(isScannableHttpTab);

  const keys = httpTabs.map((t) => tabStorageKey(t.id));
  const [storedMap, settings, bgDownloads] = await Promise.all([
    keys.length > 0 ? chrome.storage.session.get(keys) : Promise.resolve({}),
    getSettings(),
    readBgDownloads()
  ]);

  let totalItems = 0;
  let totalImages = 0;

  const tabGroups = httpTabs.map((tab) => {
    const state = storedMap[tabStorageKey(tab.id)] || {};
    const tabTitle = tab.title || state.pageTitle || getHostname(tab.url);
    const tabUrl = tab.url || state.tabUrl || '';
    const tabFavIconUrl = tab.favIconUrl || '';

    const items = (state.items || []).map((item) => ({
      ...item,
      tabId: tab.id,
      windowId: tab.windowId,
      tabTitle,
      tabUrl,
      tabFavIconUrl,
      pageTitle: item.pageTitle || tabTitle,
      pageUrl: item.pageUrl || tabUrl
    }));

    const images = (state.images || []).map((img) => ({
      ...img,
      tabId: tab.id,
      pageTitle: tabTitle,
      referer: img.referer || tabUrl,
      tabFavIconUrl
    }));

    const playableCount = items.filter((i) => i.category === 'stream' || i.category === 'video').length;
    totalItems += items.length;
    totalImages += images.length;

    return {
      tabId: tab.id,
      windowId: tab.windowId,
      active: Boolean(tab.active),
      discarded: Boolean(tab.discarded),
      title: tabTitle,
      url: tabUrl,
      favIconUrl: tabFavIconUrl,
      updatedAt: state.updatedAt || 0,
      playableCount,
      mediaCount: items.length,
      imageCount: images.length,
      items,
      images
    };
  });

  // Sort: active tab first -> tabs with playable videos/streams -> tabs with any items/images -> recent
  tabGroups.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if ((a.playableCount > 0) !== (b.playableCount > 0)) return a.playableCount > 0 ? -1 : 1;
    if ((a.mediaCount > 0) !== (b.mediaCount > 0)) return a.mediaCount > 0 ? -1 : 1;
    if ((a.imageCount > 0) !== (b.imageCount > 0)) return a.imageCount > 0 ? -1 : 1;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  return {
    ok: true,
    tabs: tabGroups,
    totalTabs: tabGroups.length,
    tabsWithMedia: tabGroups.filter((t) => t.mediaCount > 0 || t.imageCount > 0).length,
    totalItems,
    totalImages,
    settings,
    bgDownloads
  };
}

async function scanAllOpenTabs({ wakePlayers = false, currentWindowOnly = false } = {}) {
  const queryOpts = currentWindowOnly ? { currentWindow: true } : {};
  const tabs = await chrome.tabs.query(queryOpts);
  const eligible = tabs.filter((t) => isScannableHttpTab(t) && !t.discarded);

  if (wakePlayers && eligible.length > 0) {
    // Silently wake players across open tabs (mute non-active silent tabs so audio doesn't blast!)
    await Promise.all(
      eligible.map(async (tab) => {
        try {
          if (!tab.active && !tab.audible) {
            await chrome.tabs.update(tab.id, { muted: true });
          }
        } catch {
          // ignore
        }
        await wakePlayersInTab(tab.id);
      })
    );
    // Give newly woken players a moment to trigger network manifest/video requests
    await new Promise((r) => setTimeout(r, 2400));
  }

  // Deep-scan DOM/frames across all eligible open tabs with bounded concurrency (4)
  let cursor = 0;
  const worker = async () => {
    while (cursor < eligible.length) {
      const idx = cursor++;
      const tab = eligible[idx];
      try {
        await scanTabDeep(tab.id);
      } catch {
        // Skip restricted/closed tab cleanly
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, eligible.length) }, () => worker()));

  return readAllOpenTabsSnapshot(currentWindowOnly);
}

async function clearAllOpenTabsMedia(currentWindowOnly = false) {
  const queryOpts = currentWindowOnly ? { currentWindow: true } : {};
  const tabs = await chrome.tabs.query(queryOpts);
  const httpTabs = tabs.filter(isScannableHttpTab);
  await Promise.all(
    httpTabs.map((tab) =>
      enqueueTabUpdate(tab.id, async () => {
        const prev = await readTabState(tab.id);
        await removeSyntheticKeysFromItems(prev.items);
        await writeTabState(tab.id, {
          ...prev,
          items: [],
          images: []
        });
      })
    )
  );
  return { ok: true, clearedTabs: httpTabs.length };
}

function resolveDestination(explicitDest, settings) {
  const val = explicitDest || settings?.downloadDestination || 'local';
  return val === 'gdrive' || val === 'both' ? val : 'local';
}

async function resolveDriveUploadContext({ subfolder = '', forceRefresh = false } = {}) {
  const settings = await getSettings();
  const clientId = (settings.gdriveClientId || '').trim();
  const baseFolderName = (settings.gdriveFolderName || 'OpenVDH').trim() || 'OpenVDH';
  const baseFolderId = (settings.gdriveFolderId || '').trim();

  let auth = await getValidDriveToken({ clientId, interactive: false, forceRefresh });
  try {
    const folder = await ensureDriveFolderPath({
      accessToken: auth.accessToken,
      baseFolderId,
      baseFolderName,
      subfolderPath: subfolder
    });
    return {
      ok: true,
      accessToken: auth.accessToken,
      email: auth.email || '',
      folderId: folder.folderId,
      folderUrl: folder.folderUrl
    };
  } catch (err) {
    if (err?.status === 401 && !forceRefresh) {
      auth = await getValidDriveToken({ clientId, interactive: false, forceRefresh: true });
      const folder = await ensureDriveFolderPath({
        accessToken: auth.accessToken,
        baseFolderId,
        baseFolderName,
        subfolderPath: subfolder
      });
      return {
        ok: true,
        accessToken: auth.accessToken,
        email: auth.email || '',
        folderId: folder.folderId,
        folderUrl: folder.folderUrl
      };
    }
    throw err;
  }
}

async function collectAllOpenTabsMedia(currentWindowOnly = false) {
  const queryOpts = currentWindowOnly ? { currentWindow: true } : {};
  const tabs = await chrome.tabs.query(queryOpts);
  const httpTabs = tabs.filter((t) => t.id !== undefined && /^https?:\/\//i.test(t.url || ''));

  const pages = [];
  const allItems = [];

  for (const tab of httpTabs) {
    try {
      const state = await scanTabDeep(tab.id);
      const formatted = formatTabStateForBatch(state, tab.url, 'open-tab');
      pages.push({
        url: formatted.pageUrl,
        title: formatted.pageTitle,
        count: formatted.items.length,
        error: ''
      });
      allItems.push(...formatted.items);
    } catch (err) {
      pages.push({
        url: tab.url,
        title: tab.title || getHostname(tab.url),
        count: 0,
        error: err?.message || 'Falha ao ler aba.'
      });
    }
  }

  return { ok: true, pages, items: allItems };
}

// ---------- Message Router ----------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === 'offscreen') return false;

  handleMessage(message, sender)
    .then((res) => sendResponse(res))
    .catch((err) => {
      console.error('[OpenVDH] Erro no handler de mensagem:', err);
      sendResponse({ ok: false, error: err?.message || 'Erro interno' });
    });
  return true;
});

const CONTENT_SCRIPT_ALLOWED_ACTIONS = new Set([
  'RECORD_SYNTHETIC_MANIFEST',
  'UPDATE_MSE_STATS'
]);

async function handleMessage(message, sender) {
  if (!message || !message.action) {
    return { ok: false, error: 'Ação inválida' };
  }

  if (sender?.id && sender.id !== chrome.runtime.id) {
    return { ok: false, error: 'Origem não autorizada.' };
  }
  const extPrefix = chrome.runtime.getURL('');
  const isExtensionPage =
    (typeof sender?.url === 'string' && sender.url.startsWith(extPrefix)) ||
    (typeof sender?.origin === 'string' && sender.origin === extPrefix.slice(0, -1));
  if (!isExtensionPage && (!sender?.tab || !CONTENT_SCRIPT_ALLOWED_ACTIONS.has(message.action))) {
    return { ok: false, error: 'Ação não permitida a partir de páginas web.' };
  }

  switch (message.action) {
    case 'GET_ALL_TABS_MEDIA': {
      return readAllOpenTabsSnapshot(Boolean(message.currentWindowOnly));
    }

    case 'SCAN_ALL_OPEN_TABS': {
      return scanAllOpenTabs({
        wakePlayers: Boolean(message.wakePlayers),
        currentWindowOnly: Boolean(message.currentWindowOnly)
      });
    }

    case 'CLEAR_ALL_TABS_MEDIA': {
      return clearAllOpenTabsMedia(Boolean(message.currentWindowOnly));
    }

    case 'FOCUS_TAB': {
      if (!Number.isInteger(message.tabId) || message.tabId < 0) {
        return { ok: false, error: 'Aba inválida.' };
      }
      try {
        const tab = await chrome.tabs.update(message.tabId, { active: true });
        if (tab?.windowId !== undefined && chrome.windows?.update) {
          await chrome.windows.update(tab.windowId, { focused: true });
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err?.message || 'Aba já foi fechada.' };
      }
    }

    case 'GET_TAB_MEDIA': {
      const [state, settings, bgDownloads] = await Promise.all([
        readTabState(message.tabId),
        getSettings(),
        readBgDownloads()
      ]);
      return { ok: true, state, settings, bgDownloads };
    }

    case 'SCAN_TAB_DOM': {
      const [state, settings, bgDownloads] = await Promise.all([
        scanTabDeep(message.tabId),
        getSettings(),
        readBgDownloads()
      ]);
      return { ok: true, state, settings, bgDownloads };
    }

    case 'CLEAR_TAB_MEDIA': {
      await enqueueTabUpdate(message.tabId, async () => {
        const prev = await readTabState(message.tabId);
        await removeSyntheticKeysFromItems(prev.items);
        await writeTabState(message.tabId, {
          ...prev,
          items: [],
          images: []
        });
      });
      return { ok: true };
    }

    case 'RECORD_SYNTHETIC_MANIFEST': {
      const tabId = sender?.tab?.id;
      if (!Number.isInteger(tabId) || tabId < 0) return { ok: false };
      const text = typeof message.text === 'string' ? message.text : '';
      if (!text || text.length > 2 * 1024 * 1024) {
        return { ok: false, error: 'Manifesto sintético inválido ou grande demais.' };
      }
      const rawBase = typeof message.baseUrl === 'string' && /^https?:\/\//i.test(message.baseUrl)
        ? message.baseUrl
        : (sender.tab.url || '');
      const safeBlobUrl = typeof message.blobUrl === 'string' && /^blob:https?:\/\//i.test(message.blobUrl)
        ? message.blobUrl
        : '';
      const tabState = await readTabState(tabId);
      const existingSynCount = tabState.items.filter((i) => Boolean(i.syntheticKey)).length;
      if (existingSynCount >= 12) {
        return { ok: false, error: 'Limite de manifestos sintéticos por aba atingido.' };
      }
      const protocol = message.protocol === 'dash' ? 'dash' : 'hls';
      const syntheticKey = `syn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      try {
        await chrome.storage.session.set({
          [syntheticKey]: {
            text,
            baseUrl: rawBase
          }
        });
      } catch (err) {
        return { ok: false, error: err?.message || 'Falha ao salvar manifesto sintético.' };
      }
      await recordMediaItem(tabId, {
        category: 'stream',
        type: protocol,
        format: protocol === 'dash' ? 'DASH (Blob)' : 'HLS (Blob)',
        ext: protocol === 'dash' ? 'mpd' : 'm3u8',
        mime: protocol === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
        url: safeBlobUrl || `${rawBase}#${syntheticKey}`,
        referer: rawBase,
        documentUrl: rawBase,
        frameId: sender.frameId ?? 0,
        pageTitle: message.pageTitle || sender.tab.title || '',
        pageUrl: sender.tab.url || '',
        syntheticKey,
        size: text.length,
        source: 'synthetic'
      });
      return { ok: true };
    }

    case 'UPDATE_MSE_STATS': {
      const tabId = sender?.tab?.id;
      if (!Number.isInteger(tabId) || tabId < 0) return { ok: false };
      await enqueueTabUpdate(tabId, async () => {
        const state = await readTabState(tabId);
        const incoming = message.stats || {};
        const senderFrameId = sender.frameId ?? 0;
        const incomingBytes = (incoming.videoBytes || 0) + (incoming.audioBytes || 0);
        const prevBytes = (state.mseStats?.videoBytes || 0) + (state.mseStats?.audioBytes || 0);
        if (incomingBytes === 0 && prevBytes > 0 && state.mseFrameId !== undefined && senderFrameId !== state.mseFrameId) {
          if (Boolean(incoming.enabled) !== Boolean(state.mseStats?.enabled)) {
            state.mseStats = { ...state.mseStats, enabled: Boolean(incoming.enabled) };
            await writeTabState(tabId, state);
          }
          return;
        }
        if (incomingBytes > 0 || prevBytes === 0 || incoming.enabled !== state.mseStats?.enabled) {
          state.mseStats = incoming;
          if (incomingBytes > 0 || state.mseFrameId === undefined) {
            state.mseFrameId = senderFrameId;
          }
          await writeTabState(tabId, state);
        }
      });
      return { ok: true };
    }

    case 'MSE_CONTROL': {
      const { tabId, command, enabled } = message;
      if (!Number.isInteger(tabId) || tabId < 0) return { ok: false, error: 'Aba inválida.' };
      if (command === 'export') {
        const state = await readTabState(tabId);
        const targetFrame = state.mseFrameId ?? 0;
        const res = await sendToTabFrame(tabId, { action: 'MSE_EXPORT' }, targetFrame);
        return res || { ok: false, error: 'Não foi possível comunicar com o player da página.' };
      }
      try {
        await chrome.tabs.sendMessage(tabId, {
          action: command === 'clear' ? 'MSE_CLEAR' : 'MSE_SET_ENABLED',
          enabled: Boolean(enabled)
        });
      } catch {
        // ignore if content script unavailable
      }
      if (command === 'clear' || command === 'toggle') {
        await enqueueTabUpdate(tabId, async () => {
          const state = await readTabState(tabId);
          state.mseStats = state.mseStats || {};
          if (command === 'toggle') state.mseStats.enabled = Boolean(enabled);
          if (command === 'clear') {
            state.mseStats.videoBytes = 0;
            state.mseStats.audioBytes = 0;
            state.mseStats.videoChunks = 0;
            state.mseStats.audioChunks = 0;
          }
          await writeTabState(tabId, state);
        });
      }
      return { ok: true };
    }

    case 'FETCH_MANIFEST_TEXT': {
      if (message.syntheticKey) {
        const stored = await chrome.storage.session.get(message.syntheticKey);
        const entry = stored[message.syntheticKey];
        if (!entry) return { ok: false, error: 'Manifesto sintético expirou. Recarregue a página.' };
        return { ok: true, text: entry.text, finalUrl: entry.baseUrl };
      }
      return fetchManifestTextResilient({
        url: message.url,
        referer: message.referer || '',
        origin: message.origin || '',
        documentUrl: message.documentUrl || '',
        initiator: message.initiator || '',
        authorization: message.authorization || '',
        tabId: message.tabId ?? -1,
        frameId: message.frameId ?? 0
      });
    }

    case 'PING_SW': {
      return {
        ok: true,
        version: SW_VERSION,
        capabilities: [
          'SCAN_URL_DEEP_TAB',
          'COLLECT_ALL_OPEN_TABS_MEDIA',
          'GET_ALL_TABS_MEDIA',
          'SCAN_ALL_OPEN_TABS',
          'START_BACKGROUND_DOWNLOAD',
          'START_BATCH_ZIP_DOWNLOAD',
          'PROBE_DIRECT_MEDIA',
          'PAGE_STREAM_PROXY',
          'GOOGLE_DRIVE',
          'FETCH_PAGE_HTML',
          'COMPANION_V31'
        ]
      };
    }

    case 'PROBE_DIRECT_MEDIA': {
      if (!message.item?.url) return { ok: false, error: 'URL ausente.' };
      return probeDirectMediaResilient(message.item);
    }

    case 'START_PAGE_STREAM_TO_OFFSCREEN': {
      return startPageStreamToOffscreen({
        item: message.item,
        url: message.url,
        streamId: message.streamId
      });
    }

    case 'RELEASE_PAGE_PROXY_TABS': {
      await releasePooledOriginTabs();
      return { ok: true };
    }

    case 'FETCH_PAGE_HTML': {
      const url = message.url;
      if (!url || !/^https?:\/\//i.test(url)) {
        return { ok: false, error: 'URL inválida.' };
      }
      const ruleId = await applyBackgroundHeaderRule(url, { referer: message.referer || url, origin: '' });
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 14_000);
      try {
        let resp;
        try {
          resp = await fetch(url, { credentials: 'include', signal: ctrl.signal });
        } catch (e) {
          if (e?.name === 'AbortError') throw e;
          resp = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
        }
        if (!resp.ok) {
          return { ok: false, status: resp.status, error: `HTTP ${resp.status} ao carregar página.` };
        }
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        const finalUrl = resp.url || url;
        // If an iframe/link actually returns direct binary video/audio, DO NOT read 200MB into text!
        if (ct.startsWith('video/') || ct.startsWith('audio/')) {
          try { await resp.body?.cancel(); } catch { /* ignore */ }
          try { ctrl.abort(); } catch { /* ignore */ }
          return { ok: true, isBinaryMedia: true, contentType: ct, finalUrl, text: '' };
        }
        const text = await resp.text();
        return { ok: true, isBinaryMedia: false, contentType: ct, finalUrl, text };
      } catch (err) {
        return { ok: false, status: 0, error: err?.message || 'Erro ao carregar HTML.' };
      } finally {
        clearTimeout(timer);
        if (ruleId) await removeHeaderRule(ruleId);
      }
    }

    case 'SCAN_URL_DEEP_TAB': {
      return scanUrlInBackgroundTab(message.url, message.waitMs || 10_500);
    }

    case 'COLLECT_ALL_OPEN_TABS_MEDIA': {
      return collectAllOpenTabsMedia(Boolean(message.currentWindowOnly));
    }

    // ---------- Google Drive Integration (OAuth 2.0 + Resumable Upload API v3) ----------

    case 'GDRIVE_GET_STATUS': {
      const [settings, auth] = await Promise.all([getSettings(), readDriveAuthState()]);
      const connected = Boolean(auth?.accessToken && auth?.email);
      const tokenActive = Boolean(auth?.accessToken && (auth.expiresAt || 0) > Date.now() + 60_000);
      return {
        ok: true,
        connected,
        tokenActive,
        email: auth?.email || '',
        expiresAt: auth?.expiresAt || 0,
        redirectUri: getExtensionRedirectUri(),
        clientId: settings.gdriveClientId || '',
        folderName: settings.gdriveFolderName || 'OpenVDH',
        folderId: settings.gdriveFolderId || '',
        destination: resolveDestination('', settings)
      };
    }

    case 'GDRIVE_CONNECT': {
      const settings = await getSettings();
      const clientId = String(message.clientId ?? settings.gdriveClientId ?? '').trim();
      const folderInput = String(message.folderName ?? settings.gdriveFolderName ?? 'OpenVDH').trim() || 'OpenVDH';
      const extractedId = extractDriveFolderId(folderInput);

      if (!clientId) {
        return { ok: false, error: 'Informe seu Google OAuth Client ID antes de conectar.' };
      }

      await saveSettings({
        gdriveClientId: clientId,
        gdriveFolderName: extractedId ? (settings.gdriveFolderName || 'OpenVDH') : folderInput,
        gdriveFolderId: extractedId || (message.folderId ?? '')
      });

      const auth = await authenticateGoogleDrive({ clientId, interactive: true });
      let folder = { folderId: '', folderUrl: 'https://drive.google.com/drive/my-drive' };
      try {
        const updated = await getSettings();
        folder = await ensureDriveFolderPath({
          accessToken: auth.accessToken,
          baseFolderId: updated.gdriveFolderId || '',
          baseFolderName: updated.gdriveFolderName || 'OpenVDH'
        });
      } catch {
        // Non-fatal: folder will be resolved on first upload
      }

      return {
        ok: true,
        connected: true,
        email: auth.email || '',
        folderId: folder.folderId,
        folderUrl: folder.folderUrl
      };
    }

    case 'GDRIVE_TEST': {
      try {
        const ctx = await resolveDriveUploadContext({ forceRefresh: false });
        return {
          ok: true,
          email: ctx.email,
          folderId: ctx.folderId,
          folderUrl: ctx.folderUrl
        };
      } catch (err) {
        return { ok: false, error: err?.message || 'Falha ao validar conexão com o Google Drive.' };
      }
    }

    case 'GDRIVE_DISCONNECT': {
      await disconnectGoogleDrive();
      const settings = await getSettings();
      if (settings.downloadDestination !== 'local') {
        await saveSettings({ downloadDestination: 'local' });
      }
      return { ok: true };
    }

    case 'GDRIVE_GET_UPLOAD_CONTEXT': {
      try {
        return await resolveDriveUploadContext({
          subfolder: message.subfolder || '',
          forceRefresh: Boolean(message.forceRefresh)
        });
      } catch (err) {
        return { ok: false, error: err?.message || 'Google Drive desconectado ou sessão expirada.' };
      }
    }

    // ---------- Background Offscreen Stream Downloads (Direct from Popup / Batch!) ----------

    case 'START_BACKGROUND_DOWNLOAD': {
      const {
        item,
        preselectedVariantUrl = '',
        preselectedTrackId = '',
        preferredQuality = 'best',
        subfolder = '',
        destination: msgDest = ''
      } = message;

      if (!item?.url && !item?.syntheticKey) {
        return { ok: false, error: 'URL do stream ausente.' };
      }

      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const jobId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

      const initialJob = {
        jobId,
        title: item.pageTitle || getHostname(item.url) || 'Stream',
        format: item.format || (item.type === 'dash' ? 'DASH' : 'HLS'),
        destination,
        url: item.url || '',
        status: 'analyzing',
        phase: 'analyzing',
        percent: 0,
        completed: 0,
        failed: 0,
        total: 0,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        filename: '',
        driveFileId: '',
        driveWebViewLink: '',
        error: '',
        warning: '',
        startedAt: Date.now()
      };

      await enqueueBgDownloadsUpdate(async () => {
        const list = await readBgDownloads();
        list.unshift(initialJob);
        await writeBgDownloads(list);
      });

      await ensureOffscreenDocument();
      const offRes = await sendToOffscreen({
        action: 'OFFSCREEN_START_STREAM',
        jobId,
        item,
        settings,
        preselectedVariantUrl,
        preselectedTrackId,
        preferredQuality,
        subfolder,
        destination
      });

      if (!offRes.ok) {
        await markBgJobError(jobId, offRes.error || 'Falha ao iniciar motor de download em segundo plano.');
        return { ok: false, error: offRes.error || 'Falha ao iniciar download.' };
      }

      return { ok: true, jobId };
    }

    case 'OFFSCREEN_SET_DNR': {
      const ruleId = await applyBackgroundHeaderRule(message.urls || [], {
        referer: message.referer || '',
        origin: message.origin || '',
        authorization: message.authorization || '',
        mediaAccept: Boolean(message.mediaAccept)
      });
      return { ok: true, ruleId };
    }

    case 'OFFSCREEN_REMOVE_DNR': {
      if (message.ruleId) await removeHeaderRule(message.ruleId);
      return { ok: true };
    }

    case 'OFFSCREEN_JOB_PROGRESS': {
      await enqueueBgDownloadsUpdate(async () => {
        const list = await readBgDownloads();
        const idx = list.findIndex((j) => j.jobId === message.jobId);
        if (idx >= 0) {
          const patch = { ...(message.patch || {}) };
          if (patch.itemStatePatch && typeof patch.itemStatePatch === 'object') {
            patch.itemStates = { ...(list[idx].itemStates || {}), ...patch.itemStatePatch };
            delete patch.itemStatePatch;
          }
          list[idx] = { ...list[idx], ...patch };
          await writeBgDownloads(list);
        }
      });
      return { ok: true };
    }

    case 'OFFSCREEN_SAVE_BLOB': {
      try {
        pendingFilenameByUrl.set(message.blobUrl, message.filename);
        setTimeout(() => pendingFilenameByUrl.delete(message.blobUrl), 30_000);
        const downloadId = await chrome.downloads.download({
          url: message.blobUrl,
          filename: message.filename,
          saveAs: false,
          conflictAction: 'uniquify'
        });
        downloadBlobUrlMap.set(downloadId, message.blobUrl);
        return { ok: true, downloadId };
      } catch (err) {
        pendingFilenameByUrl.delete(message.blobUrl);
        return { ok: false, error: err?.message || 'Erro ao salvar blob.' };
      }
    }

    case 'START_BATCH_ZIP_DOWNLOAD': {
      const {
        items = [],
        preferredQuality = 'best',
        zipFilename = 'OpenVDH_Lote.zip',
        subfolder = '',
        destination: msgDest = ''
      } = message;
      if (!Array.isArray(items) || items.length === 0) {
        return { ok: false, error: 'Nenhum item selecionado para o ZIP.' };
      }

      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const jobId = `zip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const cleanName = sanitizeFilename(zipFilename.replace(/\.zip$/i, ''), 'zip');

      const initialJob = {
        jobId,
        title: `${cleanName} (${items.length} itens)`,
        format: 'ZIP',
        destination,
        url: '',
        status: 'downloading',
        phase: 'batch',
        percent: 0,
        completed: 0,
        okCount: 0,
        failed: 0,
        total: items.length,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        filename: cleanName,
        driveFileId: '',
        driveWebViewLink: '',
        itemStates: {},
        error: '',
        warning: '',
        startedAt: Date.now()
      };

      await enqueueBgDownloadsUpdate(async () => {
        const list = await readBgDownloads();
        list.unshift(initialJob);
        await writeBgDownloads(list);
      });

      await ensureOffscreenDocument();
      const offRes = await sendToOffscreen({
        action: 'OFFSCREEN_START_BATCH_ZIP',
        jobId,
        items,
        settings,
        preferredQuality,
        zipFilename: cleanName,
        subfolder,
        destination
      });

      if (!offRes.ok) {
        await markBgJobError(jobId, offRes.error || 'Falha ao iniciar empacotamento ZIP.');
        return { ok: false, error: offRes.error || 'Falha ao iniciar empacotamento ZIP.' };
      }
      return { ok: true, jobId, filename: cleanName, destination };
    }

    case 'CONTROL_BG_DOWNLOAD': {
      const { jobId, command } = message;
      if (command === 'pause' || command === 'resume' || command === 'cancel') {
        const list = await readBgDownloads();
        const target = list.find((j) => j.jobId === jobId);
        if (target?.source === 'companion') {
          if (command === 'pause' || command === 'resume') {
            return { ok: false, error: 'Pausa não suportada no Companion.' };
          }
          if (!companionClient.cancelJob(jobId)) {
            if (companionPendingAckIds.has(jobId)) {
              companionCancelledBeforeAck.add(jobId);
            }
            const pending = clearPendingCompanionPatch(jobId);
            await enqueueBgDownloadsUpdate(async () => {
              const latest = await readBgDownloads();
              const idx = latest.findIndex((j) => j.jobId === jobId);
              if (idx < 0 || !COMPANION_ACTIVE_STATUSES.has(latest[idx].status)) return;
              companionJobMeta.delete(jobId);
              latest[idx] = mergeCompanionJobPatch(latest[idx], { ...(pending || {}), status: 'cancelled' });
              await writeBgDownloads(latest);
            });
          }
          return { ok: true };
        }
      }
      if (command === 'pause') {
        await sendToOffscreen({ action: 'OFFSCREEN_PAUSE', jobId });
      } else if (command === 'resume') {
        await sendToOffscreen({ action: 'OFFSCREEN_RESUME', jobId });
      } else if (command === 'cancel') {
        await sendToOffscreen({ action: 'OFFSCREEN_CANCEL', jobId });
      } else if (command === 'remove') {
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          await writeBgDownloads(list.filter((j) => j.jobId !== jobId));
        });
      } else if (command === 'clear_done') {
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          await writeBgDownloads(
            list.filter(
              (j) =>
                j.status === 'downloading' ||
                j.status === 'uploading' ||
                j.status === 'analyzing' ||
                j.status === 'muxing' ||
                j.status === 'paused'
            )
          );
        });
      }
      return { ok: true };
    }

    case 'GET_BG_DOWNLOADS': {
      return { ok: true, bgDownloads: await readBgDownloads() };
    }

    // ---------- Direct Downloads, Subtitles & Gallery ----------

    case 'DOWNLOAD_DIRECT': {
      const { item, saveAs = false, subfolder = '', destination: msgDest = '' } = message;
      if (!item?.url) return { ok: false, error: 'URL de mídia ausente.' };

      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const useDrive = destination === 'gdrive' || destination === 'both';

      // For videos & audio: pre-flight verify binary magic bytes to NEVER save a fake .htm page as .mp4!
      if (item.category === 'video' || item.category === 'audio') {
        const probe = await probeDirectMediaResilient(item);

        // Disguised HLS/DASH playlist behind a non-.m3u8 URL -> automatically route to stream engine!
        if (probe.ok && (probe.sig?.isHls || probe.sig?.isDash)) {
          return handleMessage({
            action: 'START_BACKGROUND_DOWNLOAD',
            item: {
              ...item,
              url: probe.finalUrl || item.url,
              type: probe.sig.isDash ? 'dash' : 'hls',
              format: probe.sig.isDash ? 'DASH' : 'HLS',
              ext: probe.sig.ext,
              referer: probe.winningHeaders?.referer || item.referer || '',
              origin: probe.winningHeaders?.origin || ''
            },
            subfolder,
            destination
          }, sender);
        }

        // If server returned HTML or failed completely -> try same-origin fallback (local only) or abort cleanly!
        if (!probe.ok || probe.sig?.isHtml) {
          const verifiedExt = probe.sig?.ext || item.ext || 'mp4';
          const verifiedUrl = probe.finalUrl || item.url;
          const fallbackName = buildSuggestedFilename({
            pageTitle: item.pageTitle,
            url: verifiedUrl,
            dispositionFilename: item.dispositionFilename,
            ext: verifiedExt,
            template: settings.filenameTemplate
          });
          if (!probe.ok && !useDrive) {
            const inPage = await tryInPageVerifiedMediaDownload(
              { ...item, url: verifiedUrl },
              fallbackName
            );
            if (inPage.ok) {
              return { ok: true, filename: inPage.filename, via: 'in-page' };
            }
          }
          return {
            ok: false,
            error: probe.sig?.isHtml
              ? 'O servidor retornou uma página HTML em vez do vídeo MP4 (proteção anti-hotlink/Cloudflare ou URL de player em vez do arquivo real).'
              : (probe.error || 'Servidor bloqueou o acesso ao arquivo de mídia.')
          };
        }

        // Same-origin protected video going to LOCAL only -> fast direct in-page download
        if (probe.requiresPageContext && !useDrive) {
          const verifiedExt = probe.sig?.ext || item.ext || 'mp4';
          const verifiedUrl = probe.finalUrl || item.url;
          const fallbackName = buildSuggestedFilename({
            pageTitle: item.pageTitle,
            url: verifiedUrl,
            dispositionFilename: item.dispositionFilename,
            ext: verifiedExt,
            template: settings.filenameTemplate
          });
          const inPage = await tryInPageVerifiedMediaDownload(
            { ...item, url: verifiedUrl },
            fallbackName
          );
          if (inPage.ok) {
            return { ok: true, filename: inPage.filename, via: 'in-page' };
          }
          return { ok: false, error: inPage.error || 'Falha no download pela aba de origem.' };
        }

        // Confirmed genuine binary media!
        const verifiedExt = probe.sig?.ext || item.ext || 'mp4';
        const verifiedUrl = probe.finalUrl || item.url;
        const winHeaders = probe.winningHeaders || {
          referer: item.referer || item.documentUrl || '',
          origin: item.origin || '',
          authorization: item.authorization || ''
        };

        // Route via Offscreen verified Blob downloader when:
        // - Uploading to Google Drive (works even with requiresPageContext via same-origin Port!), OR
        // - Local file <= 450 MB (or unknown size)
        if (useDrive || (!saveAs && (!probe.totalSize || probe.totalSize <= DIRECT_OFFSCREEN_MAX_BYTES))) {
          const jobId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
          const initialJob = {
            jobId,
            title: item.pageTitle || getHostname(verifiedUrl) || 'Vídeo',
            format: verifiedExt.toUpperCase(),
            destination,
            url: verifiedUrl,
            status: 'downloading',
            phase: 'direct',
            percent: 0,
            completed: 0,
            failed: 0,
            total: 1,
            downloadedBytes: 0,
            speedBps: 0,
            etaSeconds: null,
            filename: '',
            driveFileId: '',
            driveWebViewLink: '',
            error: '',
            warning: '',
            startedAt: Date.now()
          };

          await enqueueBgDownloadsUpdate(async () => {
            const list = await readBgDownloads();
            list.unshift(initialJob);
            await writeBgDownloads(list);
          });

          await ensureOffscreenDocument();
          const offRes = await sendToOffscreen({
            action: 'OFFSCREEN_START_DIRECT',
            jobId,
            item: { ...item, ext: verifiedExt, size: probe.totalSize || item.size || 0 },
            finalUrl: verifiedUrl,
            winningHeaders: winHeaders,
            requiresPageContext: Boolean(probe.requiresPageContext),
            expectImage: false,
            settings,
            subfolder,
            destination
          });

          if (!offRes.ok) {
            await markBgJobError(jobId, offRes.error || 'Falha ao iniciar download direto verificado.');
            return { ok: false, error: offRes.error || 'Falha ao iniciar download direto verificado.' };
          }
          return {
            ok: true,
            jobId,
            via: useDrive ? 'gdrive' : 'offscreen',
            destination,
            filename: buildSuggestedFilename({ pageTitle: item.pageTitle, url: verifiedUrl, ext: verifiedExt, template: settings.filenameTemplate })
          };
        }

        // Large files (> 450 MB) or saveAs=true: direct browser download to disk with enhanced mediaAccept DNR rule
        const baseName = buildSuggestedFilename({
          pageTitle: item.pageTitle,
          url: verifiedUrl,
          dispositionFilename: item.dispositionFilename,
          ext: verifiedExt,
          template: settings.filenameTemplate
        });
        const filename = subfolder ? `${subfolder}/${baseName}` : baseName;
        const ruleId = await applyBackgroundHeaderRule([item.url, verifiedUrl], {
          ...winHeaders,
          mediaAccept: true
        });
        try {
          const downloadId = await chrome.downloads.download({
            url: verifiedUrl,
            filename,
            saveAs,
            conflictAction: 'uniquify'
          });
          if (ruleId) {
            downloadRuleMap.set(downloadId, ruleId);
            setTimeout(() => {
              if (downloadRuleMap.get(downloadId) === ruleId) {
                downloadRuleMap.delete(downloadId);
                removeHeaderRule(ruleId);
              }
            }, 30_000);
          }
          return { ok: true, downloadId, filename };
        } catch (err) {
          if (ruleId) await removeHeaderRule(ruleId);
          return { ok: false, error: err?.message || 'Falha ao iniciar download.' };
        }
      }

      // Images / Subtitles: if sending to Google Drive, route through Offscreen verified upload!
      if (useDrive && item.category === 'image') {
        const jobId = `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const initialJob = {
          jobId,
          title: item.alt || item.pageTitle || getHostname(item.url) || 'Imagem',
          format: (item.ext || 'JPG').toUpperCase(),
          destination,
          url: item.url,
          status: 'downloading',
          phase: 'direct',
          percent: 0,
          completed: 0,
          failed: 0,
          total: 1,
          downloadedBytes: 0,
          speedBps: 0,
          etaSeconds: null,
          filename: '',
          driveFileId: '',
          driveWebViewLink: '',
          error: '',
          warning: '',
          startedAt: Date.now()
        };
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          list.unshift(initialJob);
          await writeBgDownloads(list);
        });
        await ensureOffscreenDocument();
        const offRes = await sendToOffscreen({
          action: 'OFFSCREEN_START_DIRECT',
          jobId,
          item,
          finalUrl: item.url,
          winningHeaders: { referer: item.referer || item.documentUrl || '', origin: item.origin || '' },
          expectImage: true,
          settings,
          subfolder,
          destination
        });
        if (!offRes.ok) {
          await markBgJobError(jobId, offRes.error || 'Falha ao enviar imagem ao Drive.');
          return { ok: false, error: offRes.error || 'Falha ao enviar imagem ao Drive.' };
        }
        return { ok: true, jobId, via: 'gdrive', destination, filename: buildSuggestedFilename({ pageTitle: item.alt || item.pageTitle, url: item.url, ext: item.ext || 'jpg' }) };
      }

      // Local images / raw subtitles: lightweight direct download with DNR Referer rule
      const baseName = buildSuggestedFilename({
        pageTitle: item.pageTitle,
        url: item.url,
        dispositionFilename: item.dispositionFilename,
        ext: item.ext || 'jpg',
        variantLabel: item.subtitleLabel || ''
      });
      const filename = subfolder ? `${subfolder}/${baseName}` : baseName;

      const ruleId = await applyBackgroundHeaderRule(item.url, {
        referer: item.referer || item.documentUrl || '',
        origin: item.origin || '',
        authorization: item.authorization || ''
      });

      try {
        const downloadId = await chrome.downloads.download({
          url: item.url,
          filename,
          saveAs,
          conflictAction: 'uniquify'
        });

        if (ruleId) {
          downloadRuleMap.set(downloadId, ruleId);
          setTimeout(() => {
            if (downloadRuleMap.get(downloadId) === ruleId) {
              downloadRuleMap.delete(downloadId);
              removeHeaderRule(ruleId);
            }
          }, 25_000);
        }

        return { ok: true, downloadId, filename };
      } catch (err) {
        if (ruleId) await removeHeaderRule(ruleId);
        return { ok: false, error: err?.message || 'Falha ao iniciar download.' };
      }
    }

    case 'DOWNLOAD_SUBTITLE_SRT': {
      const { item, subfolder = '', destination: msgDest = '' } = message;
      if (!item?.url) return { ok: false, error: 'URL de legenda ausente.' };
      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const fetched = await fetchManifestTextResilient({
        url: item.url,
        referer: item.referer || '',
        origin: item.origin || '',
        documentUrl: item.documentUrl || '',
        initiator: item.initiator || '',
        authorization: item.authorization || '',
        tabId: item.tabId ?? -1,
        frameId: item.frameId ?? 0
      });
      if (!fetched.ok) return { ok: false, error: fetched.error || 'Erro ao baixar legenda.' };

      const srtText = item.ext === 'srt' ? fetched.text : vttToSrt(fetched.text);
      const baseName = buildSuggestedFilename({
        pageTitle: item.pageTitle,
        url: item.url,
        ext: 'srt',
        variantLabel: item.subtitleLabel || 'legenda'
      });
      const filename = subfolder ? `${subfolder}/${baseName}` : baseName;

      let downloadId = null;
      let driveFile = null;

      if (destination === 'local' || destination === 'both') {
        const dataUrl = `data:text/plain;charset=utf-8,${encodeURIComponent(srtText)}`;
        downloadId = await chrome.downloads.download({
          url: dataUrl,
          filename,
          saveAs: false,
          conflictAction: 'uniquify'
        });
      }

      if (destination === 'gdrive' || destination === 'both') {
        const ctx = await resolveDriveUploadContext({ subfolder });
        const srtBlob = new Blob([srtText], { type: 'application/x-subrip; charset=utf-8' });
        driveFile = await uploadBlobToGoogleDrive({
          blob: srtBlob,
          filename: baseName,
          mimeType: 'application/x-subrip',
          accessToken: ctx.accessToken,
          folderId: ctx.folderId
        });
      }

      return {
        ok: true,
        downloadId,
        filename,
        destination,
        driveFileId: driveFile?.id || '',
        driveWebViewLink: driveFile?.webViewLink || ''
      };
    }

    case 'DOWNLOAD_GALLERY_BATCH': {
      const { images = [], pageTitle = 'galeria', referer = '', zipFilename = '', destination = '' } = message;
      if (!Array.isArray(images) || images.length === 0) {
        return { ok: false, error: 'Nenhuma imagem selecionada.' };
      }
      // Pack gallery into 1 single verified .zip (no spam of 40 downloads, no broken HTML files!)
      const zipItems = images.map((img, idx) => ({
        id: `gal_${idx}`,
        category: 'image',
        type: 'image',
        format: 'JPG',
        ext: 'jpg',
        url: img.url,
        alt: img.alt || `imagem_${String(idx + 1).padStart(3, '0')}`,
        pageTitle: img.pageTitle || pageTitle,
        pageUrl: img.referer || referer,
        referer: img.referer || referer,
        tabId: img.tabId ?? -1
      }));
      const zipName = zipFilename
        ? sanitizeFilename(zipFilename.replace(/\.zip$/i, ''), 'zip')
        : sanitizeFilename(`OpenVDH_Galeria_${pageTitle || 'imagens'}`, 'zip');
      return handleMessage({
        action: 'START_BATCH_ZIP_DOWNLOAD',
        items: zipItems,
        zipFilename: zipName,
        destination
      }, sender);
    }

    case 'OPEN_STREAM_DOWNLOADER':
    case 'OPEN_HLS_DOWNLOADER': {
      const { item, autoStart = false, preselectedVariantUrl = '', preselectedTrackId = '' } = message;
      if (!item?.url && !item?.syntheticKey) {
        return { ok: false, error: 'URL do stream ausente.' };
      }

      const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      await chrome.storage.session.set({
        [`stream_${jobId}`]: {
          url: item.url || '',
          protocol: item.type === 'dash' ? 'dash' : 'hls',
          referer: item.referer || '',
          origin: item.origin || '',
          documentUrl: item.documentUrl || '',
          initiator: item.initiator || '',
          authorization: item.authorization || '',
          tabId: item.tabId ?? -1,
          frameId: item.frameId ?? 0,
          pageTitle: item.pageTitle || '',
          pageUrl: item.pageUrl || '',
          syntheticKey: item.syntheticKey || '',
          autoStart: Boolean(autoStart),
          preselectedVariantUrl,
          preselectedTrackId,
          createdAt: Date.now()
        }
      });

      const downloaderUrl = chrome.runtime.getURL(`downloader/downloader.html?job=${encodeURIComponent(jobId)}`);
      const createdTab = await chrome.tabs.create({ url: downloaderUrl });
      return { ok: true, tabId: createdTab.id, jobId };
    }

    case 'GET_SETTINGS':
      return { ok: true, settings: await getSettings() };

    case 'SAVE_SETTINGS':
      return { ok: true, settings: await saveSettings(message.settings || {}) };

    case 'COMPANION_PING': {
      const res = await companionClient.ping();
      const nextFfmpeg = Boolean(res?.ffmpeg?.installed);
      if (lastCompanionFfmpegInstalled !== null && lastCompanionFfmpegInstalled !== nextFfmpeg) {
        companionProbeCache.clear();
      }
      lastCompanionFfmpegInstalled = nextFfmpeg;
      return res;
    }

    case 'COMPANION_PROBE': {
      const url = String(message.url || '').trim();
      if (!url) return { ok: false, error: 'URL ausente.' };
      const key = buildProbeCacheKey('probe', url);
      if (!message.forceRefresh) {
        const cached = getCachedProbe(key);
        if (cached) return { ok: true, data: cached, cached: true };
      }
      const res = await companionClient.probe(url);
      if (res?.ok && res.data) {
        setCachedProbe(key, res.data);
        return { ok: true, data: res.data, cached: false };
      }
      return { ok: false, error: res?.error || 'Falha ao analisar URL no Companion.' };
    }

    case 'COMPANION_PROBE_PLAYLIST': {
      const url = String(message.url || '').trim();
      if (!url) return { ok: false, error: 'URL da playlist ausente.' };
      const maxItems = message.maxItems ?? 250;
      const key = buildProbeCacheKey('playlist', url, maxItems);
      if (!message.forceRefresh) {
        const cached = getCachedProbe(key);
        if (cached) return { ok: true, data: cached, cached: true };
      }
      const res = await companionClient.probePlaylist(url, maxItems);
      if (res?.ok && res.data) {
        setCachedProbe(key, res.data);
        return { ok: true, data: res.data, cached: false };
      }
      return { ok: false, error: res?.error || 'Falha ao analisar playlist no Companion.' };
    }

    case 'COMPANION_DOWNLOAD': {
      const {
        url = '',
        preset = 'best',
        formatId = '',
        subtitleLang = '',
        subtitleAuto = false,
        filename = '',
        subfolder = '',
        destination: msgDest = '',
        title = ''
      } = message;
      if (!url) return { ok: false, error: 'URL ausente.' };

      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const useDrive = destination === 'gdrive' || destination === 'both';
      let drive = null;
      if (useDrive) {
        try {
          const ctx = await resolveDriveUploadContext({ subfolder });
          drive = { accessToken: ctx.accessToken, folderId: ctx.folderId };
        } catch (err) {
          return { ok: false, error: err?.message || 'Google Drive desconectado ou sessão expirada.' };
        }
      }

      const jobId = `cmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const initialJob = {
        jobId,
        source: 'companion',
        title: title || filename || getHostname(url) || 'Download Companion',
        format: preset === 'subtitle' ? 'SRT' : preset === 'audio_mp3' ? 'MP3' : preset === 'audio_m4a' ? 'M4A' : 'MP4',
        destination,
        url,
        status: 'analyzing',
        phase: 'analyzing',
        percent: 0,
        completed: 0,
        failed: 0,
        total: 1,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        filename: filename || '',
        driveFileId: '',
        driveWebViewLink: '',
        error: '',
        warning: '',
        startedAt: Date.now()
      };

      companionPendingAckIds.add(jobId);
      let ack;
      try {
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          list.unshift(initialJob);
          await writeBgDownloads(list);
        });
        companionJobMeta.set(jobId, { status: 'analyzing', phase: 'analyzing' });

        ack = await companionClient.startDownload({
          jobId,
          url,
          preset,
          ...(formatId ? { formatId } : {}),
          ...(subtitleLang ? { subtitleLang } : {}),
          ...(subtitleAuto ? { subtitleAuto: true } : {}),
          filename: filename || title || 'video',
          subfolder,
          destination,
          ...(drive ? { drive } : {})
        });
      } finally {
        companionPendingAckIds.delete(jobId);
        if (companionCancelledBeforeAck.delete(jobId) && ack?.ok) {
          companionClient.cancelJob(jobId);
        }
      }

      if (!ack?.ok) {
        clearPendingCompanionPatch(jobId);
        companionJobMeta.delete(jobId);
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          await writeBgDownloads(list.filter((j) => j.jobId !== jobId));
        });
        return { ok: false, jobId, error: ack?.error || 'Falha ao iniciar download no Companion.' };
      }
      return { ok: true, jobId };
    }

    case 'COMPANION_BATCH_DOWNLOAD': {
      const {
        items = [],
        preset = 'best',
        subfolder = '',
        destination: msgDest = '',
        title = ''
      } = message;
      if (!Array.isArray(items) || items.length === 0) {
        return { ok: false, error: 'Nenhum item selecionado para o lote.' };
      }

      const settings = await getSettings();
      const destination = resolveDestination(msgDest, settings);
      const useDrive = destination === 'gdrive' || destination === 'both';
      let drive = null;
      if (useDrive) {
        try {
          const ctx = await resolveDriveUploadContext({ subfolder });
          drive = { accessToken: ctx.accessToken, folderId: ctx.folderId };
        } catch (err) {
          return { ok: false, error: err?.message || 'Google Drive desconectado ou sessão expirada.' };
        }
      }

      const jobId = `cmpb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const initialJob = {
        jobId,
        source: 'companion',
        title: title || `Playlist Companion (${items.length} itens)`,
        format: preset === 'audio_mp3' ? 'MP3' : preset === 'audio_m4a' ? 'M4A' : 'MP4',
        destination,
        url: '',
        status: 'analyzing',
        phase: 'batch_individual',
        percent: 0,
        completed: 0,
        okCount: 0,
        failed: 0,
        total: items.length,
        downloadedBytes: 0,
        speedBps: 0,
        etaSeconds: null,
        filename: subfolder || '',
        driveFileId: '',
        driveWebViewLink: '',
        itemStates: {},
        error: '',
        warning: '',
        startedAt: Date.now()
      };

      companionPendingAckIds.add(jobId);
      let ack;
      try {
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          list.unshift(initialJob);
          await writeBgDownloads(list);
        });
        companionJobMeta.set(jobId, { status: 'analyzing', phase: 'batch_individual' });

        ack = await companionClient.startBatchDownload({
          jobId,
          items,
          preset,
          subfolder,
          destination,
          ...(drive ? { drive } : {})
        });
      } finally {
        companionPendingAckIds.delete(jobId);
        if (companionCancelledBeforeAck.delete(jobId) && ack?.ok) {
          companionClient.cancelJob(jobId);
        }
      }

      if (!ack?.ok) {
        clearPendingCompanionPatch(jobId);
        companionJobMeta.delete(jobId);
        await enqueueBgDownloadsUpdate(async () => {
          const list = await readBgDownloads();
          await writeBgDownloads(list.filter((j) => j.jobId !== jobId));
        });
        return { ok: false, jobId, error: ack?.error || 'Falha ao iniciar lote no Companion.' };
      }
      return { ok: true, jobId };
    }

    default:
      return { ok: false, error: `Ação desconhecida: ${message.action}` };
  }
}
