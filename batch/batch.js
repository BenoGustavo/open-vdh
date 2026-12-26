// batch/batch.js
// Multi-Page Media Scanner (HTML + recursive player iframes + Deep Tab Player Awakener + All Open Tabs)
// & Format-Filtered Batch Downloader.

import {
  extractMediaFromHtml,
  parseUrlBatchInput
} from '../shared/page-crawler.js';
import {
  classifyMedia,
  buildSuggestedFilename,
  sanitizeFilename,
  formatBytes,
  formatDuration,
  buildCliCommands,
  getHostname
} from '../shared/media-utils.js';
import { parseYouTubeUrl, isYouTubeUrl } from '../shared/youtube-utils.js';
import { initTheme } from '../shared/theme.js';

initTheme(document.getElementById('btn-theme'));

const swStaleBanner = document.getElementById('sw-stale-banner');
const btnReloadExt = document.getElementById('btn-reload-ext');

const inputUrls = document.getElementById('input-urls');
const btnCollectOpenTabs = document.getElementById('btn-collect-open-tabs');
const btnImportTabs = document.getElementById('btn-import-tabs');
const btnClearUrls = document.getElementById('btn-clear-urls');
const selectScanMode = document.getElementById('select-scan-mode');
const chkIncludeImages = document.getElementById('chk-include-images');
const btnScan = document.getElementById('btn-scan');
const btnStopScan = document.getElementById('btn-stop-scan');

const scanProgressEl = document.getElementById('scan-progress');
const scanStatusEl = document.getElementById('scan-status');
const scanCountEl = document.getElementById('scan-count');
const scanBarEl = document.getElementById('scan-bar');

const resultsSection = document.getElementById('results-section');
const totalFoundBadge = document.getElementById('total-found-badge');
const catTabsEl = document.getElementById('cat-tabs');
const selectFormat = document.getElementById('select-format');
const selectPage = document.getElementById('select-page');
const inputSearch = document.getElementById('input-search');
const formatChipsEl = document.getElementById('format-chips');

const btnSelectFiltered = document.getElementById('btn-select-filtered');
const btnDeselectFiltered = document.getElementById('btn-deselect-filtered');
const selectedSummaryEl = document.getElementById('selected-summary');
const selectDestination = document.getElementById('select-destination');
const chkPackZip = document.getElementById('chk-pack-zip');
const selectQuality = document.getElementById('select-quality');
const inputSubfolder = document.getElementById('input-subfolder');
const btnBatchDownload = document.getElementById('btn-batch-download');
const btnBatchStop = document.getElementById('btn-batch-stop');
const btnCopyUrls = document.getElementById('btn-copy-urls');
const btnCopyYtdlp = document.getElementById('btn-copy-ytdlp');

const batchProgressEl = document.getElementById('batch-progress');
const batchStatusEl = document.getElementById('batch-status');
const batchCountEl = document.getElementById('batch-count');
const batchBarEl = document.getElementById('batch-bar');

const itemsListEl = document.getElementById('items-list');
const noMatchEl = document.getElementById('no-match');
const logSection = document.getElementById('log-section');
const pageLogEl = document.getElementById('page-log');
const toastEl = document.getElementById('toast');

let allItems = [];
let scannedPages = []; // [{ url, title, count, videoCount, method, error }]
let selectedIds = new Set();
let itemStatusMap = new Map();
let jobToItemId = new Map();
let nextItemId = 1;

let currentCat = 'all';
let currentFormat = 'all';
let currentPageFilter = 'all';
let currentSearch = '';

let scanCancelled = false;
let batchCancelled = false;
let batchRunning = false;
let activeZipJobId = null;
let activeCompanionJobId = null;
let gdriveConnected = false;
let toastTimer = null;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800);
}

function sendMessage(payload) {
  return new Promise((resolve) => {
    if (!chrome?.runtime?.sendMessage) {
      resolve({ ok: false });
      return;
    }
    chrome.runtime.sendMessage(payload, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(res || { ok: false });
    });
  });
}

async function checkServiceWorkerFreshness() {
  if (!chrome?.runtime?.sendMessage) return true;
  const res = await sendMessage({ action: 'PING_SW' });
  const fresh =
    res.ok &&
    Array.isArray(res.capabilities) &&
    res.capabilities.includes('SCAN_URL_DEEP_TAB') &&
    res.capabilities.includes('START_BATCH_ZIP_DOWNLOAD') &&
    res.capabilities.includes('PROBE_DIRECT_MEDIA') &&
    res.capabilities.includes('PAGE_STREAM_PROXY') &&
    res.capabilities.includes('GOOGLE_DRIVE') &&
    res.capabilities.includes('COMPANION_V31');
  swStaleBanner.classList.toggle('hidden', fresh);
  return fresh;
}

async function syncDestinationFromSw() {
  const res = await sendMessage({ action: 'GDRIVE_GET_STATUS' });
  if (res?.ok) {
    gdriveConnected = Boolean(res.connected);
    if (res.destination && selectDestination) {
      selectDestination.value = res.destination;
    }
    updateSelectionUi();
  }
}

function normalizeFormatKey(item) {
  const fmt = (item.format || item.ext || 'MEDIA').toUpperCase().replace(/\s*\(BLOB\)/i, '');
  if (fmt === 'JPEG') return 'JPG';
  return fmt;
}

function addDiscoveredItems(newItems) {
  const existingUrls = new Set(allItems.map((i) => i.url));
  const hasNetworkPlayable = (newItems || []).some(
    (i) => (i?.source === 'network' || i?.source === 'synthetic') && (i.category === 'stream' || i.category === 'video')
  );
  let added = 0;

  for (const raw of newItems) {
    if (!raw?.url || existingUrls.has(raw.url)) continue;
    if (!chkIncludeImages.checked && raw.category === 'image') continue;
    existingUrls.add(raw.url);

    const id = `bi_${nextItemId++}_${Math.abs(raw.url.length * 17)}`;
    const normalized = {
      ...raw,
      id,
      formatKey: normalizeFormatKey(raw)
    };
    allItems.push(normalized);
    if (normalized.category === 'stream' || normalized.category === 'video') {
      if (normalized.source === 'companion') {
        if (!normalized.isLive) selectedIds.add(id);
      } else if (!hasNetworkPlayable || normalized.source === 'network' || normalized.source === 'synthetic') {
        // If real network-verified streams/videos were captured for this page, select those by default
        // (avoid auto-selecting secondary unverified DOM wrapper URLs).
        selectedIds.add(id);
      }
    }
    added++;
  }
  return added;
}

/**
 * Fast HTML scan with up to 2 levels of embedded player iframe recursion.
 */
