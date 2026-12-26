// popup/popup.js
import {
  buildSuggestedFilename,
  sanitizeFilename,
  formatBytes,
  formatDuration,
  buildCliCommands,
  quoteArg,
  getHostname
} from '../shared/media-utils.js';
import { parseYouTubeUrl, isYouTubeUrl } from '../shared/youtube-utils.js';
import { parseM3U8 } from '../shared/hls-parser.js';
import { parseMPD } from '../shared/dash-parser.js';
import { DEFAULT_SETTINGS } from '../shared/settings.js';
import {
  collectFormatCounts,
  collectHostCounts,
  filterAndSortMedia,
  buildFilteredZipFilename
} from '../shared/popup-filters.js';
import { extractDriveFolderId } from '../shared/gdrive-client.js';
import { initTheme } from '../shared/theme.js';

const ICON_PC = '<svg class="ui-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
const ICON_CLOUD = '<svg class="ui-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>';
const ICON_DL = '<svg class="ui-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
const ICON_WAKE = '<svg class="ui-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>';

const mediaListEl = document.getElementById('media-list');
const companionPanelEl = document.getElementById('companion-panel');
const galleryPanelEl = document.getElementById('gallery-panel');
const galleryGridEl = document.getElementById('gallery-grid');
const chkGalleryAll = document.getElementById('chk-gallery-all');
const gallerySelectedLabel = document.getElementById('gallery-selected-label');
const btnGalleryDownload = document.getElementById('btn-gallery-download');

const bgTrayEl = document.getElementById('bg-downloads-tray');
const bgTrayTitleEl = document.getElementById('bg-tray-title');
const bgListEl = document.getElementById('bg-downloads-list');
const btnClearDoneBg = document.getElementById('btn-clear-done-bg');

const emptyStateEl = document.getElementById('empty-state');
const emptyTitleEl = document.getElementById('empty-title');
const emptyDescEl = document.getElementById('empty-desc');
const btnEmptySwitchAll = document.getElementById('btn-empty-switch-all');
const btnEmptyCompanion = document.getElementById('btn-empty-companion');
const footerCompanionSep = document.getElementById('footer-companion-sep');
const btnCompanionProbe = document.getElementById('btn-companion-probe');
const contextBannerEl = document.getElementById('context-banner');
const swStaleBanner = document.getElementById('sw-stale-banner');
const btnReloadExt = document.getElementById('btn-reload-ext');

// Scope switcher & Unified Filter / Batch Controls
const scopeBarEl = document.getElementById('scope-bar');
const scopeCurrentCountEl = document.getElementById('scope-current-count');
const scopeAllCountEl = document.getElementById('scope-all-count');
const scopeMetaEl = document.getElementById('scope-meta');
const btnWakeAllTabs = document.getElementById('btn-wake-all-tabs');

const filterToolbarEl = document.getElementById('filter-toolbar');
const popupSearchEl = document.getElementById('popup-search');
const popupFormatSelectEl = document.getElementById('popup-format-select');
const btnToggleAdvFilters = document.getElementById('btn-toggle-adv-filters');
const advFiltersDrawerEl = document.getElementById('adv-filters-drawer');
const popupTabSelectEl = document.getElementById('popup-tab-select');
const popupHostSelectEl = document.getElementById('popup-host-select');
const popupMinSizeEl = document.getElementById('popup-min-size');
const popupSortEl = document.getElementById('popup-sort');
const popupQualityEl = document.getElementById('popup-quality');
const btnResetFilters = document.getElementById('btn-reset-filters');
const popupFormatChipsEl = document.getElementById('popup-format-chips');

const popupBatchBarEl = document.getElementById('popup-batch-bar');
const chkBatchSelectAll = document.getElementById('chk-batch-select-all');
const batchSelectedLabelEl = document.getElementById('batch-selected-label');
const chkPopupZip = document.getElementById('chk-popup-zip');
const btnClearActiveFilters = document.getElementById('btn-clear-active-filters');
const btnPopupBatchDownload = document.getElementById('btn-popup-batch-download');

const filtersEl = document.getElementById('filters');
const btnGdrive = document.getElementById('btn-gdrive');
const btnTheme = document.getElementById('btn-theme');
const btnBatch = document.getElementById('btn-batch');
const btnBatchFooter = document.getElementById('btn-batch-footer');
const btnScan = document.getElementById('btn-scan');
const btnSettings = document.getElementById('btn-settings');
const btnClear = document.getElementById('btn-clear');
const btnManualStream = document.getElementById('btn-manual-stream');
const btnToggleMsePanel = document.getElementById('btn-toggle-mse-panel');
const toastEl = document.getElementById('toast');

// Google Drive drawer
const gdriveDrawer = document.getElementById('gdrive-drawer');
const btnCloseGdrive = document.getElementById('btn-close-gdrive');
const gdriveBadgeEl = document.getElementById('gdrive-badge');
const gdriveDestSegEl = document.getElementById('gdrive-dest-seg');
const gdriveAccountRowEl = document.getElementById('gdrive-account-row');
const gdriveAccountEmailEl = document.getElementById('gdrive-account-email');
const gdriveFolderLinkEl = document.getElementById('gdrive-folder-link');
const gdriveClientIdInput = document.getElementById('gdrive-client-id');
const gdriveFolderInput = document.getElementById('gdrive-folder-input');
const gdriveRedirectUriInput = document.getElementById('gdrive-redirect-uri');
const btnCopyRedirectUri = document.getElementById('btn-copy-redirect-uri');
const btnGdriveConnect = document.getElementById('btn-gdrive-connect');
const btnGdriveTest = document.getElementById('btn-gdrive-test');
const btnGdriveDisconnect = document.getElementById('btn-gdrive-disconnect');

// Settings drawer
const settingsDrawer = document.getElementById('settings-drawer');
const btnCloseSettings = document.getElementById('btn-close-settings');
const setRemux = document.getElementById('set-remux');
const setMerge = document.getElementById('set-merge');
const setThreads = document.getElementById('set-threads');
const setTemplate = document.getElementById('set-template');
const companionStatusEl = document.getElementById('companion-status');
const btnPingCompanion = document.getElementById('btn-ping-companion');

// MSE capture bar
const msePanel = document.getElementById('mse-panel');
const chkMseCapture = document.getElementById('chk-mse-capture');
const mseStatusBadge = document.getElementById('mse-status-badge');
const mseDetails = document.getElementById('mse-details');
const mseActions = document.getElementById('mse-actions');
const btnMseExport = document.getElementById('btn-mse-export');
const btnMseClear = document.getElementById('btn-mse-clear');

let activeTab = null;
let viewScope = 'current'; // 'current' | 'all'
let currentFilter = 'all';
let tabState = { items: [], images: [], mseCount: 0, mseStats: null, pageTitle: '', tabUrl: '' };
let allTabsSnapshot = { tabs: [], totalTabs: 0, tabsWithMedia: 0, totalItems: 0, totalImages: 0 };

// Unified filters (name, format, host, tab, min size, sort, quality)
let filterQuery = '';
let filterFormat = 'all';
let filterHost = 'all';
let filterTabId = 'all';
let filterMinBytes = 0;
let filterSort = 'default';
let filterQuality = 'best';
let packAsZip = true;

let selectedItemKeys = new Set();
let userTouchedSelection = false;
let allTabsRefreshTimer = null;
let bgDownloads = [];
let settings = { ...DEFAULT_SETTINGS };
let gdriveStatus = {
  connected: false,
  email: '',
  redirectUri: '',
  folderUrl: '',
  destination: 'local'
};
function detectClientOs() {
  const raw = String(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '').toLowerCase();
  if (raw.includes('mac') || raw.includes('darwin')) return 'macos';
  if (raw.includes('linux')) return 'linux';
  return 'windows';
}

let companionChecked = false;
let companionInfo = { installed: false, ytdlp: { installed: false }, ffmpeg: { installed: false } };
let companionOs = detectClientOs();
let companionProbeState = { url: '', probeUrl: '', kind: '', loading: false, error: '', data: null };
let companionProbeSeq = 0;
let forceShowMsePanel = false;
let selectedImageUrls = new Set();
let gallerySelectionInitialized = false;
const inspectedVariantsCache = new Map();
let toastTimer = null;

function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copiado!`);
  } catch {
    showToast('Não foi possível copiar para a área de transferência.');
  }
}

function sendMessage(payload) {
  return new Promise((resolve) => {
    if (!chrome?.runtime?.sendMessage) {
      resolve({ ok: false });
      return;
    }
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false });
    });
  });
}

function isCompanionReady() {
  return Boolean(companionInfo?.installed && companionInfo?.ytdlp?.installed);
}

function hasCompanionFfmpeg() {
  return Boolean(companionInfo?.ffmpeg?.installed);
}

function getActiveTabUrl() {
  return activeTab?.url || tabState.tabUrl || '';
}

function isCompanionFilterAllowed() {
  return viewScope === 'current' && currentFilter !== 'gallery' && currentFilter !== 'subtitle' && currentFilter !== 'stream';
}

function isCompanionSubtitleActiveForTab() {
  const tabUrl = getActiveTabUrl();
  return (
    viewScope !== 'all' &&
    Boolean(tabUrl) &&
    companionProbeState.url === tabUrl &&
    companionProbeState.kind !== 'playlist' &&
    Array.isArray(companionProbeState.data?.subtitles) &&
    companionProbeState.data.subtitles.length > 0
  );
}

function shouldShowCompanionPanel() {
  if (!isCompanionFilterAllowed()) return false;
  const tabUrl = getActiveTabUrl();
  if (isYouTubeUrl(tabUrl)) return true;
  return (
    Boolean(tabUrl) &&
    companionProbeState.url === tabUrl &&
    (companionProbeState.loading || Boolean(companionProbeState.data) || Boolean(companionProbeState.error))
  );
}

async function ensureDriveReadyForCompanion(dest) {
  if (dest !== 'gdrive' && dest !== 'both') return true;
  if (gdriveStatus.connected) return true;
  await refreshGdriveStatus();
  if (gdriveStatus.connected) return true;
  showToast('Conecte sua conta Google Drive antes de enviar para a nuvem.');
  return false;
}

async function openCompanionPlaylistInBatch(playlistUrl) {
  if (!playlistUrl) return;
  const url = chrome.runtime.getURL(`batch/batch.html?companionUrl=${encodeURIComponent(playlistUrl)}`);
  await chrome.tabs.create({ url });
  window.close();
}

function resetCompanionProbeState() {
  companionProbeSeq++;
  companionProbeState = { url: '', probeUrl: '', kind: '', loading: false, error: '', data: null };
}

// ---------- Live Background Downloads Tray ----------

function renderBgDownloads() {
  if (!Array.isArray(bgDownloads) || bgDownloads.length === 0) {
    bgTrayEl.classList.add('hidden');
    return;
  }

  bgTrayEl.classList.remove('hidden');
  const activeCount = bgDownloads.filter(
    (j) =>
      j.status === 'analyzing' ||
      j.status === 'downloading' ||
      j.status === 'uploading' ||
      j.status === 'muxing' ||
      j.status === 'paused'
  ).length;
  bgTrayTitleEl.textContent =
    activeCount > 0
      ? `Downloads ativos (${activeCount})`
      : `Downloads recentes (${bgDownloads.length})`;

  bgListEl.innerHTML = '';

  for (const job of bgDownloads.slice(0, 8)) {
    const row = document.createElement('div');
    const isDone = job.status === 'completed';
    const isErr = job.status === 'error' || job.status === 'cancelled';
    const isUploading = job.status === 'uploading' || job.phase === 'uploading';
    const isActive = !isDone && !isErr;
    row.className = `bg-item${isDone ? ' done' : isErr ? ' err' : isUploading ? ' uploading' : ''}`;

    const top = document.createElement('div');
    top.className = 'bg-item-top';

    const title = document.createElement('div');
    title.className = 'bg-item-title';
    const isCloudJob = job.destination === 'gdrive' || job.destination === 'both';
    const titleLabel = job.filename || `${job.title}${job.variantLabel ? ` (${job.variantLabel})` : ''}`;
    if (isCloudJob) {
      title.innerHTML = `${ICON_CLOUD}<span></span>`;
      title.querySelector('span').textContent = titleLabel;
    } else {
      title.textContent = titleLabel;
    }
    title.title = titleLabel;

    const btns = document.createElement('div');
    btns.className = 'bg-item-btns';

    if (isActive) {
      if (job.source !== 'companion') {
        const pauseBtn = document.createElement('button');
        pauseBtn.className = 'bg-mini-btn';
        pauseBtn.textContent = job.status === 'paused' ? 'Retomar' : 'Pausar';
        pauseBtn.addEventListener('click', () => {
          sendMessage({
            action: 'CONTROL_BG_DOWNLOAD',
            jobId: job.jobId,
            command: job.status === 'paused' ? 'resume' : 'pause'
          });
        });
        btns.appendChild(pauseBtn);
      }

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'bg-mini-btn';
      cancelBtn.textContent = '✕';
      cancelBtn.title = 'Cancelar';
      cancelBtn.addEventListener('click', () => {
        sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: job.jobId, command: 'cancel' });
      });
      btns.appendChild(cancelBtn);
    } else {
      if (isDone && /^https?:\/\//i.test(job.driveWebViewLink || '')) {
        const driveLink = document.createElement('a');
        driveLink.className = 'bg-drive-link';
        driveLink.href = job.driveWebViewLink;
        driveLink.target = '_blank';
        driveLink.rel = 'noopener noreferrer';
        driveLink.textContent = 'Drive ↗';
        driveLink.title = 'Abrir arquivo no Google Drive';
        btns.appendChild(driveLink);
      }
      const removeBtn = document.createElement('button');
      removeBtn.className = 'bg-mini-btn';
      removeBtn.textContent = '✕';
      removeBtn.title = 'Remover da lista';
      removeBtn.addEventListener('click', () => {
        sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: job.jobId, command: 'remove' });
      });
      btns.appendChild(removeBtn);
    }

    top.append(title, btns);

    const track = document.createElement('div');
    track.className = 'bg-bar-track';
    const fill = document.createElement('div');
    fill.className = 'bg-bar-fill';
    fill.style.width = `${isDone ? 100 : (job.percent || 0)}%`;
    track.appendChild(fill);

    const meta = document.createElement('div');
    meta.className = 'bg-item-meta';

    const leftMeta = document.createElement('span');
    if (job.source === 'companion') {
      if (job.status === 'analyzing') leftMeta.textContent = 'Analisando vídeo...';
      else if (job.status === 'uploading' || job.phase === 'uploading') {
        leftMeta.textContent = `Enviando ao Drive... ${job.percent || 0}%`;
      } else if (job.status === 'muxing' || job.phase === 'muxing') {
        leftMeta.textContent = 'Mesclando via FFmpeg...';
      } else if (job.phase === 'batch_individual' && isActive) {
        leftMeta.textContent = `Baixando lote (${job.completed || 0}/${job.total || 0})...`;
      } else if (job.status === 'completed') {
        const doneTag = job.driveFileId
          ? (job.destination === 'both' ? 'PC + Drive ✓' : 'Salvo no Drive ✓')
          : 'Concluído ✓';
        leftMeta.textContent = job.downloadedBytes > 0
          ? `${doneTag} (${formatBytes(job.downloadedBytes)})`
          : doneTag;
      } else if (job.status === 'cancelled') leftMeta.textContent = 'Cancelado';
      else if (job.status === 'error') leftMeta.textContent = job.error || 'Erro no download';
      else if (job.phase === 'audio') leftMeta.textContent = `Baixando áudio... ${job.percent || 0}%`;
      else leftMeta.textContent = `Baixando vídeo... ${job.percent || 0}%`;
    } else if (job.status === 'analyzing') leftMeta.textContent = 'Analisando playlist...';
    else if (job.status === 'paused') leftMeta.textContent = `Pausado · ${job.percent || 0}%`;
    else if (job.status === 'uploading' || job.phase === 'uploading') {
      leftMeta.textContent = `Enviando ao Drive · ${job.percent || 0}%`;
    } else if (job.status === 'muxing') leftMeta.textContent = 'Remuxando / Mesclando MP4...';
    else if (job.status === 'completed') {
      const doneTag = job.driveFileId
        ? (job.destination === 'both' ? 'PC + Drive ✓' : 'Salvo no Drive ✓')
        : 'Concluído ✓';
      leftMeta.textContent = `${doneTag} (${formatBytes(job.downloadedBytes)})`;
    } else if (job.status === 'cancelled') leftMeta.textContent = 'Cancelado';
    else if (job.status === 'error') leftMeta.textContent = job.error || 'Erro no download';
    else if (job.phase === 'zipping') {
      leftMeta.textContent = 'Gerando arquivo .ZIP...';
    } else if (job.phase === 'batch') {
      leftMeta.textContent = `Empacotando ZIP · ${job.completed || 0}/${job.total || 0} (${job.okCount || 0} ok)`;
    } else if (job.phase === 'direct') {
      leftMeta.textContent = `Baixando ${job.format || 'MP4'} · ${job.percent || 0}%`;
    } else {
      const phaseLbl = job.phase === 'audio' ? 'Áudio' : job.phase === 'video' ? 'Vídeo' : 'Baixando';
      leftMeta.textContent = `${phaseLbl} · ${job.percent || 0}% (${job.completed || 0}/${job.total || 0})`;
    }

    const rightMeta = document.createElement('span');
    if (isActive) {
      const parts = [];
      if (job.speedBps > 0) parts.push(`${formatBytes(job.speedBps)}/s`);
      if (job.source === 'companion' && Number.isFinite(job.etaSeconds) && job.etaSeconds > 0) {
        const etaLabel = formatDuration(job.etaSeconds);
        if (etaLabel) parts.push(`ETA ${etaLabel}`);
      }
      if (parts.length > 0) rightMeta.textContent = parts.join(' · ');
      else if (job.downloadedBytes > 0) rightMeta.textContent = formatBytes(job.downloadedBytes);
    }

    meta.append(leftMeta, rightMeta);
    row.append(top, track, meta);
    bgListEl.appendChild(row);
  }
}

function itemSelectionKey(item) {
  return `${item.tabId ?? activeTab?.id ?? 'cur'}:${item.id || item.url}`;
}

function getBaseScopedItems() {
  if (viewScope !== 'all') {
    const tabUrl = getActiveTabUrl();
    const hasCmpSubs = isCompanionSubtitleActiveForTab();
    const isYtTab = isYouTubeUrl(tabUrl);
    const rawItems = (tabState.items || [])
      .filter((item) => {
        if (!hasCmpSubs || !isYtTab || item.category !== 'subtitle') return true;
        return !(isYouTubeUrl(item.url) || /(?:youtube\.com|googlevideo\.com|ytimg\.com)$/i.test(item.hostname || ''));
      })
      .map((item) => ({
        ...item,
        tabId: item.tabId ?? activeTab?.id ?? -1
      }));

    if (hasCmpSubs) {
      const data = companionProbeState.data;
      const targetUrl = data.webpageUrl || companionProbeState.probeUrl || tabUrl;
      const seen = new Set();
      for (const sub of data.subtitles) {
        if (!sub?.lang) continue;
        const isAuto = Boolean(sub.isAuto);
        const dedupeKey = `${sub.lang.toLowerCase()}:${isAuto ? '1' : '0'}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        rawItems.push({
          id: `cmp_sub_${sub.lang}_${isAuto ? 'auto' : 'man'}`,
          source: 'companion_subtitle',
          category: 'subtitle',
          type: 'subtitle',
          format: 'SRT',
          ext: 'srt',
          subtitleLang: sub.lang,
          subtitleLabel: sub.label || sub.lang,
          isAuto,
          url: targetUrl,
          pageTitle: data.title || tabState.pageTitle || activeTab?.title || '',
          hostname: getHostname(targetUrl),
          tabId: activeTab?.id ?? -1
        });
      }
    }
    return rawItems;
  }
  const out = [];
  for (const tab of allTabsSnapshot.tabs || []) {
    for (const item of tab.items || []) out.push(item);
  }
  return out;
}

function getBaseScopedImages() {
  if (viewScope !== 'all') {
    return tabState.images || [];
  }
  const seen = new Set();
  const out = [];
  for (const tab of allTabsSnapshot.tabs || []) {
    for (const img of tab.images || []) {
      if (!img?.url || seen.has(img.url)) continue;
      seen.add(img.url);
      out.push(img);
    }
  }
  return out;
}

function countActiveAdvancedFilters() {
  let count = 0;
  if (viewScope === 'all' && filterTabId !== 'all') count++;
  if (filterHost !== 'all') count++;
  if (filterMinBytes > 0) count++;
  if (filterSort !== 'default') count++;
  return count;
}

function hasAnyActiveFilter() {
  return (
    filterQuery.trim().length > 0 ||
    filterFormat !== 'all' ||
    filterHost !== 'all' ||
    (viewScope === 'all' && filterTabId !== 'all') ||
    filterMinBytes > 0 ||
    filterSort !== 'default'
  );
}

function getFilteredMediaItems() {
  return filterAndSortMedia(getBaseScopedItems(), {
    category: currentFilter,
    query: filterQuery,
    format: filterFormat,
    host: filterHost,
    tabId: viewScope === 'all' ? filterTabId : 'all',
    minBytes: filterMinBytes,
    sortBy: filterSort,
    isImage: false,
    fallbackPageTitle: tabState.pageTitle || activeTab?.title || ''
  });
}

function getFilteredGalleryImages() {
  return filterAndSortMedia(getBaseScopedImages(), {
    query: filterQuery,
    format: filterFormat,
    host: filterHost,
    tabId: viewScope === 'all' ? filterTabId : 'all',
    sortBy: filterSort,
    isImage: true,
    fallbackPageTitle: tabState.pageTitle || activeTab?.title || ''
  });
}

function resetAllFilters() {
  filterQuery = '';
  filterFormat = 'all';
  filterHost = 'all';
  filterTabId = 'all';
  filterMinBytes = 0;
  filterSort = 'default';
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  popupSearchEl.value = '';
  popupFormatSelectEl.value = 'all';
  popupTabSelectEl.value = 'all';
  popupHostSelectEl.value = 'all';
  popupMinSizeEl.value = '0';
  popupSortEl.value = 'default';
  render();
}

function rebuildFilterControls() {
  const isGallery = currentFilter === 'gallery';
  const baseItems = getBaseScopedItems();
  const baseImages = getBaseScopedImages();
  const showToolbar = viewScope === 'all' || baseItems.length > 0 || baseImages.length > 0;
  filterToolbarEl.classList.toggle('hidden', !showToolbar);
  if (!showToolbar) return;

  // Source pool for format/host dropdown counts (respects current category tab, ignores format itself)
  const poolForFacets = isGallery
    ? baseImages
    : filterAndSortMedia(baseItems, {
        category: currentFilter,
        tabId: viewScope === 'all' ? filterTabId : 'all',
        isImage: false
      });

  // 1. Format select + 1-click Format chips
  const fmtCounts = collectFormatCounts(poolForFacets, isGallery);
  if (filterFormat !== 'all' && !fmtCounts.some(([f]) => f === filterFormat)) {
    filterFormat = 'all';
  }

  popupFormatSelectEl.innerHTML = `<option value="all">Formatos (${poolForFacets.length})</option>`;
  for (const [fmt, cnt] of fmtCounts) {
    const opt = document.createElement('option');
    opt.value = fmt;
    opt.textContent = `${fmt} (${cnt})`;
    if (fmt === filterFormat) opt.selected = true;
    popupFormatSelectEl.appendChild(opt);
  }

  if (fmtCounts.length >= 2) {
    popupFormatChipsEl.classList.remove('hidden');
    popupFormatChipsEl.innerHTML = '';

    const allChip = document.createElement('button');
    allChip.className = filterFormat === 'all' ? 'fmt-chip active' : 'fmt-chip';
    allChip.textContent = `Todos (${poolForFacets.length})`;
    allChip.addEventListener('click', () => {
      filterFormat = 'all';
      userTouchedSelection = false;
      selectedItemKeys.clear();
      selectedImageUrls.clear();
      render();
    });
    popupFormatChipsEl.appendChild(allChip);

    for (const [fmt, cnt] of fmtCounts) {
      const chip = document.createElement('button');
      chip.className = filterFormat === fmt ? 'fmt-chip active' : 'fmt-chip';
      chip.textContent = `${fmt} (${cnt})`;
      chip.addEventListener('click', () => {
        filterFormat = filterFormat === fmt ? 'all' : fmt;
        userTouchedSelection = false;
        selectedItemKeys.clear();
        selectedImageUrls.clear();
        render();
      });
      popupFormatChipsEl.appendChild(chip);
    }
  } else {
    popupFormatChipsEl.classList.add('hidden');
  }

  // 2. Tab selector (only visible in All-Tabs mode)
  popupTabSelectEl.classList.toggle('hidden', viewScope !== 'all');
  if (viewScope === 'all') {
    const tabs = allTabsSnapshot.tabs || [];
    const prevVal = filterTabId;
    popupTabSelectEl.innerHTML = `<option value="all">Todas (${tabs.length} abas)</option>`;
    let prevExists = prevVal === 'all';
    for (const t of tabs) {
      const cnt = isGallery ? (t.images?.length || 0) : (t.items?.length || 0);
      if (cnt === 0 && !t.active) continue;
      const opt = document.createElement('option');
      opt.value = String(t.tabId);
      opt.textContent = `[${cnt}] ${(t.title || t.url || 'Aba').slice(0, 28)}`;
      if (opt.value === prevVal) {
        opt.selected = true;
        prevExists = true;
      }
      popupTabSelectEl.appendChild(opt);
    }
    if (!prevExists) {
      filterTabId = 'all';
      popupTabSelectEl.value = 'all';
    }
  }

  // 3. Host/domain selector
  const hostCounts = collectHostCounts(poolForFacets);
  if (filterHost !== 'all' && !hostCounts.some(([h]) => h === filterHost)) {
    filterHost = 'all';
  }
  popupHostSelectEl.innerHTML = `<option value="all">Sites: Todos (${hostCounts.length})</option>`;
  for (const [h, cnt] of hostCounts) {
    const opt = document.createElement('option');
    opt.value = h;
    opt.textContent = `${h} (${cnt})`;
    if (h === filterHost) opt.selected = true;
    popupHostSelectEl.appendChild(opt);
  }

  // 4. Advanced filters button badge & min-size visibility (hidden on gallery)
  popupMinSizeEl.classList.toggle('hidden', isGallery);
  popupQualityEl.classList.toggle('hidden', isGallery);
  const advCount = countActiveAdvancedFilters();
  const drawerOpen = !advFiltersDrawerEl.classList.contains('hidden');
  btnToggleAdvFilters.textContent = advCount > 0 ? `Filtros (${advCount})` : (drawerOpen ? 'Filtros ▴' : 'Filtros ▾');
  btnToggleAdvFilters.classList.toggle('has-filters', advCount > 0);
  btnToggleAdvFilters.classList.toggle('active', drawerOpen);
  btnClearActiveFilters.classList.toggle('hidden', !hasAnyActiveFilter());
}