async function scanFastWithIframes(pageUrl) {
  const fetched = await sendMessage({ action: 'FETCH_PAGE_HTML', url: pageUrl, referer: pageUrl });
  if (!fetched.ok || !fetched.text) {
    return { ok: false, title: getHostname(pageUrl), items: [], error: fetched.error || 'Falha ao carregar HTML.' };
  }

  const rootParsed = extractMediaFromHtml(fetched.text, fetched.finalUrl || pageUrl, {
    includeImages: chkIncludeImages.checked
  });

  const collected = [...(rootParsed.items || [])];
  const visitedIframes = new Set([pageUrl, fetched.finalUrl || pageUrl]);

  // Crawl discovered player iframes (depth 1 and depth 2)
  let frontier = (rootParsed.iframeUrls || []).slice(0, 6).map((u) => ({ url: u, referer: fetched.finalUrl || pageUrl }));

  for (let depth = 1; depth <= 2 && frontier.length > 0 && !scanCancelled; depth++) {
    const nextFrontier = [];
    for (const target of frontier) {
      if (scanCancelled || visitedIframes.has(target.url)) continue;
      visitedIframes.add(target.url);

      // Always fetch iframe URL to verify if it's real binary media vs an HTML player wrapper
      // (NEVER blindly classify an <iframe src=".../bg.mp4?..."> as an MP4 file!)
      const ifrRes = await sendMessage({
        action: 'FETCH_PAGE_HTML',
        url: target.url,
        referer: target.referer
      });
      if (!ifrRes.ok) continue;

      if (ifrRes.isBinaryMedia) {
        const verified = classifyMedia({
          url: ifrRes.finalUrl || target.url,
          contentType: ifrRes.contentType || 'video/mp4'
        });
        if (verified) {
          collected.push({
            ...verified,
            url: ifrRes.finalUrl || target.url,
            pageTitle: rootParsed.pageTitle,
            pageUrl,
            referer: target.referer,
            documentUrl: target.referer,
            hostname: getHostname(ifrRes.finalUrl || target.url),
            thumbnail: rootParsed.thumbnail || '',
            source: 'iframe-verified'
          });
        }
        continue;
      }

      if (!ifrRes.text) continue;
      const trimmedText = ifrRes.text.trimStart();
      if (trimmedText.startsWith('#EXTM3U') || /<mpd[\s>]/i.test(trimmedText)) {
        const isDash = /<mpd[\s>]/i.test(trimmedText);
        collected.push({
          category: 'stream',
          type: isDash ? 'dash' : 'hls',
          format: isDash ? 'DASH' : 'HLS',
          ext: isDash ? 'mpd' : 'm3u8',
          mime: isDash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
          url: ifrRes.finalUrl || target.url,
          pageTitle: rootParsed.pageTitle,
          pageUrl,
          referer: target.referer,
          documentUrl: target.referer,
          hostname: getHostname(ifrRes.finalUrl || target.url),
          thumbnail: rootParsed.thumbnail || '',
          source: `iframe-d${depth}`
        });
        continue;
      }

      const ifrParsed = extractMediaFromHtml(ifrRes.text, ifrRes.finalUrl || target.url, {
        includeImages: false,
        refererUrl: ifrRes.finalUrl || target.url,
        overridePageTitle: rootParsed.pageTitle,
        overridePageUrl: pageUrl
      });

      for (const item of ifrParsed.items || []) {
        collected.push({ ...item, source: `iframe-d${depth}` });
      }
      if (depth < 2) {
        for (const nested of (ifrParsed.iframeUrls || []).slice(0, 3)) {
          if (!visitedIframes.has(nested)) {
            nextFrontier.push({ url: nested, referer: ifrRes.finalUrl || target.url });
          }
        }
      }
    }
    frontier = nextFrontier;
  }

  return {
    ok: true,
    title: rootParsed.pageTitle || getHostname(pageUrl),
    items: collected,
    error: ''
  };
}

function countPlayableVideos(items) {
  return (items || []).filter((i) => i.category === 'stream' || i.category === 'video').length;
}

async function verifyFastScanItems(items) {
  const verified = [];
  for (const item of items || []) {
    if (item.category !== 'video') {
      verified.push(item);
      continue;
    }
    const probe = await sendMessage({ action: 'PROBE_DIRECT_MEDIA', item });
    if (!probe?.ok || probe.sig?.isHtml) {
      // Drop fake HTML / 403 player wrapper URLs so Auto mode escalates to real Deep Tab!
      continue;
    }
    if (probe.sig?.isHls || probe.sig?.isDash) {
      verified.push({
        ...item,
        url: probe.finalUrl || item.url,
        category: 'stream',
        type: probe.sig.isDash ? 'dash' : 'hls',
        format: probe.sig.isDash ? 'DASH' : 'HLS',
        ext: probe.sig.ext,
        referer: probe.winningHeaders?.referer || item.referer || '',
        hostname: getHostname(probe.finalUrl || item.url)
      });
      continue;
    }
    verified.push({
      ...item,
      url: probe.finalUrl || item.url,
      ext: probe.sig?.ext || item.ext || 'mp4',
      format: (probe.sig?.ext || item.ext || 'mp4').toUpperCase(),
      size: probe.totalSize || item.size || null,
      referer: probe.winningHeaders?.referer || item.referer || '',
      hostname: getHostname(probe.finalUrl || item.url)
    });
  }
  return verified;
}

function mapQualityToCompanionPreset(val) {
  switch (val) {
    case '1080': return 'video_1080';
    case '720': return 'video_720';
    case '480': return 'video_480';
    case 'lowest': return 'video_360';
    case 'audio_m4a': return 'audio_m4a';
    case 'audio_mp3': return 'audio_mp3';
    default: return 'best';
  }
}

function mapQualityToWebQuality(val) {
  if (val === 'audio_m4a' || val === 'audio_mp3') return 'best';
  return val || 'best';
}

function formatCompanionError(errMsg) {
  const msg = String(errMsg || '').trim();
  if (/não instalado|not found|yt-dlp|native messaging|companion app/i.test(msg)) {
    const extId = chrome?.runtime?.id || '<EXTENSION_ID>';
    return `${msg || 'Companion ou yt-dlp não instalado.'} Configure com: node companion/setup.mjs install ${extId}`;
  }
  return msg || 'Falha ao consultar o Companion.';
}