function updateScopeUi() {
  const curCount = viewScope !== 'all' ? getBaseScopedItems().length : (tabState.items || []).length;
  const allCount = allTabsSnapshot.totalItems || 0;
  scopeCurrentCountEl.textContent = String(curCount);
  scopeAllCountEl.textContent = String(allCount);

  for (const btn of scopeBarEl.querySelectorAll('.scope-btn')) {
    const active = btn.dataset.scope === viewScope;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  }

  btnWakeAllTabs.classList.toggle('hidden', viewScope !== 'all');
  btnClear.title = viewScope === 'all' ? 'Limpar mídias de todas as abas abertas' : 'Limpar lista desta aba';
  btnScan.title = viewScope === 'all' ? 'Reescanear todas as abas abertas' : 'Reescanear vídeos, legendas e galeria';

  if (viewScope === 'all') {
    const withMedia = allTabsSnapshot.tabsWithMedia || 0;
    const total = allTabsSnapshot.totalTabs || 0;
    scopeMetaEl.textContent = total > 0 ? `${withMedia}/${total} abas` : '';
  } else {
    const total = allTabsSnapshot.totalTabs || 0;
    scopeMetaEl.textContent = total > 1 ? `${total} abas abertas` : '';
  }

  rebuildFilterControls();
}

function updateCounts() {
  // Show counts matching name/tab/host/format filters across category tabs
  const commonOpts = {
    query: filterQuery,
    format: filterFormat,
    host: filterHost,
    tabId: viewScope === 'all' ? filterTabId : 'all',
    minBytes: filterMinBytes,
    fallbackPageTitle: tabState.pageTitle || activeTab?.title || ''
  };
  const items = filterAndSortMedia(getBaseScopedItems(), { ...commonOpts, category: 'all', isImage: false });
  const images = filterAndSortMedia(getBaseScopedImages(), {
    query: filterQuery,
    format: currentFilter === 'gallery' ? filterFormat : 'all',
    host: filterHost,
    tabId: viewScope === 'all' ? filterTabId : 'all',
    isImage: true
  });
  document.getElementById('count-all').textContent = items.length;
  document.getElementById('count-stream').textContent = items.filter((i) => i.category === 'stream').length;
  document.getElementById('count-direct').textContent = items.filter((i) => i.category === 'video' || i.category === 'audio').length;
  document.getElementById('count-subtitle').textContent = items.filter((i) => i.category === 'subtitle').length;
  document.getElementById('count-gallery').textContent = images.length;
}

function renderContextBanner() {
  contextBannerEl.className = 'banner hidden';
  contextBannerEl.innerHTML = '';
}

function getCompanionDestUi() {
  const dest = settings.downloadDestination || gdriveStatus.destination || 'local';
  const isCloud = dest === 'gdrive' || dest === 'both';
  const label = dest === 'both' ? 'PC + Drive' : dest === 'gdrive' ? 'Drive' : 'Baixar';
  return { dest, isCloud, label };
}

function buildPresetBadgeClass(preset) {
  if (preset.kind === 'audio') return 'cmp-preset-badge audio';
  if ((preset.height || 0) >= 1440) return 'cmp-preset-badge uhd';
  if ((preset.height || 0) >= 720) return 'cmp-preset-badge hd';
  return 'cmp-preset-badge';
}

function renderCompanionSetupCard(tabUrl) {
  const hostOk = Boolean(companionInfo?.installed);
  const ytdlpOk = Boolean(companionInfo?.ytdlp?.installed);
  const ffmpegOk = hasCompanionFfmpeg();
  const extId = chrome?.runtime?.id || '<SEU_EXTENSION_ID>';
  const prereqCmds = {
    windows: 'winget install yt-dlp.yt-dlp Gyan.FFmpeg',
    macos: 'brew install yt-dlp ffmpeg',
    linux: 'sudo apt install -y ffmpeg && pipx install yt-dlp'
  };
  const setupCmd = `node companion/setup.mjs install ${extId}`;

  const head = document.createElement('div');
  head.className = 'cmp-header';
  const titleRow = document.createElement('div');
  titleRow.className = 'cmp-title-row';
  const badge = document.createElement('span');
  badge.className = 'format-badge badge-yt';
  badge.textContent = 'YT';
  const title = document.createElement('span');
  title.textContent = 'Companion (yt-dlp)';
  titleRow.append(badge, title);
  const tag = document.createElement('span');
  tag.className = 'status-tag';
  tag.textContent = !companionChecked
    ? 'Verificando...'
    : hostOk && !ytdlpOk
      ? 'yt-dlp ausente'
      : 'Configuração guiada';
  head.append(titleRow, tag);
  companionPanelEl.appendChild(head);

  if (!companionChecked) {
    const loading = document.createElement('div');
    loading.className = 'cmp-loading';
    loading.innerHTML = '<span class="cmp-spinner"></span><span>Verificando conexão com o Companion...</span>';
    companionPanelEl.appendChild(loading);
    return;
  }

  const dots = document.createElement('div');
  dots.className = 'cmp-dots';
  const mkDot = (label, state) => {
    const chip = document.createElement('span');
    chip.className = 'cmp-dot-chip';
    const d = document.createElement('span');
    d.className = `cmp-dot ${state}`;
    chip.append(d, document.createTextNode(label));
    return chip;
  };
  dots.append(
    mkDot(`Host${hostOk ? ' ok' : ''}`, hostOk ? 'ok' : 'off'),
    mkDot(`yt-dlp${ytdlpOk ? ' ok' : ''}`, ytdlpOk ? 'ok' : 'off'),
    mkDot(`ffmpeg${ffmpegOk ? ' ok' : ' (opcional)'}`, ffmpegOk ? 'ok' : 'warn')
  );
  companionPanelEl.appendChild(dots);

  const osRow = document.createElement('div');
  osRow.className = 'cmp-setup-os';
  const cap = document.createElement('span');
  cap.className = 'field-caption';
  cap.textContent = 'Instale os utilitários e registre o host:';
  const seg = document.createElement('div');
  seg.className = 'segmented';
  for (const [osKey, osLabel] of [['windows', 'Windows'], ['macos', 'macOS'], ['linux', 'Linux']]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = companionOs === osKey ? 'seg-btn active' : 'seg-btn';
    btn.textContent = osLabel;
    btn.addEventListener('click', () => {
      companionOs = osKey;
      renderCompanionPanel();
    });
    seg.appendChild(btn);
  }
  osRow.append(cap, seg);
  companionPanelEl.appendChild(osRow);

  const makeCmdBlock = (label, command) => {
    const grp = document.createElement('div');
    grp.className = 'cmp-cmd-group';
    const lbl = document.createElement('span');
    lbl.className = 'field-caption';
    lbl.textContent = label;
    const box = document.createElement('div');
    box.className = 'cmp-cmd-box';
    const code = document.createElement('code');
    code.className = 'cmp-cmd-code';
    code.textContent = command;
    code.title = command;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary btn-sm';
    copyBtn.textContent = 'Copiar';
    copyBtn.addEventListener('click', () => copyText(command, 'Comando'));
    box.append(code, copyBtn);
    grp.append(lbl, box);
    return grp;
  };

  companionPanelEl.append(
    makeCmdBlock('1. Instalar yt-dlp + FFmpeg', prereqCmds[companionOs] || prereqCmds.windows),
    makeCmdBlock('2. Registrar Companion nesta extensão', setupCmd)
  );

  const actions = document.createElement('div');
  actions.className = 'cmp-actions';
  const testBtn = document.createElement('button');
  testBtn.type = 'button';
  testBtn.className = 'btn-primary btn-sm';
  testBtn.textContent = 'Testar conexão';
  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    testBtn.textContent = 'Testando...';
    await checkCompanion(true, { autoProbe: false });
    if (isCompanionReady()) {
      await maybeAutoProbeCurrentTab({ forceRefresh: true });
    }
    testBtn.disabled = false;
  });
  const ytdlpBtn = document.createElement('button');
  ytdlpBtn.type = 'button';
  ytdlpBtn.className = 'btn-secondary btn-sm';
  ytdlpBtn.textContent = 'Copiar yt-dlp';
  ytdlpBtn.addEventListener('click', () => copyText(`yt-dlp ${quoteArg(tabUrl)}`, 'Comando yt-dlp'));
  actions.append(testBtn, ytdlpBtn);
  companionPanelEl.appendChild(actions);
}

function renderCompanionPanel() {
  const tabUrl = getActiveTabUrl();
  const isYt = isYouTubeUrl(tabUrl);
  const canProbeNonYt =
    !isYt &&
    /^https?:\/\//i.test(tabUrl) &&
    viewScope === 'current' &&
    isCompanionReady();

  btnCompanionProbe?.classList.toggle('hidden', !canProbeNonYt);
  footerCompanionSep?.classList.toggle('hidden', !canProbeNonYt);

  if (!shouldShowCompanionPanel()) {
    companionPanelEl.classList.add('hidden');
    companionPanelEl.innerHTML = '';
    return false;
  }

  companionPanelEl.classList.remove('hidden');
  companionPanelEl.innerHTML = '';

  const parsedYt = parseYouTubeUrl(tabUrl);

  if (!isCompanionReady()) {
    renderCompanionSetupCard(tabUrl);
    return true;
  }

  if (parsedYt.isYouTube && parsedYt.kind === 'other') {
    const notice = document.createElement('div');
    notice.className = 'cmp-notice';
    notice.textContent = 'Abra um vídeo, Short ou playlist do YouTube para escolher a qualidade.';
    companionPanelEl.appendChild(notice);
    return true;
  }

  if (parsedYt.isYouTube && parsedYt.kind === 'playlist' && parsedYt.isPrivateList) {
    const notice = document.createElement('div');
    notice.className = 'cmp-notice warn';
    notice.textContent = 'Listas privadas (Assistir mais tarde / Vídeos marcados com Gostei) exigem login e não são extraídas sem cookies.';
    companionPanelEl.appendChild(notice);
    return true;
  }

  if (parsedYt.isYouTube && parsedYt.kind === 'playlist' && parsedYt.isMix) {
    const notice = document.createElement('div');
    notice.className = 'cmp-notice warn';
    notice.textContent = 'Mixes dinâmicos (RD...) são playlists infinitas e não podem ser analisados como playlist fixa.';
    companionPanelEl.appendChild(notice);
    return true;
  }

  const probeMatches = companionProbeState.url === tabUrl;
  if (!probeMatches || companionProbeState.loading) {
    const loading = document.createElement('div');
    loading.className = 'cmp-loading';
    loading.innerHTML = `<span class="cmp-spinner"></span><span>${parsedYt.kind === 'playlist' ? 'Analisando playlist...' : 'Buscando qualidades disponíveis...'}</span>`;
    companionPanelEl.appendChild(loading);
    return true;
  }

  if (companionProbeState.error) {
    const errBox = document.createElement('div');
    errBox.className = 'cmp-notice warn';
    errBox.textContent = companionProbeState.error;
    const actions = document.createElement('div');
    actions.className = 'cmp-actions';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn-primary btn-sm';
    retryBtn.textContent = 'Tentar novamente';
    retryBtn.addEventListener('click', () => {
      probeCurrentTabWithCompanion(tabUrl, {
        probeUrl: companionProbeState.probeUrl || tabUrl,
        kind: companionProbeState.kind || (parsedYt.kind === 'playlist' ? 'playlist' : 'generic'),
        forceRefresh: true
      });
    });
    const ytdlpBtn = document.createElement('button');
    ytdlpBtn.type = 'button';
    ytdlpBtn.className = 'btn-secondary btn-sm';
    ytdlpBtn.textContent = 'Copiar yt-dlp';
    ytdlpBtn.addEventListener('click', () => copyText(`yt-dlp ${quoteArg(tabUrl)}`, 'Comando yt-dlp'));
    actions.append(retryBtn, ytdlpBtn);
    companionPanelEl.append(errBox, actions);
    return true;
  }

  const data = companionProbeState.data;
  if (!data) return false;

  const { dest, isCloud, label: dlLabel } = getCompanionDestUi();

  // Public YouTube playlist state
  if (companionProbeState.kind === 'playlist') {
    const entries = Array.isArray(data.entries) ? data.entries : [];
    const totalCount = Number(data.totalCount) || entries.length;
    const head = document.createElement('div');
    head.className = 'cmp-header';
    const titleRow = document.createElement('div');
    titleRow.className = 'cmp-title-row';
    const badge = document.createElement('span');
    badge.className = 'format-badge badge-yt';
    badge.textContent = 'PLAYLIST';
    const title = document.createElement('span');
    title.textContent = data.title || 'Playlist do YouTube';
    title.title = title.textContent;
    titleRow.append(badge, title);
    const countTag = document.createElement('span');
    countTag.className = 'status-tag';
    countTag.textContent = `${entries.length} ${entries.length === 1 ? 'vídeo' : 'vídeos'}`;
    head.append(titleRow, countTag);
    companionPanelEl.appendChild(head);

    if (data.uploader || data.truncated) {
      const meta = document.createElement('div');
      meta.className = 'cmp-media-meta';
      const parts = [];
      if (data.uploader) parts.push(data.uploader);
      if (data.truncated) parts.push(`Exibindo os primeiros ${entries.length} vídeos (playlist maior)`);
      meta.textContent = parts.join(' · ');
      companionPanelEl.appendChild(meta);
    }

    const actions = document.createElement('div');
    actions.className = 'cmp-actions';
    const batchBtn = document.createElement('button');
    batchBtn.type = 'button';
    batchBtn.className = 'btn-primary btn-sm';
    batchBtn.textContent = `Abrir playlist no Lote (${entries.length} vídeos)`;
    batchBtn.disabled = entries.length === 0;
    batchBtn.addEventListener('click', () => openCompanionPlaylistInBatch(parsedYt.playlistUrl || tabUrl));

    const dlAllBtn = document.createElement('button');
    dlAllBtn.type = 'button';
    dlAllBtn.className = isCloud ? 'btn-primary drive-btn btn-sm' : 'btn-secondary btn-sm';
    dlAllBtn.textContent = isCloud ? `Baixar tudo · ${dlLabel}` : 'Baixar tudo (Melhor MP4)';
    dlAllBtn.disabled = entries.length === 0;
    dlAllBtn.addEventListener('click', async () => {
      if (!(await ensureDriveReadyForCompanion(dest))) return;
      dlAllBtn.disabled = true;
      const res = await sendMessage({
        action: 'COMPANION_BATCH_DOWNLOAD',
        items: entries,
        preset: 'best',
        subfolder: sanitizeFilename(data.title || 'YouTube_Playlist', 'tmp').replace(/\.tmp$/i, '') || 'YouTube_Playlist',
        destination: dest,
        title: data.title || 'Playlist do YouTube'
      });
      showToast(res.ok ? `Baixando ${entries.length} vídeos em pasta limpa!` : (res.error || 'Falha ao iniciar lote.'));
      dlAllBtn.disabled = false;
    });

    actions.append(batchBtn, dlAllBtn);
    companionPanelEl.appendChild(actions);

    const note = document.createElement('div');
    note.className = 'cmp-sub-note';
    note.textContent = isCloud
      ? 'Arquivos salvos em sequência na pasta OpenVDH/<Playlist>/ do Google Drive.'
      : 'Arquivos salvos em sequência em Downloads/<Playlist>/ (sem ZIP).';
    companionPanelEl.appendChild(note);
    return true;
  }

  // Video / Short / Non-YouTube 1,000+ site state
  if (parsedYt.isYouTube && parsedYt.playlistId) {
    const plBar = document.createElement('div');
    plBar.className = 'cmp-playlist-bar';
    const plText = document.createElement('span');
    plText.textContent = 'Playlist detectada';
    const plBtn = document.createElement('button');
    plBtn.type = 'button';
    plBtn.className = 'btn-secondary btn-sm';
    plBtn.textContent = 'Abrir playlist no Lote';
    plBtn.addEventListener('click', () => openCompanionPlaylistInBatch(parsedYt.playlistUrl));
    plBar.append(plText, plBtn);
    companionPanelEl.appendChild(plBar);
  } else if (parsedYt.isYouTube && parsedYt.isPrivateList) {
    const note = document.createElement('div');
    note.className = 'cmp-sub-note';
    note.textContent = 'Lista privada (WL/LL) ignorada — exibindo apenas o vídeo atual.';
    companionPanelEl.appendChild(note);
  }

  const head = document.createElement('div');
  head.className = 'cmp-media-head';
  if (data.thumbnail) {
    const thumb = document.createElement('img');
    thumb.className = 'cmp-thumb';
    thumb.src = data.thumbnail;
    thumb.alt = '';
    thumb.addEventListener('error', () => thumb.remove());
    head.appendChild(thumb);
  }
  const info = document.createElement('div');
  info.className = 'cmp-media-info';
  const badges = document.createElement('div');
  badges.className = 'cmp-media-badges';
  const srcBadge = document.createElement('span');
  srcBadge.className = parsedYt.isYouTube ? 'format-badge badge-yt' : 'format-badge badge-companion';
  srcBadge.textContent = parsedYt.isYouTube ? 'YouTube · Companion' : (data.extractor || 'Companion');
  badges.appendChild(srcBadge);
  if (data.isLive) {
    const liveBadge = document.createElement('span');
    liveBadge.className = 'cmp-live-badge';
    liveBadge.textContent = 'AO VIVO';
    badges.appendChild(liveBadge);
  }

  const title = document.createElement('div');
  title.className = 'cmp-media-title';
  title.textContent = data.title || activeTab?.title || 'Vídeo';
  title.title = title.textContent;

  const meta = document.createElement('div');
  meta.className = 'cmp-media-meta';
  const metaParts = [];
  if (data.uploader) metaParts.push(data.uploader);
  if (data.duration) metaParts.push(formatDuration(data.duration));
  metaParts.forEach((part, idx) => {
    const span = document.createElement('span');
    if (idx > 0) span.className = 'meta-dot';
    span.textContent = part;
    meta.appendChild(span);
  });

  info.append(badges, title);
  if (metaParts.length > 0) info.appendChild(meta);
  head.appendChild(info);
  companionPanelEl.appendChild(head);

  if (data.isLive) {
    const liveNotice = document.createElement('div');
    liveNotice.className = 'cmp-notice live';
    liveNotice.textContent = 'Transmissão ao vivo em andamento — aguarde o VOD finalizar ou use a Captura MSE';
    companionPanelEl.appendChild(liveNotice);
  }

  const presets = Array.isArray(data.presets) ? data.presets : [];
  if (presets.length === 0 && !data.isLive) {
    const emptyNote = document.createElement('div');
    emptyNote.className = 'cmp-notice';
    emptyNote.textContent = 'Nenhum formato disponível para este link.';
    companionPanelEl.appendChild(emptyNote);
    return true;
  }

  const list = document.createElement('div');
  list.className = 'cmp-presets';
  const ffmpegOk = hasCompanionFfmpeg();
  const targetUrl = data.webpageUrl || companionProbeState.probeUrl || tabUrl;

  for (const preset of presets) {
    const needsFfmpeg = Boolean(preset.requiresFfmpeg && !ffmpegOk);
    const unavailable = preset.available === false;
    const isDisabled = Boolean(data.isLive) || needsFfmpeg || unavailable;

    const row = document.createElement('div');
    row.className = isDisabled ? 'cmp-preset-row disabled' : 'cmp-preset-row';

    const left = document.createElement('div');
    left.className = 'cmp-preset-left';
    const pBadge = document.createElement('span');
    pBadge.className = buildPresetBadgeClass(preset);
    pBadge.textContent = preset.badge || String(preset.ext || 'MP4').toUpperCase();

    const textWrap = document.createElement('div');
    textWrap.className = 'cmp-preset-text';
    const lbl = document.createElement('span');
    lbl.className = 'cmp-preset-label';
    lbl.textContent = preset.label || preset.id;
    const pMeta = document.createElement('span');
    pMeta.className = 'cmp-preset-meta';
    const pParts = [];
    if (preset.ext) pParts.push(String(preset.ext).toUpperCase());
    if (preset.sizeBytes > 0) pParts.push(`~${formatBytes(preset.sizeBytes)}`);
    if (needsFfmpeg) pParts.push('Requer FFmpeg');
    pMeta.textContent = pParts.join(' · ');
    textWrap.append(lbl, pMeta);
    left.append(pBadge, textWrap);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = isCloud ? 'btn-primary drive-btn cmp-preset-btn' : 'btn-primary cmp-preset-btn';
    btn.innerHTML = `${isCloud ? ICON_CLOUD : ICON_DL}<span>${dlLabel}</span>`;
    btn.disabled = isDisabled;
    if (data.isLive) btn.title = 'Indisponível durante transmissão ao vivo.';
    else if (needsFfmpeg) btn.title = 'Instale o FFmpeg para mesclar vídeo + áudio ou converter para MP3.';

    btn.addEventListener('click', async () => {
      if (!(await ensureDriveReadyForCompanion(dest))) return;
      btn.disabled = true;
      btn.textContent = '...';
      const res = await sendMessage({
        action: 'COMPANION_DOWNLOAD',
        url: targetUrl,
        preset: preset.id,
        formatId: preset.formatId || '',
        filename: data.title || activeTab?.title || 'video',
        title: data.title || '',
        destination: dest
      });
      showToast(res.ok ? `Download iniciado (${preset.badge || preset.id})!` : (res.error || 'Falha no Companion.'));
      setTimeout(() => {
        btn.disabled = isDisabled;
        btn.innerHTML = `${isCloud ? ICON_CLOUD : ICON_DL}<span>${dlLabel}</span>`;
      }, 900);
    });

    row.append(left, btn);
    list.appendChild(row);
  }

  companionPanelEl.appendChild(list);

  if (Array.isArray(data.subtitles) && data.subtitles.length > 0) {
    const subNote = document.createElement('div');
    subNote.className = 'cmp-sub-note';
    subNote.textContent = `${data.subtitles.length} legenda(s) disponível(is) na aba Legendas.`;
    companionPanelEl.appendChild(subNote);
  }

  return true;
}

function renderMsePanel() {
  if (viewScope === 'all') {
    msePanel.classList.add('hidden');
    return;
  }
  const stats = tabState.mseStats || { enabled: false, videoBytes: 0, audioBytes: 0 };
  const totalBytes = (stats.videoBytes || 0) + (stats.audioBytes || 0);
  const hasStreams = (tabState.items || []).some((i) => i.category === 'stream');
  const shouldShow =
    forceShowMsePanel ||
    stats.enabled ||
    totalBytes > 0 ||
    ((tabState.mseCount || 0) > 0 && !hasStreams);

  msePanel.classList.toggle('hidden', !shouldShow);
  if (!shouldShow) return;

  chkMseCapture.checked = Boolean(stats.enabled);
  mseStatusBadge.textContent = stats.enabled ? 'Gravando' : (totalBytes > 0 ? 'Capturado' : 'Inativo');
  mseStatusBadge.className = stats.enabled ? 'status-tag recording' : 'status-tag';

  if (totalBytes > 0) {
    const parts = [];
    if (stats.videoBytes > 0) parts.push(`Vídeo: ${formatBytes(stats.videoBytes)}`);
    if (stats.audioBytes > 0) parts.push(`Áudio: ${formatBytes(stats.audioBytes)}`);
    mseDetails.textContent = `Buffer em memória — ${parts.join(' · ')}`;
    mseActions.classList.remove('hidden');
  } else if (stats.enabled) {
    mseDetails.textContent = 'Aguardando dados do player... Dê play ou recarregue a página para capturar do início.';
    mseActions.classList.add('hidden');
  } else {
    mseDetails.innerHTML = 'Ative e dê play (ou recarregue) para gravar streams <code>blob:</code> da memória do player e exportar em <code>.mp4</code>.';
    mseActions.classList.add('hidden');
  }
}

function badgeClassFor(item) {
  if (item.type === 'hls') return 'badge-hls';
  if (item.type === 'dash') return 'badge-dash';
  if (item.category === 'subtitle') return 'badge-subtitle';
  if (item.category === 'audio') return 'badge-audio';
  return 'badge-video';
}

function buildDisplayTitle(item) {
  if (item.category === 'subtitle') {
    return item.subtitleLabel
      ? `Legenda (${item.subtitleLabel}) — ${item.pageTitle || item.hostname}`
      : buildSuggestedFilename({ pageTitle: item.pageTitle, url: item.url, ext: item.ext || 'vtt' });
  }
  return buildSuggestedFilename({
    pageTitle: item.pageTitle || tabState.pageTitle,
    url: item.url,
    dispositionFilename: item.dispositionFilename,
    ext: item.type === 'hls' || item.type === 'dash' ? 'mp4' : (item.ext || 'mp4')
  });
}

async function startDirectStreamDownload(item, opts = {}) {
  const res = await sendMessage({
    action: 'START_BACKGROUND_DOWNLOAD',
    item: {
      ...item,
      tabId: item.tabId ?? activeTab?.id ?? -1
    },
    preselectedVariantUrl: opts.variantUrl || '',
    preselectedTrackId: opts.trackId || '',
    preferredQuality: opts.preferredQuality || 'best'
  });

  if (res.ok) {
    showToast('Download iniciado em segundo plano!');
  } else {
    showToast(res.error || 'Falha ao iniciar download em segundo plano.');
  }
}

async function inspectStreamInline(item, containerEl, triggerBtn) {
  if (inspectedVariantsCache.has(item.id)) {
    containerEl.classList.toggle('hidden');
    return;
  }

  triggerBtn.disabled = true;
  const origText = triggerBtn.textContent;
  triggerBtn.textContent = '...';

  try {
    const res = await sendMessage({
      action: 'FETCH_MANIFEST_TEXT',
      url: item.url,
      referer: item.referer || '',
      origin: item.origin || '',
      documentUrl: item.documentUrl || '',
      initiator: item.initiator || '',
      authorization: item.authorization || '',
      tabId: item.tabId ?? activeTab?.id ?? -1,
      frameId: item.frameId ?? 0,
      syntheticKey: item.syntheticKey || ''
    });

    if (!res.ok || !res.text) {
      throw new Error(res.error || 'Não foi possível ler a playlist.');
    }

    const trimmed = res.text.trim();
    const isDash = item.type === 'dash' || /<MPD[\s>]/i.test(trimmed);
    let summary;

    if (isDash) {
      const parsed = parseMPD(res.text, res.finalUrl || item.url);
      summary = {
        protocol: 'dash',
        hasDrm: parsed.hasDrm,
        drmMethods: parsed.drmMethods,
        hasAudio: parsed.audioTracks.length > 0,
        options: parsed.videoTracks.map((t) => ({
          label: t.label,
          trackId: t.id,
          variantUrl: ''
        }))
      };
    } else {
      const parsed = parseM3U8(res.text, res.finalUrl || item.url);
      if (parsed.type === 'master') {
        summary = {
          protocol: 'hls',
          hasDrm: false,
          drmMethods: [],
          hasAudio: parsed.audioTracks.length > 0,
          options: parsed.variants.map((v) => ({
            label: v.label,
            variantUrl: v.url,
            trackId: ''
          }))
        };
      } else {
        summary = {
          protocol: 'hls',
          hasDrm: parsed.hasDrm,
          drmMethods: parsed.drmMethods,
          hasAudio: false,
          options: [
            {
              label: `Baixar stream (${parsed.segments.length} segs${parsed.totalDuration ? ' · ' + formatDuration(parsed.totalDuration) : ''})`,
              variantUrl: '',
              trackId: ''
            }
          ]
        };
      }
    }

    inspectedVariantsCache.set(item.id, summary);
    renderInlineVariants(item, summary, containerEl);
    containerEl.classList.remove('hidden');
  } catch (err) {
    showToast(err?.message || 'Erro ao inspecionar qualidades.');
  } finally {
    triggerBtn.disabled = false;
    triggerBtn.textContent = origText;
  }
}