async function scanWithCompanion(url) {
  const parsed = parseYouTubeUrl(url);
  if (parsed.isYouTube && parsed.kind === 'playlist' && parsed.isPrivateList) {
    return {
      url,
      title: 'Lista privada',
      count: 0,
      videoCount: 0,
      method: 'Companion',
      error: 'Listas privadas (Assistir mais tarde / Vídeos marcados com Gostei) exigem login e não são extraídas sem cookies.'
    };
  }
  if (parsed.isYouTube && parsed.kind === 'playlist' && parsed.isMix) {
    return {
      url,
      title: 'Mix dinâmico',
      count: 0,
      videoCount: 0,
      method: 'Companion',
      error: 'Mixes dinâmicos (RD...) são playlists infinitas e não podem ser analisados como playlist fixa.'
    };
  }

  if (parsed.isYouTube && parsed.kind === 'playlist') {
    const res = await sendMessage({ action: 'COMPANION_PROBE_PLAYLIST', url: parsed.playlistUrl || url });
    if (!res?.ok || !res.data) {
      return {
        url,
        title: 'Playlist YouTube',
        count: 0,
        videoCount: 0,
        method: 'Companion',
        error: formatCompanionError(res?.error)
      };
    }
    const data = res.data;
    const entries = (Array.isArray(data.entries) ? data.entries : []).map((entry, idx) => ({
      source: 'companion',
      category: 'video',
      type: 'video',
      format: 'YT',
      ext: 'mp4',
      url: entry.url,
      title: entry.title || `Vídeo ${idx + 1}`,
      pageTitle: entry.title || `Vídeo ${idx + 1}`,
      playlistTitle: data.title || 'Playlist YouTube',
      playlistIndex: entry.index || idx + 1,
      duration: entry.duration ?? null,
      uploader: entry.uploader || data.uploader || '',
      thumbnail: entry.thumbnail || '',
      hostname: getHostname(entry.url),
      pageUrl: url,
      isLive: false
    }));
    const added = addDiscoveredItems(entries);
    return {
      url,
      title: data.title || 'Playlist YouTube',
      count: added,
      videoCount: added,
      method: data.truncated ? `Companion (${entries.length}+)` : 'Companion (Playlist)',
      error: added === 0 ? 'Nenhum vídeo disponível nesta playlist.' : ''
    };
  }

  const probeUrl = parsed.isYouTube && parsed.canonicalUrl ? parsed.canonicalUrl : url;
  const res = await sendMessage({ action: 'COMPANION_PROBE', url: probeUrl });
  if (!res?.ok || !res.data) {
    return {
      url,
      title: getHostname(url),
      count: 0,
      videoCount: 0,
      method: 'Companion',
      error: formatCompanionError(res?.error)
    };
  }
  const data = res.data;
  const itemUrl = data.webpageUrl || probeUrl;
  const item = {
    source: 'companion',
    category: 'video',
    type: 'video',
    format: parsed.isYouTube ? 'YT' : String(data.extractor || 'YT').toUpperCase().slice(0, 8),
    ext: 'mp4',
    url: itemUrl,
    title: data.title || getHostname(url),
    pageTitle: data.title || getHostname(url),
    uploader: data.uploader || '',
    duration: data.duration ?? null,
    thumbnail: data.thumbnail || '',
    hostname: getHostname(itemUrl),
    pageUrl: url,
    isLive: Boolean(data.isLive)
  };
  const added = addDiscoveredItems([item]);
  return {
    url,
    title: item.title,
    count: added,
    videoCount: added,
    method: 'Companion (yt-dlp)',
    error: data.isLive ? 'Transmissão ao vivo — não selecionada automaticamente.' : ''
  };
}

async function scanSingleUrl(url, mode) {
  if (mode === 'companion' || (mode === 'auto' && isYouTubeUrl(url))) {
    return scanWithCompanion(url);
  }

  // Direct media/playlist URL (.m3u8, .mpd, .mp4, .mp3, etc.)
  const directClassified = classifyMedia({ url });
  if (directClassified) {
    const item = {
      ...directClassified,
      url,
      pageTitle: getHostname(url),
      pageUrl: url,
      referer: url,
      hostname: getHostname(url),
      source: 'direct-url'
    };
    const count = addDiscoveredItems([item]);
    return { url, title: getHostname(url), count, videoCount: countPlayableVideos([item]), method: 'URL direta', error: '' };
  }

  let fastResult = null;

  if (mode === 'fast' || mode === 'auto') {
    fastResult = await scanFastWithIframes(url);
    const rawFastVideoCount = countPlayableVideos(fastResult.items);

    if (mode === 'fast') {
      const added = addDiscoveredItems(fastResult.items);
      return {
        url,
        title: fastResult.title,
        count: added,
        videoCount: rawFastVideoCount,
        method: 'HTML + Iframes',
        error: fastResult.error
      };
    }

    // Auto mode: verify direct video candidates before trusting fast HTML scan!
    // If fast scan only found blocked/403/HTML player URLs, escalate to real Deep Tab sniffing.
    if (fastResult.ok && rawFastVideoCount > 0) {
      const verifiedItems = await verifyFastScanItems(fastResult.items);
      const verifiedVideoCount = countPlayableVideos(verifiedItems);
      if (verifiedVideoCount > 0) {
        const added = addDiscoveredItems(verifiedItems);
        return {
          url,
          title: fastResult.title,
          count: added,
          videoCount: verifiedVideoCount,
          method: 'HTML + Iframes ✓',
          error: ''
        };
      }
      // Strip failed unverified video candidates from fastResult (keep subtitles/images as fallback only)
      fastResult.items = (fastResult.items || []).filter((i) => i.category !== 'video');
    }
  }

  // Deep Background Tab Sniff (explicit Deep mode OR Auto fallback when HTML/iframes had 0 verified videos)
  const deepRes = await sendMessage({ action: 'SCAN_URL_DEEP_TAB', url, waitMs: 10_500 });
  if (!deepRes.ok) {
    if (deepRes.error && deepRes.error.includes('Ação desconhecida')) {
      swStaleBanner.classList.remove('hidden');
    }
    // Keep any images/subtitles fast mode found if deep scan failed
    const fallbackAdded = fastResult?.items ? addDiscoveredItems(fastResult.items) : 0;
    return {
      url,
      title: fastResult?.title || getHostname(url),
      count: fallbackAdded,
      videoCount: 0,
      method: 'Aba oculta',
      error: deepRes.error || 'Falha no scan profundo.'
    };
  }

  const combined = [...(deepRes.items || []), ...(fastResult?.items || [])];
  const added = addDiscoveredItems(combined);
  const vCount = countPlayableVideos(combined);

  return {
    url,
    title: deepRes.pageTitle || fastResult?.title || getHostname(url),
    count: added,
    videoCount: vCount,
    method: mode === 'auto' ? 'Auto → Aba oculta' : 'Aba oculta',
    error: vCount === 0 && added === 0 ? 'Nenhum vídeo detectado (player pode exigir clique manual — abra a aba e use "Coletar mídias das abas abertas")' : ''
  };
}

function resetResultsState() {
  allItems = [];
  scannedPages = [];
  selectedIds.clear();
  itemStatusMap.clear();
  jobToItemId.clear();
  currentCat = 'all';
  currentFormat = 'all';
  currentPageFilter = 'all';
  currentSearch = '';
  inputSearch.value = '';
  for (const el of catTabsEl.querySelectorAll('.cat-pill')) {
    el.classList.toggle('active', el.dataset.cat === 'all');
  }
}