function renderInlineVariants(item, summary, containerEl) {
  containerEl.innerHTML = '';

  if (summary.hasDrm) {
    const note = document.createElement('div');
    note.className = 'variant-note drm';
    note.textContent = `DRM detectado (${summary.drmMethods.join(', ')}) — não pode ser baixado.`;
    containerEl.appendChild(note);
    return;
  }

  const list = document.createElement('div');
  list.className = 'variant-chip-list';

  for (const opt of summary.options.slice(0, 8)) {
    const chip = document.createElement('button');
    chip.className = 'variant-chip';
    chip.textContent = `⬇ ${opt.label}`;
    chip.title = 'Baixar esta qualidade direto em segundo plano (sem abrir nova aba)';
    chip.addEventListener('click', () => {
      startDirectStreamDownload(item, {
        variantUrl: opt.variantUrl,
        trackId: opt.trackId
      });
    });
    list.appendChild(chip);
  }

  containerEl.appendChild(list);

  if (summary.hasAudio) {
    const note = document.createElement('div');
    note.className = 'variant-note';
    note.textContent = 'Áudio separado detectado — será mesclado automaticamente em .mp4.';
    containerEl.appendChild(note);
  }
}

function createMediaCard(item, { showCheckbox = false, showTabTag = false } = {}) {
  const card = document.createElement('article');
  card.className = 'media-card';

  const top = document.createElement('div');
  top.className = 'card-top';

  if (showCheckbox) {
    const selKey = itemSelectionKey(item);
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'card-select-chk';
    chk.checked = selectedItemKeys.has(selKey);
    chk.title = 'Incluir no download em lote';
    chk.addEventListener('change', () => {
      userTouchedSelection = true;
      if (chk.checked) selectedItemKeys.add(selKey);
      else selectedItemKeys.delete(selKey);
      updatePopupBatchBar(getFilteredMediaItems());
    });
    top.appendChild(chk);
  }

  if (item.thumbnail && item.category !== 'subtitle') {
    const img = document.createElement('img');
    img.className = 'card-thumb';
    img.src = item.thumbnail;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => img.remove());
    top.appendChild(img);
  }

  const info = document.createElement('div');
  info.className = 'card-info';

  const headerLine = document.createElement('div');
  headerLine.className = 'card-header-line';

  const badge = document.createElement('span');
  badge.className = `format-badge ${badgeClassFor(item)}`;
  badge.textContent = item.format || 'MEDIA';

  const displayTitle = buildDisplayTitle(item);
  const titleEl = document.createElement('div');
  titleEl.className = 'card-title';
  titleEl.textContent = displayTitle;
  titleEl.title = `${displayTitle}\n${item.url}`;

  headerLine.append(badge, titleEl);

  const metaEl = document.createElement('div');
  metaEl.className = 'card-meta';
  const metaParts = [];
  if (item.size) metaParts.push(formatBytes(item.size));
  if (item.width && item.height) metaParts.push(`${item.width}×${item.height}`);
  if (item.duration) metaParts.push(formatDuration(item.duration));
  if (item.hostname) metaParts.push(item.hostname);
  if (showTabTag && item.tabTitle) metaParts.push(`Aba: ${item.tabTitle.slice(0, 28)}`);
  if (item.source === 'companion_subtitle') {
    metaParts.push('Companion', item.isAuto ? 'Auto' : 'Manual');
  } else {
    metaParts.push(item.source === 'synthetic' ? 'Blob' : item.source === 'dom' ? 'DOM' : 'Rede');
  }

  metaParts.forEach((part, idx) => {
    const span = document.createElement('span');
    if (idx > 0) span.className = 'meta-dot';
    span.textContent = part;
    metaEl.appendChild(span);
  });

  info.append(headerLine, metaEl);
  top.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const inlineVariantsEl = document.createElement('div');
  inlineVariantsEl.className = 'inline-variants hidden';

  const primaryBtn = document.createElement('button');

  if (item.type === 'hls' || item.type === 'dash') {
    // 1-click direct background download without opening any new tab!
    primaryBtn.className = item.type === 'dash' ? 'btn-primary dash-btn' : 'btn-primary hls-btn';
    const hlsLabel = `${ICON_DL}<span>Baixar MP4</span>`;
    primaryBtn.innerHTML = hlsLabel;
    primaryBtn.title = 'Baixa a melhor qualidade e converte/mescla para .mp4 direto em segundo plano';
    primaryBtn.addEventListener('click', async () => {
      primaryBtn.disabled = true;
      primaryBtn.textContent = 'Iniciando...';
      await startDirectStreamDownload(item);
      setTimeout(() => {
        primaryBtn.disabled = false;
        primaryBtn.innerHTML = hlsLabel;
      }, 900);
    });

    const variantsBtn = document.createElement('button');
    variantsBtn.className = 'btn-secondary';
    variantsBtn.textContent = 'Qualidades ▾';
    variantsBtn.title = 'Escolher resolução específica direto no popup';
    variantsBtn.addEventListener('click', () => inspectStreamInline(item, inlineVariantsEl, variantsBtn));

    const advBtn = document.createElement('button');
    advBtn.className = 'btn-secondary';
    advBtn.textContent = '↗';
    advBtn.title = 'Abrir no downloader avançado (para gravar em disco > 1 GB ou escolher faixa de áudio)';
    advBtn.addEventListener('click', async () => {
      const res = await sendMessage({ action: 'OPEN_STREAM_DOWNLOADER', item });
      if (res.ok) window.close();
    });

    actions.append(primaryBtn, variantsBtn, advBtn);

    if (inspectedVariantsCache.has(item.id)) {
      renderInlineVariants(item, inspectedVariantsCache.get(item.id), inlineVariantsEl);
    }
  } else if (item.source === 'companion_subtitle') {
    const { dest, isCloud, label: dlLabel } = getCompanionDestUi();
    primaryBtn.className = isCloud ? 'btn-primary drive-btn' : 'btn-primary';
    primaryBtn.innerHTML = `${isCloud ? ICON_CLOUD : ICON_DL}<span>${isCloud ? `${dlLabel} .SRT` : 'Baixar .SRT'}</span>`;
    primaryBtn.title = 'Baixar legenda convertida para SubRip (.srt) via Companion';
    primaryBtn.addEventListener('click', async () => {
      if (!(await ensureDriveReadyForCompanion(dest))) return;
      primaryBtn.disabled = true;
      const res = await sendMessage({
        action: 'COMPANION_DOWNLOAD',
        url: item.url,
        preset: 'subtitle',
        subtitleLang: item.subtitleLang,
        subtitleAuto: Boolean(item.isAuto),
        filename: `${item.pageTitle || 'video'}.${item.subtitleLang}`,
        title: `Legenda (${item.subtitleLabel})`,
        destination: dest
      });
      showToast(res.ok ? `Baixando legenda (${item.subtitleLabel})...` : (res.error || 'Erro ao baixar legenda.'));
      setTimeout(() => { primaryBtn.disabled = false; }, 900);
    });
    actions.append(primaryBtn);
  } else if (item.category === 'subtitle') {
    primaryBtn.className = 'btn-primary';
    primaryBtn.innerHTML = `${ICON_DL}<span>Baixar .SRT</span>`;
    primaryBtn.title = 'Converte automaticamente WebVTT para SubRip (.srt)';
    primaryBtn.addEventListener('click', async () => {
      primaryBtn.disabled = true;
      const res = await sendMessage({ action: 'DOWNLOAD_SUBTITLE_SRT', item });
      showToast(res.ok ? `Legenda salva: ${res.filename}` : (res.error || 'Erro ao converter legenda.'));
      primaryBtn.disabled = false;
    });

    const rawBtn = document.createElement('button');
    rawBtn.className = 'btn-secondary';
    rawBtn.textContent = `.${item.ext || 'vtt'}`;
    rawBtn.addEventListener('click', async () => {
      const res = await sendMessage({ action: 'DOWNLOAD_DIRECT', item });
      showToast(res.ok ? `Baixando ${res.filename}` : (res.error || 'Erro ao baixar legenda.'));
    });
    actions.append(primaryBtn, rawBtn);
  } else {
    primaryBtn.className = 'btn-primary';
    const dlLabel = `${ICON_DL}<span>Baixar</span>`;
    primaryBtn.innerHTML = dlLabel;
    primaryBtn.addEventListener('click', async () => {
      primaryBtn.disabled = true;
      primaryBtn.textContent = 'Verificando...';
      const res = await sendMessage({
        action: 'DOWNLOAD_DIRECT',
        item: { ...item, tabId: item.tabId ?? activeTab?.id ?? -1 }
      });
      if (res.ok) {
        primaryBtn.textContent = res.via === 'gdrive' ? 'No Drive...' : res.via === 'offscreen' ? 'Baixando ✓' : 'Iniciado ✓';
        showToast(
          res.via === 'gdrive'
            ? `Enviando ao Google Drive: ${res.filename}`
            : res.via === 'offscreen'
              ? `Download verificado iniciado: ${res.filename}`
              : `Baixando ${res.filename}`
        );
        setTimeout(() => {
          primaryBtn.disabled = false;
          primaryBtn.innerHTML = dlLabel;
        }, 1400);
      } else {
        primaryBtn.disabled = false;
        primaryBtn.innerHTML = dlLabel;
        showToast(res.error || 'Erro ao baixar arquivo.');
      }
    });
    actions.append(primaryBtn);
  }

  const copyUrlBtn = document.createElement('button');
  copyUrlBtn.className = 'btn-secondary';
  copyUrlBtn.textContent = 'URL';
  copyUrlBtn.title = 'Copiar URL';
  copyUrlBtn.addEventListener('click', () => copyText(item.url, 'URL'));

  if (item.source === 'companion_subtitle') {
    actions.append(copyUrlBtn);
  } else {
    const copyCliBtn = document.createElement('button');
    copyCliBtn.className = 'btn-secondary';
    copyCliBtn.textContent = 'CLI';
    copyCliBtn.title = 'Copiar comando FFmpeg (Shift+clique para yt-dlp)';
    copyCliBtn.addEventListener('click', (e) => {
      const cli = buildCliCommands(item);
      if (e.shiftKey) copyText(cli.ytdlp, 'Comando yt-dlp');
      else copyText(cli.ffmpeg, 'Comando FFmpeg');
    });
    actions.append(copyUrlBtn, copyCliBtn);
  }
  card.append(top, actions, inlineVariantsEl);
  return card;
}

function updateGallerySelectionUi() {
  const images = getFilteredGalleryImages();
  const count = images.filter((img) => selectedImageUrls.has(img.url)).length;
  gallerySelectedLabel.textContent = `${count} de ${images.length} selecionadas`;
  const fmtPart = filterFormat !== 'all' ? ` ${filterFormat}` : '';
  btnGalleryDownload.textContent = `Baixar ${count}${fmtPart} (ZIP)`;
  btnGalleryDownload.disabled = count === 0;
  chkGalleryAll.checked = images.length > 0 && count === images.length;
}

function renderGallery() {
  const images = getFilteredGalleryImages();
  mediaListEl.classList.add('hidden');
  popupBatchBarEl.classList.add('hidden');

  if (images.length === 0) {
    galleryPanelEl.classList.add('hidden');
    if (hasAnyActiveFilter()) {
      emptyTitleEl.textContent = 'Nenhuma imagem corresponde aos filtros';
      emptyDescEl.innerHTML = 'Altere a busca por nome/formato acima ou clique em <strong>Limpar filtros</strong>.';
    } else {
      emptyTitleEl.textContent = viewScope === 'all' ? 'Nenhuma imagem nas abas abertas' : 'Nenhuma imagem detectada';
      emptyDescEl.innerHTML = viewScope === 'all'
        ? 'Clique em <strong>Reescanear</strong> acima para buscar galerias em todas as abas abertas.'
        : 'Clique em <strong>Reescanear</strong> para buscar imagens grandes nesta página.';
    }
    emptyStateEl.classList.remove('hidden');
    return;
  }

  emptyStateEl.classList.add('hidden');
  galleryPanelEl.classList.remove('hidden');
  galleryGridEl.innerHTML = '';

  if (!gallerySelectionInitialized) {
    gallerySelectionInitialized = true;
    for (const img of images) selectedImageUrls.add(img.url);
  }

  for (const img of images) {
    const isSel = selectedImageUrls.has(img.url);
    const tile = document.createElement('div');
    tile.className = isSel ? 'gallery-item selected' : 'gallery-item';
    if (img.pageTitle) tile.title = `${img.pageTitle}${img.alt ? ` — ${img.alt}` : ''}`;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = isSel;

    const elImg = document.createElement('img');
    elImg.src = img.url;
    elImg.alt = img.alt || '';
    elImg.loading = 'lazy';

    const dims = document.createElement('span');
    dims.className = 'gallery-dims';
    dims.textContent = `${img.width}×${img.height}`;

    const toggle = () => {
      if (selectedImageUrls.has(img.url)) {
        selectedImageUrls.delete(img.url);
        checkbox.checked = false;
        tile.classList.remove('selected');
      } else {
        selectedImageUrls.add(img.url);
        checkbox.checked = true;
        tile.classList.add('selected');
      }
      updateGallerySelectionUi();
    };

    tile.addEventListener('click', (e) => {
      if (e.target !== checkbox) toggle();
    });
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedImageUrls.add(img.url);
      else selectedImageUrls.delete(img.url);
      tile.classList.toggle('selected', checkbox.checked);
      updateGallerySelectionUi();
    });

    tile.append(elImg, checkbox, dims);
    galleryGridEl.appendChild(tile);
  }

  updateGallerySelectionUi();
}

function getBatchSelectableItems(filteredItems) {
  return (filteredItems || []).filter((i) => i.source !== 'companion_subtitle');
}

function shouldShowBatchBar(filteredItems) {
  const selectable = getBatchSelectableItems(filteredItems);
  if (currentFilter === 'gallery' || selectable.length === 0) return false;
  return viewScope === 'all' || selectable.length >= 2 || hasAnyActiveFilter();
}

function updatePopupBatchBar(filteredItems) {
  const selectable = getBatchSelectableItems(filteredItems);
  if (!shouldShowBatchBar(filteredItems)) {
    popupBatchBarEl.classList.add('hidden');
    return;
  }

  // Keep selection aligned with currently visible selectable filtered items
  const validKeys = new Set(selectable.map(itemSelectionKey));
  for (const k of Array.from(selectedItemKeys)) {
    if (!validKeys.has(k)) selectedItemKeys.delete(k);
  }
  if (!userTouchedSelection) {
    // When user explicitly filters (by name, format, category, host, etc.), select ALL matches!
    // When unfiltered in "Todos", prefer playable videos/streams by default.
    const explicitFilter = hasAnyActiveFilter() || currentFilter !== 'all';
    const playable = selectable.filter((i) => i.category === 'stream' || i.category === 'video');
    const defaults = explicitFilter || playable.length === 0 ? selectable : playable;
    for (const item of defaults) {
      selectedItemKeys.add(itemSelectionKey(item));
    }
  }

  const selCount = selectable.filter((i) => selectedItemKeys.has(itemSelectionKey(i))).length;
  popupBatchBarEl.classList.remove('hidden');
  batchSelectedLabelEl.textContent = `${selCount}/${selectable.length}`;
  chkBatchSelectAll.checked = selectable.length > 0 && selCount === selectable.length;
  chkPopupZip.checked = packAsZip;

  const fmtPart = filterFormat !== 'all' ? ` ${filterFormat}` : '';
  const dest = settings.downloadDestination || 'local';
  const isCloud = dest === 'gdrive' || dest === 'both';
  const iconHtml = isCloud ? ICON_CLOUD : ICON_DL;
  btnPopupBatchDownload.classList.toggle('drive-btn', isCloud);
  btnPopupBatchDownload.innerHTML = iconHtml;
  const labelSpan = document.createElement('span');
  labelSpan.textContent = packAsZip
    ? (fmtPart ? `Baixar ${selCount}${fmtPart} (ZIP)` : `Baixar 1 ZIP (${selCount})`)
    : `Baixar ${selCount}${fmtPart}`;
  btnPopupBatchDownload.appendChild(labelSpan);
  btnPopupBatchDownload.disabled = selCount === 0;
}

function deduplicateItemsByUrl(items) {
  const seen = new Set();
  const out = [];
  for (const item of items || []) {
    if (!item?.url || seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item);
  }
  return out;
}

async function startMultiTabZipDownload(items, zipFilename) {
  const uniqueItems = deduplicateItemsByUrl(items);
  if (uniqueItems.length === 0) {
    showToast('Nenhum item selecionado para empacotar.');
    return;
  }
  const finalZipName =
    zipFilename ||
    buildFilteredZipFilename({
      scope: viewScope,
      pageTitle: tabState.pageTitle || activeTab?.title || '',
      query: filterQuery,
      format: filterFormat,
      host: filterHost,
      isGallery: false
    });
  const res = await sendMessage({
    action: 'START_BATCH_ZIP_DOWNLOAD',
    items: uniqueItems,
    preferredQuality: filterQuality || 'best',
    zipFilename: finalZipName
  });
  if (res.ok) {
    showToast(`Empacotando ${uniqueItems.length} itens em 1 ZIP (${res.filename || finalZipName})!`);
  } else {
    showToast(res.error || 'Falha ao iniciar empacotamento ZIP.');
  }
}

async function startIndividualBatchDownloads(items) {
  const uniqueItems = deduplicateItemsByUrl(items);
  if (uniqueItems.length === 0) {
    showToast('Nenhum item selecionado.');
    return;
  }
  let started = 0;
  let failed = 0;
  for (const item of uniqueItems) {
    const withTab = { ...item, tabId: item.tabId ?? activeTab?.id ?? -1 };
    let res;
    if (withTab.type === 'hls' || withTab.type === 'dash') {
      res = await sendMessage({
        action: 'START_BACKGROUND_DOWNLOAD',
        item: withTab,
        preferredQuality: filterQuality || 'best'
      });
    } else if (withTab.category === 'subtitle') {
      res = await sendMessage({ action: 'DOWNLOAD_SUBTITLE_SRT', item: withTab });
    } else {
      res = await sendMessage({ action: 'DOWNLOAD_DIRECT', item: withTab });
    }
    if (res?.ok) started++;
    else failed++;
    if (uniqueItems.length > 1) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  showToast(
    failed > 0
      ? `${started} downloads iniciados (${failed} falharam).`
      : `${started} downloads iniciados em segundo plano!`
  );
}

function renderAllTabsGrouped(filteredItems, showCheckbox) {
  const byTabId = new Map();
  for (const item of filteredItems) {
    const tid = item.tabId ?? -1;
    if (!byTabId.has(tid)) byTabId.set(tid, []);
    byTabId.get(tid).push(item);
  }

  const tabMetaMap = new Map((allTabsSnapshot.tabs || []).map((t) => [t.tabId, t]));

  for (const [tid, groupItems] of byTabId) {
    const tabMeta = tabMetaMap.get(tid) || {
      tabId: tid,
      title: groupItems[0]?.tabTitle || groupItems[0]?.pageTitle || 'Aba',
      url: groupItems[0]?.tabUrl || groupItems[0]?.pageUrl || '',
      favIconUrl: groupItems[0]?.tabFavIconUrl || '',
      active: tid === activeTab?.id
    };

    const groupEl = document.createElement('section');
    groupEl.className = 'tab-group';

    const header = document.createElement('div');
    header.className = 'tab-group-header';

    const left = document.createElement('div');
    left.className = 'tab-group-left';

    if (tabMeta.favIconUrl && /^https?:|^data:/i.test(tabMeta.favIconUrl)) {
      const fav = document.createElement('img');
      fav.className = 'tab-favicon';
      fav.src = tabMeta.favIconUrl;
      fav.alt = '';
      fav.addEventListener('error', () => fav.remove());
      left.appendChild(fav);
    }

    const title = document.createElement('span');
    title.className = 'tab-group-title';
    title.textContent = tabMeta.title || tabMeta.url || 'Aba';
    title.title = `${tabMeta.title}\n${tabMeta.url}`;
    left.appendChild(title);

    if (tabMeta.active) {
      const tag = document.createElement('span');
      tag.className = 'tab-active-tag';
      tag.textContent = 'Atual';
      left.appendChild(tag);
    }

    const right = document.createElement('div');
    right.className = 'tab-group-actions';

    const countBadge = document.createElement('span');
    countBadge.className = 'tab-group-count';
    countBadge.textContent = String(groupItems.length);
    right.appendChild(countBadge);

    if (groupItems.length >= 2) {
      const tabZipBtn = document.createElement('button');
      tabZipBtn.className = 'bg-mini-btn';
      tabZipBtn.textContent = 'ZIP';
      tabZipBtn.title = `Baixar todos os ${groupItems.length} itens desta aba em 1 ZIP`;
      tabZipBtn.addEventListener('click', () => {
        startMultiTabZipDownload(
          groupItems,
          buildFilteredZipFilename({
            scope: 'current',
            pageTitle: tabMeta.title || 'aba',
            format: filterFormat
          })
        );
      });
      right.appendChild(tabZipBtn);
    }

    if (Number.isInteger(tid) && tid >= 0 && !tabMeta.active) {
      const focusBtn = document.createElement('button');
      focusBtn.className = 'bg-mini-btn';
      focusBtn.textContent = '↗';
      focusBtn.title = 'Ir para esta aba';
      focusBtn.addEventListener('click', async () => {
        await sendMessage({ action: 'FOCUS_TAB', tabId: tid });
        window.close();
      });
      right.appendChild(focusBtn);
    }

    header.append(left, right);
    groupEl.appendChild(header);

    for (const item of groupItems) {
      groupEl.appendChild(createMediaCard(item, { showCheckbox, showTabTag: false }));
    }

    mediaListEl.appendChild(groupEl);
  }
}

function render() {
  renderBgDownloads();
  updateScopeUi();
  updateCounts();
  renderContextBanner();
  renderMsePanel();
  const companionVisible = renderCompanionPanel();

  if (currentFilter === 'gallery') {
    renderGallery();
    return;
  }

  galleryPanelEl.classList.add('hidden');
  mediaListEl.classList.remove('hidden');

  const filtered = getFilteredMediaItems();
  const showCheckbox = shouldShowBatchBar(filtered);
  updatePopupBatchBar(filtered);

  mediaListEl.innerHTML = '';
  if (filtered.length === 0) {
    if (companionVisible) {
      emptyStateEl.classList.add('hidden');
      btnEmptySwitchAll?.classList.add('hidden');
      btnEmptyCompanion?.classList.add('hidden');
      return;
    }
    const tabUrl = getActiveTabUrl();
    const canProbeNonYt =
      viewScope === 'current' &&
      /^https?:\/\//i.test(tabUrl) &&
      !isYouTubeUrl(tabUrl) &&
      isCompanionReady();
    const otherTabsCount = viewScope === 'current' ? (allTabsSnapshot.totalItems || 0) : 0;
    btnEmptySwitchAll?.classList.toggle('hidden', otherTabsCount === 0 || hasAnyActiveFilter());
    btnEmptyCompanion?.classList.toggle('hidden', !canProbeNonYt || hasAnyActiveFilter());
    if (btnEmptySwitchAll && otherTabsCount > 0) {
      btnEmptySwitchAll.textContent = `Ver ${otherTabsCount} mídias nas outras abas`;
    }

    if (hasAnyActiveFilter()) {
      emptyTitleEl.textContent = 'Nenhuma mídia corresponde aos filtros';
      emptyDescEl.innerHTML = 'Altere a busca por nome/formato acima ou clique em <strong>Limpar filtros</strong>.';
    } else if (viewScope === 'all') {
      emptyTitleEl.textContent = 'Nenhuma mídia encontrada nas abas abertas';
      emptyDescEl.innerHTML = 'Clique em <strong>Acordar</strong> acima para despertar players em segundo plano, ou dê <strong>play</strong> em um vídeo.';
    } else {
      emptyTitleEl.textContent = 'Nenhuma mídia detectada ainda';
      emptyDescEl.innerHTML = 'Dê <strong>play</strong> no vídeo da página ou clique em reescanear. Você também pode alternar para <strong>Todas as abas</strong> acima ou abrir <strong>Lote</strong>.';
    }
    emptyStateEl.classList.remove('hidden');
  } else {
    emptyStateEl.classList.add('hidden');
    btnEmptySwitchAll?.classList.add('hidden');
    btnEmptyCompanion?.classList.add('hidden');
    if (viewScope === 'all' && filterSort === 'default') {
      renderAllTabsGrouped(filtered, showCheckbox);
    } else {
      const showTabTag = viewScope === 'all';
      for (const item of filtered) {
        mediaListEl.appendChild(createMediaCard(item, {
          showCheckbox: showCheckbox && item.source !== 'companion_subtitle',
          showTabTag
        }));
      }
    }
  }
}

function syncGdriveUi() {
  const dest = settings.downloadDestination || gdriveStatus.destination || 'local';
  const isDriveActive = dest === 'gdrive' || dest === 'both';

  btnGdrive.innerHTML = isDriveActive
    ? `${ICON_CLOUD}<span>${dest === 'both' ? 'Ambos' : 'Drive'}</span>`
    : `${ICON_PC}<span>PC</span>`;
  btnGdrive.classList.toggle('drive-active', isDriveActive);

  gdriveBadgeEl.textContent = gdriveStatus.connected ? 'Conectado' : 'Desconectado';
  gdriveBadgeEl.classList.toggle('connected', Boolean(gdriveStatus.connected));

  for (const btn of gdriveDestSegEl.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.dest === dest);
  }

  gdriveAccountRowEl.classList.toggle('hidden', !gdriveStatus.connected);
  if (gdriveStatus.connected) {
    gdriveAccountEmailEl.textContent = gdriveStatus.email || 'Conta Google conectada';
    if (/^https?:\/\//i.test(gdriveStatus.folderUrl || '')) {
      gdriveFolderLinkEl.href = gdriveStatus.folderUrl;
      gdriveFolderLinkEl.classList.remove('hidden');
    } else {
      gdriveFolderLinkEl.classList.add('hidden');
    }
  }

  if (document.activeElement !== gdriveClientIdInput) {
    gdriveClientIdInput.value = settings.gdriveClientId || gdriveStatus.clientId || '';
  }
  if (document.activeElement !== gdriveFolderInput) {
    gdriveFolderInput.value = settings.gdriveFolderId || settings.gdriveFolderName || gdriveStatus.folderName || 'OpenVDH';
  }
  if (gdriveStatus.redirectUri) {
    gdriveRedirectUriInput.value = gdriveStatus.redirectUri;
  }

  btnGdriveConnect.textContent = gdriveStatus.connected ? 'Reconectar conta' : 'Conectar Google Drive';
  btnGdriveTest.classList.toggle('hidden', !gdriveStatus.connected);
  btnGdriveDisconnect.classList.toggle('hidden', !gdriveStatus.connected);
}