async function runMultiPageScan() {
  const urls = parseUrlBatchInput(inputUrls.value);
  if (urls.length === 0) {
    showToast('Cole pelo menos uma URL http(s) válida.');
    return;
  }

  const fresh = await checkServiceWorkerFreshness();
  if (!fresh) {
    showToast('Recarregue a extensão no banner amarelo acima antes de escanear.');
    return;
  }

  scanCancelled = false;
  resetResultsState();

  btnScan.disabled = true;
  btnCollectOpenTabs.disabled = true;
  btnStopScan.classList.remove('hidden');
  scanProgressEl.classList.remove('hidden');
  resultsSection.classList.remove('hidden');
  logSection.classList.remove('hidden');

  const mode = selectScanMode.value;
  const concurrency = mode === 'fast' ? 4 : 2;
  let completed = 0;
  let cursor = 0;

  const updateScanProgress = () => {
    const pct = Math.round((completed / urls.length) * 100);
    const labelMap = { auto: 'Auto Inteligente', companion: 'Companion (yt-dlp)', deep: 'Abas ocultas', fast: 'HTML + Iframes' };
    scanStatusEl.textContent = scanCancelled
      ? 'Scan interrompido.'
      : `Escaneando (${labelMap[mode] || mode}) — ${allItems.length} itens encontrados`;
    scanCountEl.textContent = `${completed} / ${urls.length}`;
    scanBarEl.style.width = `${pct}%`;
  };

  updateScanProgress();

  const worker = async () => {
    while (!scanCancelled) {
      const idx = cursor++;
      if (idx >= urls.length) break;
      const result = await scanSingleUrl(urls[idx], mode);
      scannedPages.push(result);
      completed++;
      updateScanProgress();
      rebuildFilterOptions();
      renderResults();
      renderPageLog();
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()));
  sendMessage({ action: 'RELEASE_PAGE_PROXY_TABS' });

  btnScan.disabled = false;
  btnCollectOpenTabs.disabled = false;
  btnStopScan.classList.add('hidden');
  scanStatusEl.textContent = scanCancelled
    ? `Scan interrompido (${allItems.length} itens encontrados).`
    : `Scan concluído! ${allItems.length} itens encontrados em ${completed} páginas.`;
  rebuildFilterOptions();
  renderResults();
  renderPageLog();
}

async function runCollectFromOpenTabs() {
  const fresh = await checkServiceWorkerFreshness();
  if (!fresh) {
    showToast('Recarregue a extensão no banner amarelo acima primeiro.');
    return;
  }

  btnCollectOpenTabs.disabled = true;
  btnScan.disabled = true;
  scanProgressEl.classList.remove('hidden');
  resultsSection.classList.remove('hidden');
  logSection.classList.remove('hidden');
  scanStatusEl.textContent = 'Coletando vídeos, streams, legendas e imagens de todas as abas abertas...';
  scanCountEl.textContent = '...';
  scanBarEl.style.width = '50%';

  resetResultsState();

  const res = await sendMessage({ action: 'COLLECT_ALL_OPEN_TABS_MEDIA', currentWindowOnly: false });
  btnCollectOpenTabs.disabled = false;
  btnScan.disabled = false;

  if (!res.ok) {
    if (res.error && res.error.includes('Ação desconhecida')) {
      swStaleBanner.classList.remove('hidden');
    }
    scanStatusEl.textContent = res.error || 'Erro ao coletar abas abertas.';
    scanBarEl.style.width = '0%';
    return;
  }

  addDiscoveredItems(res.items || []);
  scannedPages = (res.pages || []).map((p) => ({
    url: p.url,
    title: p.title,
    count: p.count,
    videoCount: allItems.filter((i) => i.pageUrl === p.url && (i.category === 'stream' || i.category === 'video')).length,
    method: 'Aba aberta',
    error: p.error || ''
  }));

  scanCountEl.textContent = `${scannedPages.length} abas`;
  scanBarEl.style.width = '100%';
  scanStatusEl.textContent = `Coleta concluída! ${allItems.length} itens coletados de ${scannedPages.length} abas abertas.`;
  rebuildFilterOptions();
  renderResults();
  renderPageLog();
  showToast(`${allItems.length} itens coletados das abas abertas!`);
}