async function refreshGdriveStatus() {
  const res = await sendMessage({ action: 'GDRIVE_GET_STATUS' });
  if (res?.ok) {
    gdriveStatus = {
      ...gdriveStatus,
      connected: Boolean(res.connected),
      email: res.email || '',
      redirectUri: res.redirectUri || '',
      clientId: res.clientId || '',
      folderName: res.folderName || 'OpenVDH',
      folderId: res.folderId || '',
      destination: res.destination || 'local',
      folderUrl: res.folderId ? `https://drive.google.com/drive/folders/${res.folderId}` : gdriveStatus.folderUrl
    };
    syncGdriveUi();
  }
}

function syncSettingsUi() {
  setRemux.checked = settings.autoRemuxMp4 !== false;
  setMerge.checked = settings.autoMergeAudio !== false;
  setThreads.value = String(settings.defaultThreads || 5);
  setTemplate.value = settings.filenameTemplate || '{title} - {quality}';
  syncGdriveUi();
}

async function persistSettingsFromUi() {
  const res = await sendMessage({
    action: 'SAVE_SETTINGS',
    settings: {
      autoRemuxMp4: setRemux.checked,
      autoMergeAudio: setMerge.checked,
      defaultThreads: Number(setThreads.value) || 5,
      filenameTemplate: setTemplate.value.trim() || '{title} - {quality}'
    }
  });
  if (res.ok && res.settings) {
    settings = res.settings;
    showToast('Preferências salvas.');
  }
}

async function probeCurrentTabWithCompanion(tabUrl, { probeUrl = tabUrl, kind = 'generic', forceRefresh = false } = {}) {
  if (!tabUrl || !isCompanionReady()) return;
  const seq = ++companionProbeSeq;
  companionProbeState = { url: tabUrl, probeUrl, kind, loading: true, error: '', data: null };
  render();

  const res =
    kind === 'playlist'
      ? await sendMessage({ action: 'COMPANION_PROBE_PLAYLIST', url: probeUrl, forceRefresh })
      : await sendMessage({ action: 'COMPANION_PROBE', url: probeUrl, forceRefresh });

  if (seq !== companionProbeSeq) return;
  if (res?.ok && res.data) {
    companionProbeState = { url: tabUrl, probeUrl, kind, loading: false, error: '', data: res.data };
  } else {
    companionProbeState = {
      url: tabUrl,
      probeUrl,
      kind,
      loading: false,
      error: res?.error || 'Falha ao analisar URL no Companion.',
      data: null
    };
  }
  render();
}

async function maybeAutoProbeCurrentTab({ forceRefresh = false } = {}) {
  if (viewScope !== 'current' || !isCompanionReady()) return false;
  const tabUrl = getActiveTabUrl();
  const parsed = parseYouTubeUrl(tabUrl);
  if (!parsed.isYouTube) return false;
  if (parsed.kind === 'other') return false;
  if (parsed.kind === 'playlist' && (parsed.isPrivateList || parsed.isMix)) return false;
  const probeUrl = parsed.kind === 'playlist' ? parsed.playlistUrl : (parsed.canonicalUrl || tabUrl);
  const kind = parsed.kind === 'playlist' ? 'playlist' : 'video';
  if (
    !forceRefresh &&
    companionProbeState.url === tabUrl &&
    companionProbeState.probeUrl === probeUrl &&
    (companionProbeState.loading || companionProbeState.data)
  ) {
    return false;
  }
  await probeCurrentTabWithCompanion(tabUrl, { probeUrl, kind, forceRefresh });
  return true;
}

async function checkCompanion(showNotice = false, { autoProbe = true } = {}) {
  companionStatusEl.textContent = 'Companion App: verificando...';
  const res = await sendMessage({ action: 'COMPANION_PING' });
  companionChecked = true;
  companionInfo = {
    ...(res || {}),
    installed: Boolean(res?.installed),
    ytdlp: { ...(res?.ytdlp || {}), installed: Boolean(res?.ytdlp?.installed) },
    ffmpeg: { ...(res?.ffmpeg || {}), installed: Boolean(res?.ffmpeg?.installed) }
  };

  if (companionInfo.installed) {
    const parts = [];
    if (companionInfo.ytdlp.installed) {
      parts.push(`yt-dlp${companionInfo.ytdlp.version ? ` ${companionInfo.ytdlp.version}` : ''}`);
    } else {
      parts.push('yt-dlp ausente');
    }
    if (companionInfo.ffmpeg.installed) {
      parts.push(`ffmpeg${companionInfo.ffmpeg.version ? ` ${companionInfo.ffmpeg.version}` : ''}`);
    }
    const verLabel = companionInfo.version ? ` v${companionInfo.version}` : '';
    companionStatusEl.textContent = `Companion${verLabel}: ${parts.join(' · ')}`;
    if (showNotice) {
      showToast(companionInfo.ytdlp.installed ? 'Companion App conectado!' : 'Host conectado, mas yt-dlp não foi encontrado.');
    }
    if (autoProbe && isCompanionReady() && viewScope === 'current') {
      const startedProbe = await maybeAutoProbeCurrentTab();
      if (startedProbe) return;
    }
  } else {
    companionStatusEl.textContent = 'Companion App: opcional (não instalado)';
    if (showNotice) showToast('Companion App não encontrado. Siga o cartão de configuração.');
  }
  render();
}

async function loadAllTabsMedia({ deepScan = false, wakePlayers = false } = {}) {
  if (deepScan || wakePlayers) {
    btnScan.classList.add('spinning');
  }
  const res = await sendMessage(
    deepScan || wakePlayers
      ? { action: 'SCAN_ALL_OPEN_TABS', wakePlayers }
      : { action: 'GET_ALL_TABS_MEDIA' }
  );
  if (deepScan || wakePlayers) {
    btnScan.classList.remove('spinning');
  }

  if (res.ok) {
    const prevCurSig = `${(tabState.items || []).map((i) => `${i.id}:${i.size || 0}`).join('|')}#${(tabState.images || []).length}`;
    allTabsSnapshot = {
      tabs: res.tabs || [],
      totalTabs: res.totalTabs || 0,
      tabsWithMedia: res.tabsWithMedia || 0,
      totalItems: res.totalItems || 0,
      totalImages: res.totalImages || 0
    };
    // Keep active tabState in sync too
    if (activeTab?.id !== undefined) {
      const curGroup = allTabsSnapshot.tabs.find((t) => t.tabId === activeTab.id);
      if (curGroup) {
        tabState = {
          ...tabState,
          items: curGroup.items || [],
          images: curGroup.images || [],
          pageTitle: curGroup.title || tabState.pageTitle,
          tabUrl: curGroup.url || tabState.tabUrl
        };
      }
    }
    const nextCurSig = `${(tabState.items || []).map((i) => `${i.id}:${i.size || 0}`).join('|')}#${(tabState.images || []).length}`;
    if (res.bgDownloads) bgDownloads = res.bgDownloads;
    if (res.settings) {
      settings = res.settings;
      syncSettingsUi();
    }
    if (viewScope === 'current' && !deepScan && prevCurSig === nextCurSig) {
      updateScopeUi();
      if (res.bgDownloads) renderBgDownloads();
    } else {
      render();
    }
  }
  return res;
}

async function checkSwFreshness() {
  if (!chrome?.runtime?.sendMessage) return;
  const res = await sendMessage({ action: 'PING_SW' });
  const fresh =
    res.ok &&
    Array.isArray(res.capabilities) &&
    res.capabilities.includes('GET_ALL_TABS_MEDIA') &&
    res.capabilities.includes('SCAN_ALL_OPEN_TABS') &&
    res.capabilities.includes('GOOGLE_DRIVE') &&
    res.capabilities.includes('COMPANION_V31');
  swStaleBanner.classList.toggle('hidden', fresh);
}

async function loadTabMedia(runDeepScan = false) {
  if (!activeTab?.id) return;

  if (runDeepScan) {
    btnScan.classList.add('spinning');
    const res = await sendMessage({ action: 'SCAN_TAB_DOM', tabId: activeTab.id });
    btnScan.classList.remove('spinning');
    if (res.ok && res.state) {
      tabState = res.state;
      if (res.bgDownloads) bgDownloads = res.bgDownloads;
      if (res.settings) {
        settings = res.settings;
        syncSettingsUi();
      }
      render();
      return;
    }
  }

  const res = await sendMessage({ action: 'GET_TAB_MEDIA', tabId: activeTab.id });
  if (res.ok && res.state) {
    tabState = res.state;
    if (res.bgDownloads) bgDownloads = res.bgDownloads;
    if (res.settings) {
      settings = res.settings;
      syncSettingsUi();
    }
  }
  render();
}

async function openBatchPage() {
  const url = chrome.runtime.getURL('batch/batch.html');
  await chrome.tabs.create({ url });
  window.close();
}

// ---------- Events ----------

btnReloadExt.addEventListener('click', () => {
  if (chrome?.runtime?.reload) chrome.runtime.reload();
});

scopeBarEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('.scope-btn');
  if (!btn) return;
  const nextScope = btn.dataset.scope === 'all' ? 'all' : 'current';
  if (nextScope === viewScope) return;
  viewScope = nextScope;
  filterTabId = 'all';
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  try {
    await chrome.storage.local.set({ popup_scope: viewScope });
  } catch {
    // ignore
  }
  render();
  if (viewScope === 'all') {
    await loadAllTabsMedia({ deepScan: true, wakePlayers: false });
  } else {
    await maybeAutoProbeCurrentTab();
  }
});

popupSearchEl.addEventListener('input', () => {
  filterQuery = popupSearchEl.value;
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  render();
});

popupFormatSelectEl.addEventListener('change', () => {
  filterFormat = popupFormatSelectEl.value || 'all';
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  render();
});

btnToggleAdvFilters.addEventListener('click', () => {
  advFiltersDrawerEl.classList.toggle('hidden');
  rebuildFilterControls();
});

popupTabSelectEl.addEventListener('change', () => {
  filterTabId = popupTabSelectEl.value || 'all';
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  render();
});

popupHostSelectEl.addEventListener('change', () => {
  filterHost = popupHostSelectEl.value || 'all';
  userTouchedSelection = false;
  selectedItemKeys.clear();
  selectedImageUrls.clear();
  render();
});

popupMinSizeEl.addEventListener('change', () => {
  filterMinBytes = Number(popupMinSizeEl.value) || 0;
  userTouchedSelection = false;
  selectedItemKeys.clear();
  render();
});

popupSortEl.addEventListener('change', () => {
  filterSort = popupSortEl.value || 'default';
  render();
});

popupQualityEl.addEventListener('change', () => {
  filterQuality = popupQualityEl.value || 'best';
});

btnResetFilters.addEventListener('click', resetAllFilters);
btnClearActiveFilters.addEventListener('click', resetAllFilters);

btnWakeAllTabs.addEventListener('click', async () => {
  btnWakeAllTabs.disabled = true;
  btnWakeAllTabs.innerHTML = `${ICON_WAKE}<span>Acordando...</span>`;
  const res = await loadAllTabsMedia({ deepScan: true, wakePlayers: true });
  btnWakeAllTabs.disabled = false;
  btnWakeAllTabs.innerHTML = `${ICON_WAKE}<span>Acordar</span>`;
  if (res.ok) {
    showToast(`${res.totalItems || 0} mídias detectadas em ${res.tabsWithMedia || 0} abas!`);
  } else {
    showToast(res.error || 'Erro ao acordar players.');
  }
});

btnEmptySwitchAll?.addEventListener('click', () => {
  scopeBarEl.querySelector('.scope-btn[data-scope="all"]')?.click();
});

const triggerOnDemandCompanionProbe = async () => {
  const tabUrl = getActiveTabUrl();
  if (!/^https?:\/\//i.test(tabUrl)) return;
  if (!isCompanionReady()) {
    await checkCompanion(true);
    if (!isCompanionReady()) return;
  }
  if (!isCompanionFilterAllowed()) {
    currentFilter = 'all';
    for (const pill of filtersEl.querySelectorAll('.filter-pill')) {
      pill.classList.toggle('active', pill.dataset.filter === 'all');
    }
  }
  const parsed = parseYouTubeUrl(tabUrl);
  const kind = parsed.isYouTube && parsed.kind === 'playlist' ? 'playlist' : (parsed.isYouTube ? 'video' : 'generic');
  const probeUrl = parsed.isYouTube && parsed.kind === 'playlist' ? parsed.playlistUrl : (parsed.canonicalUrl || tabUrl);
  await probeCurrentTabWithCompanion(tabUrl, { probeUrl, kind, forceRefresh: false });
};

btnCompanionProbe?.addEventListener('click', triggerOnDemandCompanionProbe);
btnEmptyCompanion?.addEventListener('click', triggerOnDemandCompanionProbe);

chkBatchSelectAll.addEventListener('change', () => {
  userTouchedSelection = true;
  const selectable = getBatchSelectableItems(getFilteredMediaItems());
  for (const item of selectable) {
    const k = itemSelectionKey(item);
    if (chkBatchSelectAll.checked) selectedItemKeys.add(k);
    else selectedItemKeys.delete(k);
  }
  render();
});

chkPopupZip.addEventListener('change', () => {
  packAsZip = chkPopupZip.checked;
  updatePopupBatchBar(getFilteredMediaItems());
});

btnPopupBatchDownload.addEventListener('click', async () => {
  const selectable = getBatchSelectableItems(getFilteredMediaItems());
  const chosen = selectable.filter((i) => selectedItemKeys.has(itemSelectionKey(i)));
  btnPopupBatchDownload.disabled = true;
  if (packAsZip) {
    await startMultiTabZipDownload(chosen);
  } else {
    await startIndividualBatchDownloads(chosen);
  }
  btnPopupBatchDownload.disabled = false;
});

filtersEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-pill');
  if (!btn) return;
  const prevIsGallery = currentFilter === 'gallery';
  currentFilter = btn.dataset.filter || 'all';
  const nextIsGallery = currentFilter === 'gallery';
  if (prevIsGallery !== nextIsGallery) {
    filterFormat = 'all';
    selectedImageUrls.clear();
  }
  userTouchedSelection = false;
  selectedItemKeys.clear();
  for (const pill of filtersEl.querySelectorAll('.filter-pill')) {
    pill.classList.toggle('active', pill === btn);
  }
  render();
});

btnBatch.addEventListener('click', openBatchPage);
btnBatchFooter.addEventListener('click', openBatchPage);

btnScan.addEventListener('click', async () => {
  if (viewScope === 'all') {
    const res = await loadAllTabsMedia({ deepScan: true, wakePlayers: false });
    showToast(res.ok ? `Todas as abas reescaneadas (${res.totalItems || 0} mídias)!` : 'Erro ao reescanear abas.');
  } else {
    await loadTabMedia(true);
    await loadAllTabsMedia({ deepScan: false });
    const tabUrl = getActiveTabUrl();
    if (isYouTubeUrl(tabUrl)) {
      if (isCompanionReady()) {
        await maybeAutoProbeCurrentTab({ forceRefresh: true });
      } else {
        await checkCompanion(false);
      }
    } else if (companionProbeState.url === tabUrl && isCompanionReady()) {
      await probeCurrentTabWithCompanion(tabUrl, { probeUrl: tabUrl, kind: 'generic', forceRefresh: true });
    }
    showToast('Página reescaneada!');
  }
});

btnGdrive.addEventListener('click', () => {
  settingsDrawer.classList.add('hidden');
  btnSettings.classList.remove('active');
  const hidden = gdriveDrawer.classList.toggle('hidden');
  if (!hidden) refreshGdriveStatus();
});

btnCloseGdrive.addEventListener('click', () => {
  gdriveDrawer.classList.add('hidden');
});

gdriveDestSegEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  const dest = btn.dataset.dest || 'local';
  if ((dest === 'gdrive' || dest === 'both') && !gdriveStatus.connected) {
    showToast('Conecte sua conta Google Drive abaixo para enviar direto para a nuvem.');
    return;
  }
  const res = await sendMessage({
    action: 'SAVE_SETTINGS',
    settings: { downloadDestination: dest }
  });
  if (res.ok && res.settings) {
    settings = res.settings;
    gdriveStatus.destination = dest;
    syncGdriveUi();
    render();
    const labels = {
      local: 'Destino alterado: Computador (Downloads).',
      gdrive: 'Destino alterado: ☁️ Direto para Google Drive!',
      both: 'Destino alterado: 💻 Computador + ☁️ Google Drive!'
    };
    showToast(labels[dest] || 'Destino atualizado.');
  }
});

async function persistGdriveFields() {
  const rawFolder = gdriveFolderInput.value.trim() || 'OpenVDH';
  const extractedId = extractDriveFolderId(rawFolder);
  const res = await sendMessage({
    action: 'SAVE_SETTINGS',
    settings: {
      gdriveClientId: gdriveClientIdInput.value.trim(),
      gdriveFolderName: extractedId ? (settings.gdriveFolderName || 'OpenVDH') : rawFolder,
      gdriveFolderId: extractedId
    }
  });
  if (res.ok && res.settings) {
    settings = res.settings;
    gdriveStatus.folderId = extractedId;
    gdriveStatus.folderName = settings.gdriveFolderName || 'OpenVDH';
    gdriveStatus.folderUrl = extractedId ? `https://drive.google.com/drive/folders/${extractedId}` : '';
  }
}

gdriveClientIdInput.addEventListener('change', persistGdriveFields);
gdriveFolderInput.addEventListener('change', persistGdriveFields);

btnCopyRedirectUri.addEventListener('click', () => {
  copyText(gdriveRedirectUriInput.value, 'Redirect URI');
});

btnGdriveConnect.addEventListener('click', async () => {
  const clientId = gdriveClientIdInput.value.trim();
  if (!clientId) {
    showToast('Cole seu Google OAuth Client ID antes de conectar.');
    gdriveClientIdInput.focus();
    return;
  }
  btnGdriveConnect.disabled = true;
  btnGdriveConnect.textContent = 'Conectando...';
  const res = await sendMessage({
    action: 'GDRIVE_CONNECT',
    clientId,
    folderName: gdriveFolderInput.value.trim() || 'OpenVDH'
  });
  btnGdriveConnect.disabled = false;
  if (res.ok) {
    gdriveStatus = {
      ...gdriveStatus,
      connected: true,
      email: res.email || '',
      folderId: res.folderId || '',
      folderUrl: res.folderUrl || ''
    };
    // Automatically switch destination to Google Drive on first connect for instant magic!
    const saved = await sendMessage({
      action: 'SAVE_SETTINGS',
      settings: { downloadDestination: 'gdrive' }
    });
    if (saved.ok && saved.settings) settings = saved.settings;
    syncGdriveUi();
    render();
    showToast(`Google Drive conectado (${res.email || 'OK'})! Destino: ☁️ Drive.`);
  } else {
    syncGdriveUi();
    showToast(res.error || 'Falha ao conectar Google Drive.');
  }
});

btnGdriveTest.addEventListener('click', async () => {
  await persistGdriveFields();
  btnGdriveTest.disabled = true;
  btnGdriveTest.textContent = 'Testando...';
  const res = await sendMessage({ action: 'GDRIVE_TEST' });
  btnGdriveTest.disabled = false;
  btnGdriveTest.textContent = 'Testar';
  if (res.ok) {
    gdriveStatus.folderUrl = res.folderUrl || gdriveStatus.folderUrl;
    syncGdriveUi();
    showToast(`Conexão OK (${res.email || 'Drive pronto'})!`);
  } else {
    showToast(res.error || 'Erro ao testar Google Drive.');
  }
});

btnGdriveDisconnect.addEventListener('click', async () => {
  await sendMessage({ action: 'GDRIVE_DISCONNECT' });
  gdriveStatus.connected = false;
  gdriveStatus.email = '';
  gdriveStatus.folderUrl = '';
  settings.downloadDestination = 'local';
  syncGdriveUi();
  render();
  showToast('Google Drive desconectado. Destino voltou para Computador.');
});

btnSettings.addEventListener('click', () => {
  gdriveDrawer.classList.add('hidden');
  const hidden = settingsDrawer.classList.toggle('hidden');
  btnSettings.classList.toggle('active', !hidden);
  if (!hidden) checkCompanion(false);
});

btnCloseSettings.addEventListener('click', () => {
  settingsDrawer.classList.add('hidden');
  btnSettings.classList.remove('active');
});

[setRemux, setMerge, setThreads].forEach((el) =>
  el.addEventListener('change', persistSettingsFromUi)
);
setTemplate.addEventListener('change', persistSettingsFromUi);
btnPingCompanion.addEventListener('click', () => checkCompanion(true));

btnClearDoneBg.addEventListener('click', () => {
  sendMessage({ action: 'CONTROL_BG_DOWNLOAD', command: 'clear_done' });
});

btnClear.addEventListener('click', async () => {
  if (viewScope === 'all') {
    await sendMessage({ action: 'CLEAR_ALL_TABS_MEDIA' });
    tabState.items = [];
    tabState.images = [];
    allTabsSnapshot.tabs = (allTabsSnapshot.tabs || []).map((t) => ({
      ...t,
      items: [],
      images: [],
      mediaCount: 0,
      imageCount: 0,
      playableCount: 0
    }));
    allTabsSnapshot.totalItems = 0;
    allTabsSnapshot.totalImages = 0;
    allTabsSnapshot.tabsWithMedia = 0;
    selectedItemKeys.clear();
    selectedImageUrls.clear();
    inspectedVariantsCache.clear();
    resetCompanionProbeState();
    render();
    showToast('Listas de todas as abas limpas.');
    return;
  }

  if (!activeTab?.id) return;
  await sendMessage({ action: 'CLEAR_TAB_MEDIA', tabId: activeTab.id });
  tabState.items = [];
  tabState.images = [];
  selectedImageUrls.clear();
  inspectedVariantsCache.clear();
  resetCompanionProbeState();
  await loadAllTabsMedia({ deepScan: false });
  showToast('Lista limpa.');
});

btnManualStream.addEventListener('click', async () => {
  const url = chrome.runtime.getURL('downloader/downloader.html');
  await chrome.tabs.create({ url });
  window.close();
});

btnToggleMsePanel.addEventListener('click', () => {
  forceShowMsePanel = !forceShowMsePanel;
  renderMsePanel();
});

chkMseCapture.addEventListener('change', async () => {
  if (!activeTab?.id) return;
  const enabled = chkMseCapture.checked;
  await sendMessage({ action: 'MSE_CONTROL', tabId: activeTab.id, command: 'toggle', enabled });
  showToast(enabled ? 'Captura MSE ativada! Dê play ou recarregue o vídeo.' : 'Captura MSE pausada.');
});

btnMseClear.addEventListener('click', async () => {
  if (!activeTab?.id) return;
  await sendMessage({ action: 'MSE_CONTROL', tabId: activeTab.id, command: 'clear' });
  showToast('Buffer MSE limpo.');
});

btnMseExport.addEventListener('click', async () => {
  if (!activeTab?.id) return;
  btnMseExport.disabled = true;
  btnMseExport.textContent = 'Muxando MP4...';
  const res = await sendMessage({ action: 'MSE_CONTROL', tabId: activeTab.id, command: 'export' });
  btnMseExport.disabled = false;
  btnMseExport.textContent = 'Salvar MP4 (Mux)';
  if (res.ok) {
    showToast(res.warning || `Exportado: ${res.filename || 'video-mse.mp4'}`);
  } else {
    showToast(res.error || 'Erro ao exportar buffer MSE.');
  }
});

chkGalleryAll.addEventListener('change', () => {
  gallerySelectionInitialized = true;
  const images = getFilteredGalleryImages();
  selectedImageUrls.clear();
  if (chkGalleryAll.checked) {
    for (const img of images) selectedImageUrls.add(img.url);
  }
  renderGallery();
});

btnGalleryDownload.addEventListener('click', async () => {
  const chosen = getFilteredGalleryImages().filter((img) => selectedImageUrls.has(img.url));
  if (chosen.length === 0) return;
  btnGalleryDownload.disabled = true;
  const zipFilename = buildFilteredZipFilename({
    scope: viewScope,
    pageTitle: tabState.pageTitle || activeTab?.title || 'galeria',
    query: filterQuery,
    format: filterFormat,
    host: filterHost,
    isGallery: true
  });
  const res = await sendMessage({
    action: 'DOWNLOAD_GALLERY_BATCH',
    images: chosen,
    pageTitle: viewScope === 'all' ? 'Abas_Abertas' : (tabState.pageTitle || activeTab?.title || 'galeria'),
    zipFilename,
    referer: activeTab?.url || ''
  });
  btnGalleryDownload.disabled = false;
  showToast(res.ok ? `Empacotando galeria em 1 ZIP (${res.filename || zipFilename})...` : (res.error || 'Erro na galeria.'));
});

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'session') return;
    let tabChanged = false;
    let bgChanged = false;
    let anyTabMediaChanged = false;

    for (const key of Object.keys(changes)) {
      if (key.startsWith('tab_media_')) {
        anyTabMediaChanged = true;
      }
    }

    if (activeTab?.id) {
      const key = `tab_media_${activeTab.id}`;
      if (changes[key]?.newValue) {
        tabState = changes[key].newValue;
        tabChanged = true;
      }
    }
    if (changes.bg_downloads?.newValue) {
      bgDownloads = changes.bg_downloads.newValue;
      bgChanged = true;
    }
    if (tabChanged) render();
    else if (bgChanged) renderBgDownloads();

    // Debounced live refresh of All-Tabs counts & grouped list whenever any tab captures media
    if (anyTabMediaChanged) {
      clearTimeout(allTabsRefreshTimer);
      allTabsRefreshTimer = setTimeout(() => {
        loadAllTabsMedia({ deepScan: false });
      }, 150);
    }
  });
}

// ---------- Init ----------

async function init() {
  initTheme(btnTheme);

  if (!chrome?.tabs?.query) {
    syncSettingsUi();
    render();
    return;
  }

  checkSwFreshness();

  try {
    const saved = await chrome.storage.local.get('popup_scope');
    if (saved?.popup_scope === 'all' || saved?.popup_scope === 'current') {
      viewScope = saved.popup_scope;
    }
  } catch {
    // ignore
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;

  // Run Companion ping/probe in parallel without blocking DOM/gallery scan
  checkCompanion(false);

  // Instant cached load of active tab, all-open-tabs count, and Google Drive status
  await Promise.all([
    loadTabMedia(false),
    loadAllTabsMedia({ deepScan: false }),
    refreshGdriveStatus()
  ]);

  // Background deep scan for the active scope
  if (viewScope === 'all') {
    await loadAllTabsMedia({ deepScan: true, wakePlayers: false });
  } else {
    await loadTabMedia(true);
    await loadAllTabsMedia({ deepScan: false });
  }
}

init();