function getFilteredItems() {
  const q = currentSearch.trim().toLowerCase();
  return allItems.filter((item) => {
    if (currentCat !== 'all' && item.category !== currentCat) return false;
    if (currentFormat !== 'all' && item.formatKey !== currentFormat) return false;
    if (currentPageFilter !== 'all' && item.pageUrl !== currentPageFilter) return false;
    if (q) {
      const hay = `${item.title || ''} ${item.pageTitle || ''} ${item.uploader || ''} ${item.playlistTitle || ''} ${item.url || ''} ${item.formatKey || ''} ${item.alt || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function rebuildFilterOptions() {
  document.getElementById('cat-all').textContent = allItems.length;
  document.getElementById('cat-stream').textContent = allItems.filter((i) => i.category === 'stream').length;
  document.getElementById('cat-video').textContent = allItems.filter((i) => i.category === 'video').length;
  document.getElementById('cat-audio').textContent = allItems.filter((i) => i.category === 'audio').length;
  document.getElementById('cat-subtitle').textContent = allItems.filter((i) => i.category === 'subtitle').length;
  document.getElementById('cat-image').textContent = allItems.filter((i) => i.category === 'image').length;
  totalFoundBadge.textContent = String(allItems.length);

  const fmtCounts = new Map();
  for (const item of allItems) {
    fmtCounts.set(item.formatKey, (fmtCounts.get(item.formatKey) || 0) + 1);
  }
  const sortedFmts = Array.from(fmtCounts.entries()).sort((a, b) => b[1] - a[1]);

  selectFormat.innerHTML = '<option value="all">Todos os formatos</option>';
  formatChipsEl.innerHTML = '';

  const allChip = document.createElement('button');
  allChip.className = currentFormat === 'all' ? 'fmt-chip active' : 'fmt-chip';
  allChip.textContent = `Todos (${allItems.length})`;
  allChip.addEventListener('click', () => {
    currentFormat = 'all';
    selectFormat.value = 'all';
    rebuildFilterOptions();
    renderResults();
  });
  formatChipsEl.appendChild(allChip);

  for (const [fmt, count] of sortedFmts) {
    const opt = document.createElement('option');
    opt.value = fmt;
    opt.textContent = `${fmt} (${count})`;
    if (fmt === currentFormat) opt.selected = true;
    selectFormat.appendChild(opt);

    const chip = document.createElement('button');
    chip.className = currentFormat === fmt ? 'fmt-chip active' : 'fmt-chip';
    chip.textContent = `${fmt} (${count})`;
    chip.addEventListener('click', () => {
      currentFormat = currentFormat === fmt ? 'all' : fmt;
      selectFormat.value = currentFormat;
      rebuildFilterOptions();
      renderResults();
    });
    formatChipsEl.appendChild(chip);
  }

  selectPage.innerHTML = '<option value="all">Todas as páginas</option>';
  for (const p of scannedPages) {
    const opt = document.createElement('option');
    opt.value = p.url;
    opt.textContent = `${(p.title || p.url).slice(0, 44)} (${p.count})`;
    if (p.url === currentPageFilter) opt.selected = true;
    selectPage.appendChild(opt);
  }
}

function updateSelectionUi() {
  const chosen = allItems.filter((i) => selectedIds.has(i.id));
  const count = chosen.length;
  const cmpCount = chosen.filter((i) => i.source === 'companion').length;
  const webCount = count - cmpCount;
  selectedSummaryEl.textContent = `${count} ${count === 1 ? 'selecionado' : 'selecionados'}`;
  const dest = selectDestination?.value || 'local';
  const prefix = dest === 'gdrive' || dest === 'both' ? '☁️ ' : '⬇ ';
  if (cmpCount > 0 && webCount === 0) {
    btnBatchDownload.textContent = `${prefix}Baixar pasta (${count})`;
  } else if (cmpCount > 0 && webCount > 0) {
    btnBatchDownload.textContent = chkPackZip.checked
      ? `${prefix}Baixar pasta + 1 ZIP (${count})`
      : `${prefix}Baixar individuais (${count})`;
  } else {
    btnBatchDownload.textContent = chkPackZip.checked
      ? `${prefix}Baixar 1 ZIP (${count})`
      : `${prefix}Baixar individuais (${count})`;
  }
  btnBatchDownload.disabled = count === 0 || batchRunning;
}

function badgeClassFor(item) {
  if (item.source === 'companion') return 'badge-yt';
  if (item.type === 'hls') return 'badge-hls';
  if (item.type === 'dash') return 'badge-dash';
  if (item.category === 'audio') return 'badge-audio';
  if (item.category === 'subtitle') return 'badge-subtitle';
  if (item.category === 'image') return 'badge-image';
  return 'badge-video';
}

function renderResults() {
  const filtered = getFilteredItems();
  itemsListEl.innerHTML = '';

  if (filtered.length === 0) {
    noMatchEl.classList.remove('hidden');
  } else {
    noMatchEl.classList.add('hidden');
    for (const item of filtered) {
      const isSel = selectedIds.has(item.id);
      const row = document.createElement('div');
      row.className = isSel ? 'item-row selected' : 'item-row';
      row.dataset.itemId = item.id;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = isSel;
      chk.addEventListener('change', () => {
        if (chk.checked) selectedIds.add(item.id);
        else selectedIds.delete(item.id);
        row.classList.toggle('selected', chk.checked);
        updateSelectionUi();
      });
      row.appendChild(chk);

      if (item.thumbnail) {
        const img = document.createElement('img');
        img.className = 'item-thumb';
        img.src = item.thumbnail;
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('error', () => img.remove());
        row.appendChild(img);
      }

      const main = document.createElement('div');
      main.className = 'item-main';

      const top = document.createElement('div');
      top.className = 'item-top';

      const badge = document.createElement('span');
      badge.className = `fmt-badge ${badgeClassFor(item)}`;
      badge.textContent = item.formatKey;

      const isCompanion = item.source === 'companion';
      const name = isCompanion
        ? (item.playlistIndex
            ? `${String(item.playlistIndex).padStart(2, '0')} - ${item.title || item.pageTitle}`
            : (item.title || item.pageTitle))
        : buildSuggestedFilename({
            pageTitle: item.alt || item.pageTitle,
            url: item.url,
            ext: item.type === 'hls' || item.type === 'dash' ? 'mp4' : (item.ext || 'mp4')
          });
      const title = document.createElement('div');
      title.className = 'item-title';
      title.textContent = name;
      title.title = `${name}\n${item.url}`;

      top.append(badge, title);
      if (isCompanion && item.isLive) {
        const livePill = document.createElement('span');
        livePill.className = 'live-pill';
        livePill.textContent = 'AO VIVO';
        top.appendChild(livePill);
      }

      const sub = document.createElement('div');
      sub.className = 'item-sub';

      const pageLabel = isCompanion
        ? (item.playlistTitle || item.uploader || getHostname(item.pageUrl))
        : (item.pageTitle || getHostname(item.pageUrl));
      if (/^https?:\/\//i.test(item.pageUrl || '')) {
        const pageLink = document.createElement('a');
        pageLink.href = item.pageUrl;
        pageLink.target = '_blank';
        pageLink.rel = 'noopener noreferrer';
        pageLink.textContent = pageLabel;
        sub.appendChild(pageLink);
      } else {
        const pageSpan = document.createElement('span');
        pageSpan.textContent = pageLabel;
        sub.appendChild(pageSpan);
      }

      if (isCompanion && item.duration) {
        const d = document.createElement('span');
        d.textContent = formatDuration(item.duration);
        sub.appendChild(d);
      }
      if (item.size) {
        const s = document.createElement('span');
        s.textContent = formatBytes(item.size);
        sub.appendChild(s);
      }
      if (item.width && item.height) {
        const d = document.createElement('span');
        d.textContent = `${item.width}×${item.height}`;
        sub.appendChild(d);
      }
      const hostSpan = document.createElement('span');
      hostSpan.textContent = item.hostname || '';
      sub.appendChild(hostSpan);

      main.append(top, sub);

      const right = document.createElement('div');
      right.className = 'item-right';

      const st = itemStatusMap.get(item.id);
      if (st) {
        const pill = document.createElement('span');
        pill.className = `status-pill ${st.state}`;
        pill.textContent = st.label;
        if (st.detail) pill.title = st.detail;
        right.appendChild(pill);
      }

      const singleBtn = document.createElement('button');
      singleBtn.className = 'btn btn-secondary btn-sm';
      singleBtn.textContent = '⬇';
      singleBtn.title = 'Baixar este item agora';
      singleBtn.addEventListener('click', () => downloadSingleBatchItem(item));
      right.appendChild(singleBtn);

      row.append(main, right);
      itemsListEl.appendChild(row);
    }
  }

  updateSelectionUi();
}

function patchItemStatusPills(changedIds) {
  if (!changedIds || changedIds.size === 0) return;
  for (const row of itemsListEl.children) {
    const id = row.dataset?.itemId;
    if (!id || !changedIds.has(id)) continue;
    const right = row.querySelector('.item-right');
    if (!right) continue;
    const st = itemStatusMap.get(id);
    let pill = right.querySelector('.status-pill');
    if (!st) {
      if (pill) pill.remove();
      continue;
    }
    if (!pill) {
      pill = document.createElement('span');
      right.insertBefore(pill, right.firstChild);
    }
    pill.className = `status-pill ${st.state}`;
    pill.textContent = st.label;
    if (st.detail) pill.title = st.detail;
    else pill.removeAttribute('title');
  }
}

function renderPageLog() {
  pageLogEl.innerHTML = '';
  for (const p of scannedPages) {
    const row = document.createElement('div');
    row.className = p.error ? 'log-row err' : 'log-row';
    const left = document.createElement('span');
    left.className = 'log-url';
    left.textContent = p.url;
    const right = document.createElement('span');
    if (p.error) {
      right.textContent = p.error;
    } else {
      const vPart = p.videoCount > 0 ? `${p.videoCount} vídeo(s) · ` : '';
      right.textContent = `${vPart}${p.count} itens [${p.method || 'OK'}]`;
    }
    row.append(left, right);
    pageLogEl.appendChild(row);
  }
}

// ---------- Batch Download Execution ----------

function getCleanSubfolder() {
  const raw = inputSubfolder.value.trim();
  if (!raw) return '';
  return sanitizeFilename(raw, 'tmp').replace(/\.tmp$/i, '');
}

async function waitForBgJobCompletion(jobId) {
  return new Promise((resolve) => {
    const check = async () => {
      const res = await sendMessage({ action: 'GET_BG_DOWNLOADS' });
      const job = (res.bgDownloads || []).find((j) => j.jobId === jobId);
      if (!job || job.status === 'completed' || job.status === 'error' || job.status === 'cancelled') {
        resolve(job || { status: 'error', error: 'Job encerrado' });
        return true;
      }
      return false;
    };

    const listener = (changes, area) => {
      if (area !== 'session' || !changes.bg_downloads?.newValue) return;
      const job = changes.bg_downloads.newValue.find((j) => j.jobId === jobId);
      if (!job || job.status === 'completed' || job.status === 'error' || job.status === 'cancelled') {
        chrome.storage.onChanged.removeListener(listener);
        resolve(job || { status: 'error', error: 'Job encerrado' });
      }
    };
    chrome.storage.onChanged.addListener(listener);
    check().then((done) => {
      if (done) chrome.storage.onChanged.removeListener(listener);
    });
  });
}

async function downloadSingleBatchItem(item) {
  const subfolder = getCleanSubfolder();
  const destination = selectDestination?.value || 'local';

  if (item.source === 'companion') {
    if (item.isLive) {
      itemStatusMap.set(item.id, { state: 'err', label: 'Ao vivo (pulado)' });
      renderResults();
      showToast('Transmissão ao vivo em andamento — aguarde o VOD finalizar.');
      return false;
    }
    itemStatusMap.set(item.id, { state: 'active', label: 'Iniciando...' });
    renderResults();
    const displayTitle = item.playlistIndex
      ? `${String(item.playlistIndex).padStart(2, '0')} - ${item.title || item.pageTitle}`
      : (item.title || item.pageTitle || 'video');
    const res = await sendMessage({
      action: 'COMPANION_DOWNLOAD',
      url: item.url,
      preset: mapQualityToCompanionPreset(selectQuality.value),
      filename: displayTitle,
      subfolder: subfolder || 'OpenVDH_YouTube',
      destination,
      title: displayTitle
    });
    if (!res.ok) {
      itemStatusMap.set(item.id, { state: 'err', label: 'Erro', detail: res.error || '' });
      renderResults();
      showToast(res.error || 'Erro no Companion.');
      return false;
    }
    jobToItemId.set(res.jobId, item.id);
    const finalJob = await waitForBgJobCompletion(res.jobId);
    if (finalJob.status === 'completed') {
      itemStatusMap.set(item.id, { state: 'done', label: finalJob.driveFileId ? 'No Drive ✓' : 'Concluído ✓' });
      renderResults();
      return true;
    }
    itemStatusMap.set(item.id, {
      state: 'err',
      label: finalJob.status === 'cancelled' ? 'Cancelado' : 'Erro',
      detail: finalJob.error || ''
    });
    renderResults();
    return false;
  }

  itemStatusMap.set(item.id, { state: 'active', label: 'Iniciando...' });
  renderResults();

  if (item.type === 'hls' || item.type === 'dash') {
    const res = await sendMessage({
      action: 'START_BACKGROUND_DOWNLOAD',
      item,
      preferredQuality: mapQualityToWebQuality(selectQuality.value),
      subfolder,
      destination
    });
    if (!res.ok) {
      itemStatusMap.set(item.id, { state: 'err', label: 'Erro' });
      renderResults();
      return false;
    }
    jobToItemId.set(res.jobId, item.id);
    const finalJob = await waitForBgJobCompletion(res.jobId);
    if (finalJob.status === 'completed') {
      itemStatusMap.set(item.id, { state: 'done', label: finalJob.driveFileId ? 'No Drive ✓' : 'Concluído ✓' });
      renderResults();
      return true;
    }
    itemStatusMap.set(item.id, { state: 'err', label: finalJob.status === 'cancelled' ? 'Cancelado' : 'Erro', detail: finalJob.error || '' });
    renderResults();
    return false;
  }

  if (item.category === 'subtitle') {
    const res = await sendMessage({ action: 'DOWNLOAD_SUBTITLE_SRT', item, subfolder, destination });
    itemStatusMap.set(item.id, res.ok ? { state: 'done', label: res.driveFileId ? 'Drive (.srt) ✓' : 'Salvo (.srt)' } : { state: 'err', label: 'Erro', detail: res.error || '' });
    renderResults();
    return Boolean(res.ok);
  }

  const res = await sendMessage({ action: 'DOWNLOAD_DIRECT', item, subfolder, destination });
  if (!res.ok) {
    const detail = res.error || 'Erro ao baixar.';
    const shortLbl = detail.toLowerCase().includes('html') ? 'Bloqueado (HTML)' : 'Erro';
    itemStatusMap.set(item.id, { state: 'err', label: shortLbl, detail });
    renderResults();
    showToast(detail);
    return false;
  }

  // If SW launched verified Offscreen background job (standard MP4 or auto-upgraded HLS/DASH), track it live!
  if (res.jobId) {
    jobToItemId.set(res.jobId, item.id);
    const finalJob = await waitForBgJobCompletion(res.jobId);
    if (finalJob.status === 'completed') {
      itemStatusMap.set(item.id, { state: 'done', label: 'Concluído ✓' });
      renderResults();
      return true;
    }
    itemStatusMap.set(item.id, {
      state: 'err',
      label: finalJob.status === 'cancelled' ? 'Cancelado' : 'Erro',
      detail: finalJob.error || ''
    });
    renderResults();
    return false;
  }

  itemStatusMap.set(item.id, { state: 'done', label: 'Iniciado ✓' });
  renderResults();
  return true;
}

async function runBatchDownload() {
  const queue = allItems.filter((item) => selectedIds.has(item.id));
  if (queue.length === 0 || batchRunning) return;

  const fresh = await checkServiceWorkerFreshness();
  if (!fresh) {
    showToast('Recarregue a extensão no banner amarelo acima primeiro.');
    return;
  }

  batchRunning = true;
  batchCancelled = false;
  activeZipJobId = null;
  activeCompanionJobId = null;
  btnBatchDownload.disabled = true;
  btnBatchStop.classList.remove('hidden');
  batchProgressEl.classList.remove('hidden');

  for (const item of queue) {
    itemStatusMap.set(item.id, { state: '', label: 'Na fila' });
  }
  renderResults();

  const destination = selectDestination?.value || 'local';
  if ((destination === 'gdrive' || destination === 'both') && !gdriveConnected) {
    const st = await sendMessage({ action: 'GDRIVE_GET_STATUS' });
    gdriveConnected = Boolean(st?.connected);
    if (!gdriveConnected) {
      batchRunning = false;
      btnBatchStop.classList.add('hidden');
      updateSelectionUi();
      showToast('Google Drive não conectado. Abra o pop-up do OpenVDH → clique em ☁️ PC no topo e conecte sua conta.');
      return;
    }
  }

  const companionQueue = queue.filter((item) => item.source === 'companion');
  const webQueue = queue.filter((item) => item.source !== 'companion');

  // Part 1: Companion items (sequential clean folder delivery — no ZIP64)
  if (companionQueue.length > 0) {
    const cmpFolder = getCleanSubfolder() || 'OpenVDH_YouTube';
    batchStatusEl.textContent = `Baixando ${companionQueue.length} item(ns) via Companion para ${cmpFolder}/...`;
    batchCountEl.textContent = `0 / ${companionQueue.length}`;
    batchBarEl.style.width = '2%';

    const startRes = await sendMessage({
      action: 'COMPANION_BATCH_DOWNLOAD',
      items: companionQueue.map((it) => ({
        id: it.id,
        url: it.url,
        title: it.title || it.pageTitle || 'video',
        isLive: Boolean(it.isLive)
      })),
      preset: mapQualityToCompanionPreset(selectQuality.value),
      subfolder: cmpFolder,
      destination,
      title: cmpFolder
    });

    if (!startRes.ok || !startRes.jobId) {
      const errDetail = startRes.error || 'Erro ao iniciar Companion';
      for (const it of companionQueue) {
        itemStatusMap.set(it.id, { state: 'err', label: 'Erro', detail: errDetail });
      }
      renderResults();
      showToast(startRes.error || 'Erro ao iniciar lote no Companion.');
      if (webQueue.length === 0) {
        batchRunning = false;
        btnBatchStop.classList.add('hidden');
        batchStatusEl.textContent = startRes.error || 'Falha ao iniciar lote no Companion.';
        updateSelectionUi();
        return;
      }
    } else {
      activeCompanionJobId = startRes.jobId;
      if (batchCancelled) {
        await sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: startRes.jobId, command: 'cancel' });
        await waitForBgJobCompletion(startRes.jobId);
        activeCompanionJobId = null;
        batchRunning = false;
        btnBatchStop.classList.add('hidden');
        batchStatusEl.textContent = 'Lote cancelado.';
        updateSelectionUi();
        showToast('Download cancelado.');
        return;
      }
      const finalJob = await waitForBgJobCompletion(activeCompanionJobId);
      activeCompanionJobId = null;

      if (finalJob.itemStates) {
        for (const [id, st] of Object.entries(finalJob.itemStates)) {
          itemStatusMap.set(id, st);
        }
        renderResults();
      }

      if (finalJob.status === 'cancelled' || batchCancelled) {
        batchRunning = false;
        btnBatchStop.classList.add('hidden');
        batchStatusEl.textContent = 'Download Companion cancelado.';
        updateSelectionUi();
        showToast('Download cancelado.');
        return;
      }

      if (webQueue.length === 0) {
        batchRunning = false;
        btnBatchStop.classList.add('hidden');
        if (finalJob.status === 'completed') {
          batchBarEl.style.width = '100%';
          batchCountEl.textContent = `${finalJob.okCount || 0} / ${companionQueue.length}`;
          const where = destination === 'gdrive' ? 'enviados ao Google Drive' : destination === 'both' ? 'salvos no PC + Drive' : 'salvos';
          batchStatusEl.textContent = `Concluído: ${finalJob.okCount || 0}/${companionQueue.length} ${where} em ${cmpFolder}/`;
          showToast(`Lote Companion finalizado: ${finalJob.okCount || 0}/${companionQueue.length}.`);
        } else {
          batchStatusEl.textContent = finalJob.error || 'Erro no lote Companion.';
          showToast(finalJob.error || 'Falha no lote Companion.');
        }
        updateSelectionUi();
        return;
      }
      if (finalJob.status === 'error') {
        showToast(finalJob.error || 'Falha no lote Companion; continuando itens web.');
      }
    }
  }

  if (batchCancelled) {
    batchRunning = false;
    btnBatchStop.classList.add('hidden');
    updateSelectionUi();
    return;
  }

  // Part 2: Web items — Mode A: Pack everything into ONE single verified .ZIP archive!
  if (chkPackZip.checked) {
    const zipBase = getCleanSubfolder() || 'OpenVDH_Lote';
    const zipFilename = `${zipBase}.zip`;
    batchStatusEl.textContent = `Baixando e verificando ${webQueue.length} itens para ${zipFilename}...`;
    batchCountEl.textContent = `0 / ${webQueue.length}`;
    batchBarEl.style.width = '2%';

    const startRes = await sendMessage({
      action: 'START_BATCH_ZIP_DOWNLOAD',
      items: webQueue,
      preferredQuality: mapQualityToWebQuality(selectQuality.value),
      zipFilename,
      destination
    });

    if (!startRes.ok || !startRes.jobId) {
      batchRunning = false;
      btnBatchStop.classList.add('hidden');
      batchStatusEl.textContent = startRes.error || 'Falha ao iniciar empacotamento ZIP.';
      updateSelectionUi();
      showToast(startRes.error || 'Erro ao iniciar ZIP.');
      return;
    }

    if (batchCancelled) {
      await sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: startRes.jobId, command: 'cancel' });
      batchRunning = false;
      btnBatchStop.classList.add('hidden');
      batchStatusEl.textContent = 'Lote cancelado.';
      updateSelectionUi();
      return;
    }

    activeZipJobId = startRes.jobId;
    const finalJob = await waitForBgJobCompletion(activeZipJobId);
    activeZipJobId = null;
    batchRunning = false;
    btnBatchStop.classList.add('hidden');

    if (finalJob.itemStates) {
      for (const [id, st] of Object.entries(finalJob.itemStates)) {
        itemStatusMap.set(id, st);
      }
      renderResults();
    }

    if (finalJob.status === 'completed') {
      batchBarEl.style.width = '100%';
      batchCountEl.textContent = `${finalJob.okCount || 0} / ${webQueue.length} no ZIP`;
      const where = finalJob.driveFileId
        ? (destination === 'both' ? 'salvo no PC + Google Drive' : 'enviado ao Google Drive ☁️')
        : 'salvo';
      batchStatusEl.textContent = `ZIP ${where}: ${finalJob.filename} (${formatBytes(finalJob.downloadedBytes)})`;
      showToast(`1 arquivo ZIP ${where}: ${finalJob.filename}`);
    } else if (finalJob.status === 'cancelled') {
      batchStatusEl.textContent = 'Empacotamento ZIP cancelado.';
      showToast('Download ZIP cancelado.');
    } else {
      batchBarEl.style.width = '0%';
      batchStatusEl.textContent = finalJob.error || 'Nenhum arquivo binário válido encontrado para o ZIP.';
      showToast(finalJob.error || 'Falha ao gerar ZIP.');
    }
    updateSelectionUi();
    return;
  }

  // Mode B: Individual verified files
  let doneCount = 0;
  let okCount = 0;
  let cursor = 0;

  const updateBatchUi = () => {
    const pct = Math.round((doneCount / webQueue.length) * 100);
    batchStatusEl.textContent = batchCancelled
      ? 'Fila interrompida.'
      : `Baixando lote... (${okCount} concluídos)`;
    batchCountEl.textContent = `${doneCount} / ${webQueue.length}`;
    batchBarEl.style.width = `${pct}%`;
  };
  updateBatchUi();

  const worker = async () => {
    while (!batchCancelled) {
      const idx = cursor++;
      if (idx >= webQueue.length) break;
      const item = webQueue[idx];
      const ok = await downloadSingleBatchItem(item);
      if (ok) okCount++;
      doneCount++;
      updateBatchUi();
      if (item.type !== 'hls' && item.type !== 'dash') {
        await new Promise((r) => setTimeout(r, 180));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(2, webQueue.length) }, () => worker()));

  batchRunning = false;
  btnBatchStop.classList.add('hidden');
  batchStatusEl.textContent = batchCancelled
    ? `Fila parada (${okCount} baixados).`
    : `Lote finalizado! ${okCount} de ${webQueue.length} itens baixados.`;
  updateSelectionUi();
  showToast(`Lote finalizado: ${okCount}/${webQueue.length} downloads.`);
}

// ---------- Live Progress Sync ----------

if (chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session' || !changes.bg_downloads?.newValue) return;
    const changedIds = new Set();
    for (const job of changes.bg_downloads.newValue) {
      // Live sync for active Companion sequential batch job
      if (activeCompanionJobId && job.jobId === activeCompanionJobId) {
        if (job.itemStates) {
          for (const [id, st] of Object.entries(job.itemStates)) {
            itemStatusMap.set(id, st);
            changedIds.add(id);
          }
        }
        batchCountEl.textContent = `${job.completed || 0} / ${job.total || 0} (${job.okCount || 0} ok)`;
        batchBarEl.style.width = `${job.percent || 0}%`;
        const speedPart = job.speedBps > 0 ? ` · ${formatBytes(job.speedBps)}/s` : '';
        const etaLabel = Number.isFinite(job.etaSeconds) && job.etaSeconds > 0 ? formatDuration(job.etaSeconds) : '';
        const etaPart = etaLabel ? ` · ETA ${etaLabel}` : '';
        if (job.status === 'uploading' || job.phase === 'uploading') {
          batchStatusEl.textContent = `Enviando ao Google Drive (${job.percent || 0}%${speedPart})...`;
        } else if (job.status === 'muxing' || job.phase === 'muxing') {
          batchStatusEl.textContent = `Mesclando via FFmpeg (${job.completed || 0}/${job.total || 0})...`;
        } else {
          batchStatusEl.textContent = `Baixando lote via Companion (${job.completed || 0}/${job.total || 0}${speedPart}${etaPart})...`;
        }
        continue;
      }

      // Live sync for active 1-ZIP batch job
      if (activeZipJobId && job.jobId === activeZipJobId) {
        if (job.itemStates) {
          for (const [id, st] of Object.entries(job.itemStates)) {
            itemStatusMap.set(id, st);
            changedIds.add(id);
          }
        }
        batchCountEl.textContent = `${job.completed || 0} / ${job.total || 0} (${job.okCount || 0} ok)`;
        batchBarEl.style.width = `${job.percent || 0}%`;
        if (job.status === 'uploading' || job.phase === 'uploading') {
          batchStatusEl.textContent = `☁️ Enviando ZIP ao Google Drive (${job.percent || 0}% · ${formatBytes(job.speedBps || 0)}/s)...`;
        } else if (job.phase === 'zipping') {
          batchStatusEl.textContent = 'Gerando arquivo .ZIP final...';
        } else if (job.status === 'downloading') {
          batchStatusEl.textContent = `Baixando e verificando itens para o ZIP (${formatBytes(job.downloadedBytes)})...`;
        }
        continue;
      }

      const itemId = jobToItemId.get(job.jobId);
      if (!itemId) continue;
      changedIds.add(itemId);
      if (job.status === 'completed') {
        itemStatusMap.set(itemId, { state: 'done', label: job.driveFileId ? 'No Drive ✓' : 'Concluído ✓' });
      } else if (job.status === 'uploading' || job.phase === 'uploading') {
        itemStatusMap.set(itemId, { state: 'active', label: `☁️ ${job.percent || 0}%` });
      } else if (job.status === 'error') {
        itemStatusMap.set(itemId, { state: 'err', label: 'Erro', detail: job.error || '' });
      } else if (job.status === 'muxing') {
        itemStatusMap.set(itemId, { state: 'active', label: 'Mux MP4...' });
      } else {
        itemStatusMap.set(itemId, { state: 'active', label: `${job.percent || 0}%` });
      }
    }
    if (changedIds.size > 0) patchItemStatusPills(changedIds);
  });
}

// ---------- UI Events ----------

btnReloadExt.addEventListener('click', () => {
  if (chrome?.runtime?.reload) {
    chrome.runtime.reload();
  }
});

btnCollectOpenTabs.addEventListener('click', runCollectFromOpenTabs);

btnImportTabs.addEventListener('click', async () => {
  if (!chrome?.tabs?.query) return;
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const urls = tabs
    .map((t) => t.url || '')
    .filter((u) => /^https?:\/\//i.test(u));
  if (urls.length === 0) {
    showToast('Nenhuma aba http(s) aberta encontrada.');
    return;
  }
  const existing = parseUrlBatchInput(inputUrls.value);
  const merged = Array.from(new Set([...existing, ...urls]));
  inputUrls.value = merged.join('\n');
  showToast(`${urls.length} URLs de abas importadas!`);
});

btnClearUrls.addEventListener('click', () => {
  inputUrls.value = '';
});

btnScan.addEventListener('click', runMultiPageScan);
btnStopScan.addEventListener('click', () => {
  scanCancelled = true;
});

catTabsEl.addEventListener('click', (e) => {
  const pill = e.target.closest('.cat-pill');
  if (!pill) return;
  currentCat = pill.dataset.cat || 'all';
  for (const el of catTabsEl.querySelectorAll('.cat-pill')) {
    el.classList.toggle('active', el === pill);
  }
  renderResults();
});

selectFormat.addEventListener('change', () => {
  currentFormat = selectFormat.value;
  rebuildFilterOptions();
  renderResults();
});

selectPage.addEventListener('change', () => {
  currentPageFilter = selectPage.value;
  renderResults();
});

inputSearch.addEventListener('input', () => {
  currentSearch = inputSearch.value;
  renderResults();
});

btnSelectFiltered.addEventListener('click', () => {
  for (const item of getFilteredItems()) selectedIds.add(item.id);
  renderResults();
});

btnDeselectFiltered.addEventListener('click', () => {
  for (const item of getFilteredItems()) selectedIds.delete(item.id);
  renderResults();
});

chkPackZip.addEventListener('change', updateSelectionUi);
selectDestination?.addEventListener('change', updateSelectionUi);

btnBatchDownload.addEventListener('click', runBatchDownload);
btnBatchStop.addEventListener('click', () => {
  batchCancelled = true;
  if (activeCompanionJobId) {
    sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: activeCompanionJobId, command: 'cancel' });
  }
  if (activeZipJobId) {
    sendMessage({ action: 'CONTROL_BG_DOWNLOAD', jobId: activeZipJobId, command: 'cancel' });
  }
});

btnCopyUrls.addEventListener('click', async () => {
  const chosen = allItems.filter((i) => selectedIds.has(i.id));
  if (chosen.length === 0) {
    showToast('Nenhum item selecionado.');
    return;
  }
  await navigator.clipboard.writeText(chosen.map((i) => i.url).join('\n'));
  showToast(`${chosen.length} URLs copiadas!`);
});

btnCopyYtdlp.addEventListener('click', async () => {
  const chosen = allItems.filter((i) => selectedIds.has(i.id));
  if (chosen.length === 0) {
    showToast('Nenhum item selecionado.');
    return;
  }
  const cmds = chosen.map((i) => buildCliCommands(i).ytdlp).join('\n');
  await navigator.clipboard.writeText(cmds);
  showToast(`${chosen.length} comandos yt-dlp copiados!`);
});

// Check SW freshness & Google Drive status on open, and auto-scan ?companionUrl=...
checkServiceWorkerFreshness();
syncDestinationFromSw();
(() => {
  const rawParam = new URLSearchParams(location.search).get('companionUrl');
  if (!rawParam) return;
  try {
    const parsed = new URL(rawParam);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    inputUrls.value = parsed.toString();
    selectScanMode.value = 'companion';
    runMultiPageScan();
  } catch {
    // ignore malformed URL param
  }
})();
