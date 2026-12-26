// downloader/downloader.js
// Universal HLS (.m3u8) & MPEG-DASH (.mpd) Stream Downloader with native MP4 remuxing & dual-track muxing.

import { parseM3U8 } from '../shared/hls-parser.js';
import { parseMPD } from '../shared/dash-parser.js';
import {
  buildSuggestedFilename,
  formatBytes,
  formatDuration,
  buildCliCommands
} from '../shared/media-utils.js';
import { vttToSrt, mergeVttChunks } from '../shared/subtitle-utils.js';
import { applyTabHeaderRule, removeHeaderRule } from '../shared/dnr-rules.js';
import { getSettings, DEFAULT_SETTINGS } from '../shared/settings.js';
import { DualTrackDownloadJob } from './hls-engine.js';
import { initTheme } from '../shared/theme.js';

initTheme(document.getElementById('btn-theme'));

const protocolPill = document.getElementById('protocol-pill');
const inputUrl = document.getElementById('input-url');
const inputTitle = document.getElementById('input-title');
const inputReferer = document.getElementById('input-referer');
const btnAnalyze = document.getElementById('btn-analyze');
const btnCopyFfmpeg = document.getElementById('btn-copy-ffmpeg');
const btnCopyYtdlp = document.getElementById('btn-copy-ytdlp');

const alertBox = document.getElementById('alert-box');
const masterSection = document.getElementById('master-section');
const variantListEl = document.getElementById('variant-list');
const variantCountEl = document.getElementById('variant-count');

const audioTrackBox = document.getElementById('audio-track-box');
const selectAudioTrack = document.getElementById('select-audio-track');
const btnDownloadAudioOnly = document.getElementById('btn-download-audio-only');

const subtitlesBox = document.getElementById('subtitles-box');
const subtitlesListEl = document.getElementById('subtitles-list');

const mediaSection = document.getElementById('media-section');
const streamBadge = document.getElementById('stream-badge');
const statSegments = document.getElementById('stat-segments');
const statDuration = document.getElementById('stat-duration');
const statContainer = document.getElementById('stat-container');
const statCrypto = document.getElementById('stat-crypto');
const mediaWarning = document.getElementById('media-warning');

const selectThreads = document.getElementById('select-threads');
const chkRemuxMp4 = document.getElementById('chk-remux-mp4');
const chkMergeAudio = document.getElementById('chk-merge-audio');
const mergeAudioWrap = document.getElementById('merge-audio-wrap');
const chkDiskStream = document.getElementById('chk-disk-stream');
const diskStreamWrap = document.getElementById('disk-stream-wrap');

const btnStart = document.getElementById('btn-start');
const btnPause = document.getElementById('btn-pause');
const btnCancel = document.getElementById('btn-cancel');

const progressBox = document.getElementById('progress-box');
const progressStatus = document.getElementById('progress-status');
const progressPercent = document.getElementById('progress-percent');
const progressFill = document.getElementById('progress-fill');
const progressSegments = document.getElementById('progress-segments');
const progressBytes = document.getElementById('progress-bytes');
const progressSpeed = document.getElementById('progress-speed');
const progressEta = document.getElementById('progress-eta');
const toastEl = document.getElementById('toast');

let currentTabId = null;
let activeRuleId = null;
let initialJobOrigin = '';
let currentOrigin = '';
let currentDocumentUrl = '';
let currentInitiator = '';
let currentAuthorization = '';
let currentSourceTabId = -1;
let currentSourceFrameId = 0;
let currentSyntheticKey = '';
let currentProtocol = 'hls'; // 'hls' | 'dash'
let settings = { ...DEFAULT_SETTINGS };

let hlsMaster = null;
let dashManifest = null;
let selectedVariant = null; // HLS variant or DASH video track
let activeVideoPlaylist = null;
let availableAudioTracks = []; // Normalized: [{ label, url?, playlist? }]
let activeJob = null;
let toastTimer = null;

if (typeof window.showSaveFilePicker !== 'function') {
  diskStreamWrap.classList.add('hidden');
}

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add('hidden'), 2800);
}

function showAlert(message, type = 'info') {
  if (!message) {
    alertBox.className = 'alert hidden';
    alertBox.textContent = '';
    return;
  }
  alertBox.className = `alert ${type}`;
  alertBox.textContent = message;
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${label} copiado!`);
  } catch {
    showToast('Falha ao copiar texto.');
  }
}

function getOriginOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function collectScopedUrls(extraUrls = []) {
  const urls = [];
  const mainUrl = inputUrl.value.trim();
  if (mainUrl) urls.push(mainUrl);
  for (const u of extraUrls || []) {
    if (u) urls.push(u);
  }
  return urls;
}

function collectPlaylistUrls(...playlists) {
  const urls = [];
  if (selectedVariant?.url) urls.push(selectedVariant.url);
  for (const pl of playlists) {
    if (!pl) continue;
    if (pl.initSegment?.uri) urls.push(pl.initSegment.uri);
    for (const seg of pl.segments || []) {
      if (seg?.uri) urls.push(seg.uri);
      if (seg?.key?.uri) urls.push(seg.key.uri);
      if (seg?.map?.uri) urls.push(seg.map.uri);
    }
  }
  return urls;
}

async function syncHeaderRule(extraUrls = []) {
  if (activeRuleId) {
    await removeHeaderRule(activeRuleId);
    activeRuleId = null;
  }
  const referer = inputReferer.value.trim();
  const scopedUrls = collectScopedUrls(extraUrls);
  // Only attach Origin when actually captured; never invent a fake Origin that may trigger HTTP 403
  if (currentTabId !== null && (referer || currentOrigin || currentAuthorization)) {
    activeRuleId = await applyTabHeaderRule(currentTabId, {
      referer,
      origin: currentOrigin,
      authorization: currentAuthorization,
      urls: scopedUrls
    });
  }
}

async function fetchManifestText(url) {
  if (chrome?.runtime?.sendMessage) {
    const res = await new Promise((resolve) => {
      chrome.runtime.sendMessage(
        {
          action: 'FETCH_MANIFEST_TEXT',
          url,
          referer: inputReferer.value.trim(),
          origin: currentOrigin,
          documentUrl: currentDocumentUrl,
          initiator: currentInitiator,
          authorization: currentAuthorization,
          tabId: currentSourceTabId,
          frameId: currentSourceFrameId
        },
        (r) => resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : (r || { ok: false }))
      );
    });
    if (res.ok && res.text) {
      return { text: res.text, finalUrl: res.finalUrl || url };
    }
    throw new Error(res.error || 'Erro ao carregar manifesto.');
  }

  let response;
  try {
    response = await fetch(url, { credentials: 'include' });
  } catch {
    response = await fetch(url, { credentials: 'omit' });
  }
  if (!response.ok) {
    throw new Error(`Servidor retornou HTTP ${response.status} ao carregar o manifesto.`);
  }
  return {
    text: await response.text(),
    finalUrl: response.url || url
  };
}

function updateCliButtons() {
  const url = inputUrl.value.trim();
  const show = Boolean(url) && !url.startsWith('blob:');
  btnCopyFfmpeg.classList.toggle('hidden', !show);
  btnCopyYtdlp.classList.toggle('hidden', !show);
}

function updateOutputLabels() {
  if (!activeVideoPlaylist) return;
  const hasSeparateAudio = availableAudioTracks.length > 0 && chkMergeAudio.checked && !chkDiskStream.checked;
  const willRemux = chkRemuxMp4.checked && !chkDiskStream.checked && activeVideoPlaylist.container !== 'webm';

  if (hasSeparateAudio && activeVideoPlaylist.container !== 'webm') {
    statContainer.textContent = 'MP4 (Vídeo + Áudio)';
    btnStart.textContent = 'Baixar vídeo completo (.mp4)';
  } else if (willRemux) {
    statContainer.textContent = 'MP4 (Remux buscável)';
    btnStart.textContent = 'Baixar vídeo (.mp4)';
  } else {
    const ext = activeVideoPlaylist.container || 'ts';
    statContainer.textContent = `${ext.toUpperCase()} (Original)`;
    btnStart.textContent = `Baixar vídeo (.${ext})`;
  }
}

function renderSubtitlesList(tracks) {
  if (!tracks || tracks.length === 0) {
    subtitlesBox.classList.add('hidden');
    return;
  }
  subtitlesBox.classList.remove('hidden');
  subtitlesListEl.innerHTML = '';

  for (const sub of tracks) {
    const btn = document.createElement('button');
    btn.className = 'btn btn-secondary';
    btn.textContent = `⬇ ${sub.name || sub.language || 'Legenda'} (.srt)`;
    btn.addEventListener('click', () => downloadManifestSubtitle(sub, btn));
    subtitlesListEl.appendChild(btn);
  }
}

async function downloadManifestSubtitle(sub, btn) {
  if (!sub?.url) return;
  btn.disabled = true;
  try {
    await syncHeaderRule();
    const { text, finalUrl } = await fetchManifestText(sub.url);
    let finalVtt = text;

    // If HLS subtitle playlist (.m3u8), fetch and merge all VTT cue segments
    if (text.trim().includes('#EXTM3U')) {
      const subPlaylist = parseM3U8(text, finalUrl);
      const chunks = [];
      for (const seg of subPlaylist.segments) {
        const res = await fetchManifestText(seg.uri);
        chunks.push(res.text);
      }
      finalVtt = mergeVttChunks(chunks);
    }

    const srt = vttToSrt(finalVtt);
    const blob = new Blob([srt || finalVtt], { type: 'text/plain;charset=utf-8' });
    const ext = srt ? 'srt' : 'vtt';
    const filename = buildSuggestedFilename({
      pageTitle: inputTitle.value.trim(),
      url: sub.url,
      ext,
      variantLabel: sub.language || sub.name || 'legenda'
    });
    await triggerBlobDownload(blob, filename);
    showToast(`Legenda salva: ${filename}`);
  } catch (err) {
    showToast(err?.message || 'Erro ao baixar legenda.');
  } finally {
    btn.disabled = false;
  }
}

function renderAudioSelector(tracks) {
  availableAudioTracks = tracks || [];
  if (availableAudioTracks.length === 0) {
    audioTrackBox.classList.add('hidden');
    mergeAudioWrap.classList.add('hidden');
    return;
  }

  audioTrackBox.classList.remove('hidden');
  mergeAudioWrap.classList.remove('hidden');
  selectAudioTrack.innerHTML = '';

  availableAudioTracks.forEach((t, idx) => {
    const opt = document.createElement('option');
    opt.value = String(idx);
    opt.textContent = t.label;
    if (t.isDefault || idx === 0) opt.selected = t.isDefault || idx === 0;
    selectAudioTrack.appendChild(opt);
  });
}

function renderMediaDetails(playlist) {
  activeVideoPlaylist = playlist;
  mediaSection.classList.remove('hidden');

  streamBadge.textContent = playlist.isLive ? 'AO VIVO (LIVE)' : 'VOD';
  streamBadge.className = playlist.isLive ? 'pill-badge live' : 'pill-badge';

  statSegments.textContent = String(playlist.segments.length);
  statDuration.textContent = formatDuration(playlist.totalDuration) || '—';

  if (playlist.hasDrm) {
    statCrypto.textContent = 'DRM (bloqueado)';
  } else if (playlist.isEncrypted) {
    statCrypto.textContent = 'AES-128 (automático)';
  } else {
    statCrypto.textContent = 'Nenhuma';
  }

  mediaWarning.className = 'inline-warn hidden';
  mediaWarning.textContent = '';
  btnStart.disabled = false;

  if (playlist.hasDrm) {
    mediaWarning.className = 'inline-warn danger';
    mediaWarning.textContent = `DRM detectado (${playlist.drmMethods.join(', ')}). Conteúdos protegidos por DRM não podem ser descriptografados por softwares legítimos.`;
    btnStart.disabled = true;
  } else if (playlist.isLive) {
    mediaWarning.className = 'inline-warn';
    mediaWarning.textContent = 'Transmissão ao vivo detectada. O download capturará a janela atual de segmentos disponíveis na playlist.';
  } else if (playlist.container === 'webm' && availableAudioTracks.length > 0) {
    mediaWarning.className = 'inline-warn';
    mediaWarning.textContent = 'Esta variante usa WebM (VP9/AV1). Se houver áudio separado, prefira uma variante MP4 acima ou use "Copiar FFmpeg" para mesclar.';
  }

  updateOutputLabels();
}

function renderVariantCards(items, onSelect) {
  masterSection.classList.remove('hidden');
  variantListEl.innerHTML = '';
  variantCountEl.textContent = `${items.length} ${items.length === 1 ? 'qualidade' : 'qualidades'}`;

  items.forEach((v, idx) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'variant-card';
    card.dataset.index = String(idx);

    const title = document.createElement('div');
    title.className = 'variant-title';
    title.textContent = v.label || `Qualidade ${idx + 1}`;

    const sub = document.createElement('div');
    sub.className = 'variant-sub';
    const parts = [];
    if (v.resolution) parts.push(`${v.resolution.width}×${v.resolution.height}`);
    if (v.codecs) parts.push(v.codecs);
    sub.textContent = parts.join(' · ') || v.url || '';
    sub.title = v.url || '';

    card.append(title, sub);
    card.addEventListener('click', () => onSelect(idx));
    variantListEl.appendChild(card);
  });
}

function highlightSelectedVariant(index) {
  for (const el of variantListEl.querySelectorAll('.variant-card')) {
    el.classList.toggle('selected', Number(el.dataset.index) === index);
  }
}

async function selectHlsVariant(index) {
  if (!hlsMaster?.variants[index]) return;
  selectedVariant = hlsMaster.variants[index];
  highlightSelectedVariant(index);

  const rawAudio = selectedVariant.audioTracks?.length
    ? selectedVariant.audioTracks
    : (hlsMaster.audioTracks || []);

  renderAudioSelector(
    rawAudio.map((a) => ({
      label: [a.name, a.language ? `(${a.language})` : '', a.isDefault ? '· padrão' : ''].filter(Boolean).join(' '),
      url: a.url,
      isDefault: a.isDefault
    }))
  );

  showAlert('Carregando lista de segmentos HLS...', 'info');
  mediaSection.classList.add('hidden');
  try {
    const { text, finalUrl } = await fetchManifestText(selectedVariant.url);
    const parsed = parseM3U8(text, finalUrl);
    if (parsed.type === 'master') {
      await handleParsedHls(parsed);
      return;
    }
    renderMediaDetails(parsed);
    showAlert('', 'info');
  } catch (err) {
    showAlert(err?.message || 'Erro ao carregar variante HLS.', 'error');
  }
}

function selectDashTrack(index) {
  if (!dashManifest?.videoTracks[index]) return;
  selectedVariant = dashManifest.videoTracks[index];
  highlightSelectedVariant(index);

  renderAudioSelector(
    (dashManifest.audioTracks || []).map((a, i) => ({
      label: a.name,
      playlist: a.playlist,
      isDefault: i === 0
    }))
  );

  renderMediaDetails(selectedVariant.playlist);
  showAlert('', 'info');
}

async function handleParsedHls(parsed, preselectUrl = '') {
  currentProtocol = 'hls';
  protocolPill.textContent = 'HLS (.m3u8)';
  protocolPill.className = 'pill-badge';

  if (parsed.type === 'master') {
    hlsMaster = parsed;
    renderSubtitlesList(parsed.subtitleTracks || []);
    renderVariantCards(parsed.variants, selectHlsVariant);

    if (parsed.variants.length > 0) {
      let targetIdx = 0;
      if (preselectUrl) {
        const found = parsed.variants.findIndex((v) => v.url === preselectUrl);
        if (found >= 0) targetIdx = found;
      }
      await selectHlsVariant(targetIdx);
    } else {
      showAlert('A playlist master não listou nenhuma variante reproduzível.', 'error');
    }
  } else {
    renderAudioSelector([]);
    renderSubtitlesList([]);
    renderMediaDetails(parsed);
    showAlert('', 'info');
  }
}

function handleParsedDash(parsed, preselectTrackId = '') {
  currentProtocol = 'dash';
  dashManifest = parsed;
  protocolPill.textContent = 'MPEG-DASH (.mpd)';
  protocolPill.className = 'pill-badge dash';

  renderSubtitlesList(parsed.subtitleTracks || []);

  if (parsed.videoTracks.length > 0) {
    renderVariantCards(parsed.videoTracks, selectDashTrack);
    let targetIdx = 0;
    if (preselectTrackId) {
      const found = parsed.videoTracks.findIndex((t) => t.id === preselectTrackId);
      if (found >= 0) targetIdx = found;
    }
    selectDashTrack(targetIdx);
  } else if (parsed.audioTracks.length > 0) {
    // Audio-only DASH
    renderAudioSelector([]);
    renderMediaDetails(parsed.audioTracks[0].playlist);
    showAlert('', 'info');
  } else {
    showAlert('O manifesto DASH não contém nenhuma faixa reproduzível.', 'error');
  }
}

async function analyzeStream({ preselectUrl = '', preselectTrackId = '' } = {}) {
  const url = inputUrl.value.trim();
  if (!url && !currentSyntheticKey) {
    showAlert('Informe uma URL http(s) válida (.m3u8 ou .mpd).', 'error');
    return false;
  }

  // Clear captured auth/source context when user switches to a different origin so tokens never leak.
  const nextOrigin = getOriginOf(url);
  if (nextOrigin && initialJobOrigin && nextOrigin !== initialJobOrigin) {
    currentAuthorization = '';
    currentOrigin = '';
    currentDocumentUrl = '';
    currentInitiator = '';
    currentSourceTabId = -1;
    currentSourceFrameId = 0;
    initialJobOrigin = nextOrigin;
  } else if (nextOrigin && !initialJobOrigin) {
    initialJobOrigin = nextOrigin;
  }

  btnAnalyze.disabled = true;
  masterSection.classList.add('hidden');
  mediaSection.classList.add('hidden');
  progressBox.classList.add('hidden');
  hlsMaster = null;
  dashManifest = null;
  selectedVariant = null;
  activeVideoPlaylist = null;
  availableAudioTracks = [];
  updateCliButtons();
  showAlert('Analisando manifesto do stream...', 'info');

  try {
    await syncHeaderRule([url]);

    let text = '';
    let finalUrl = url;

    if (currentSyntheticKey && chrome?.storage?.session) {
      const stored = await chrome.storage.session.get(currentSyntheticKey);
      if (stored[currentSyntheticKey]) {
        text = stored[currentSyntheticKey].text;
        finalUrl = stored[currentSyntheticKey].baseUrl || url;
      }
    }

    if (!text) {
      const fetched = await fetchManifestText(url);
      text = fetched.text;
      finalUrl = fetched.finalUrl;
    }

    const trimmed = text.trim();
    if (/<MPD[\s>]/i.test(trimmed)) {
      const parsedDash = parseMPD(text, finalUrl);
      handleParsedDash(parsedDash, preselectTrackId);
    } else {
      const parsedHls = parseM3U8(text, finalUrl);
      await handleParsedHls(parsedHls, preselectUrl);
    }
    return true;
  } catch (err) {
    showAlert(err?.message || 'Não foi possível analisar o stream. Verifique a URL ou o Referer.', 'error');
    return false;
  } finally {
    btnAnalyze.disabled = false;
  }
}

async function resolveSelectedAudioPlaylist() {
  if (availableAudioTracks.length === 0) return null;
  const idx = Number(selectAudioTrack.value) || 0;
  const chosen = availableAudioTracks[idx];
  if (!chosen) return null;

  if (chosen.playlist) return chosen.playlist;
  if (chosen.url) {
    const { text, finalUrl } = await fetchManifestText(chosen.url);
    const parsed = parseM3U8(text, finalUrl);
    if (parsed.type === 'media') {
      if (parsed.container === 'mp4') parsed.container = 'm4a';
      return parsed;
    }
  }
  return null;
}

function buildTargetFilename(ext, suffixLabel = '') {
  const variantLabel = suffixLabel || selectedVariant?.resolution?.label || '';
  return buildSuggestedFilename({
    pageTitle: inputTitle.value.trim(),
    url: inputUrl.value.trim(),
    ext,
    variantLabel,
    template: settings.filenameTemplate
  });
}

async function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  try {
    if (chrome?.downloads?.download) {
      const downloadId = await chrome.downloads.download({
        url: objectUrl,
        filename,
        saveAs: false,
        conflictAction: 'uniquify'
      });
      if (chrome.downloads.onChanged && downloadId !== undefined) {
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          clearTimeout(fallbackTimer);
          chrome.downloads.onChanged.removeListener(onChanged);
          URL.revokeObjectURL(objectUrl);
        };
        const onChanged = (delta) => {
          if (delta.id === downloadId && (delta.state?.current === 'complete' || delta.state?.current === 'interrupted')) {
            cleanup();
          }
        };
        const fallbackTimer = setTimeout(cleanup, 600_000);
        chrome.downloads.onChanged.addListener(onChanged);
      } else {
        setTimeout(() => URL.revokeObjectURL(objectUrl), 600_000);
      }
    } else {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    }
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

async function startDownload({ audioOnly = false } = {}) {
  if (!activeVideoPlaylist || activeJob) return;

  btnStart.disabled = true;
  btnDownloadAudioOnly.disabled = true;
  btnAnalyze.disabled = true;

  try {
    await syncHeaderRule(collectPlaylistUrls(activeVideoPlaylist));

    let videoPlaylist = activeVideoPlaylist;
    let audioPlaylist = null;

    if (audioOnly) {
      showAlert('Carregando faixa de áudio...', 'info');
      const aPl = await resolveSelectedAudioPlaylist();
      if (!aPl) {
        showAlert('Não foi possível carregar a faixa de áudio.', 'error');
        return;
      }
      videoPlaylist = aPl;
    } else if (availableAudioTracks.length > 0 && chkMergeAudio.checked && !chkDiskStream.checked) {
      showAlert('Preparando faixa de áudio para mesclagem automática...', 'info');
      audioPlaylist = await resolveSelectedAudioPlaylist();
    }

    await syncHeaderRule(collectPlaylistUrls(videoPlaylist, audioPlaylist));

    let streamWriter = null;
    const rawDiskMode = !audioOnly && !audioPlaylist && chkDiskStream.checked && typeof window.showSaveFilePicker === 'function';
    if (rawDiskMode) {
      try {
        const ext = videoPlaylist.container || 'ts';
        const handle = await window.showSaveFilePicker({
          suggestedName: buildTargetFilename(ext),
          types: [{ description: 'Arquivo de mídia', accept: { 'application/octet-stream': [`.${ext}`] } }]
        });
        streamWriter = await handle.createWritable();
      } catch (err) {
        if (err?.name === 'AbortError') return;
        showAlert(`Erro ao abrir arquivo em disco: ${err.message}`, 'error');
        return;
      }
    }

    btnPause.classList.remove('hidden');
    btnCancel.classList.remove('hidden');
    btnPause.textContent = 'Pausar';
    progressBox.classList.remove('hidden');
    showAlert('', 'info');

    activeJob = new DualTrackDownloadJob({
      videoPlaylist,
      audioPlaylist,
      options: {
        concurrency: Number(selectThreads.value) || 5,
        remuxToMp4: !rawDiskMode && chkRemuxMp4.checked,
        streamWriter,
        onProgress: (p) => {
          progressPercent.textContent = `${p.percent}%`;
          progressFill.style.width = `${p.percent}%`;
          progressSegments.textContent = `${p.completed} / ${p.total} segmentos${p.failed > 0 ? ` (${p.failed} falhas)` : ''}`;
          progressBytes.textContent = formatBytes(p.downloadedBytes);
          progressSpeed.textContent = p.speedBps > 0 ? `${formatBytes(p.speedBps)}/s` : '—';
          progressEta.textContent = p.etaSeconds !== null && p.speedBps > 0 ? `ETA ${formatDuration(p.etaSeconds)}` : 'ETA —';

          if (p.status === 'paused') progressStatus.textContent = 'Pausado';
          else if (p.status === 'cancelled') progressStatus.textContent = 'Cancelado';
          else if (p.phase === 'muxing') progressStatus.textContent = 'Remuxando / Mesclando em MP4...';
          else if (p.phase === 'audio') progressStatus.textContent = 'Baixando faixa de áudio...';
          else if (p.phase === 'video') progressStatus.textContent = 'Baixando faixa de vídeo...';
          else if (p.status === 'completed') progressStatus.textContent = 'Finalizando...';
          else progressStatus.textContent = 'Baixando segmentos...';
        }
      }
    });

    const result = await activeJob.run();
    const outExt = audioOnly && result.ext === 'mp4' ? 'm4a' : (result.ext || 'mp4');
    const filename = buildTargetFilename(outExt, audioOnly ? 'audio' : '');

    if (result.mode === 'blob' && result.blob) {
      await triggerBlobDownload(result.blob, filename);
      // If dual-track fallback returned an unmerged audioBlob (e.g. WebM), save audio too!
      if (result.audioBlob) {
        const audioFilename = buildTargetFilename(audioPlaylist?.container || 'weba', 'audio');
        await triggerBlobDownload(result.audioBlob, audioFilename);
      }
    }

    progressStatus.textContent = 'Download concluído ✓';
    const extra = [
      result.remuxed ? 'Remux MP4 concluído sem perda de qualidade.' : '',
      result.warning || '',
      result.failed > 0 ? `Atenção: ${result.failed}/${result.total} segmentos falharam.` : ''
    ].filter(Boolean).join(' ');

    showAlert(`Arquivo "${filename}" salvo (${formatBytes(result.downloadedBytes)}). ${extra}`.trim(), 'success');
  } catch (err) {
    if (err?.name === 'AbortError') {
      showAlert('Download cancelado pelo usuário.', 'info');
    } else {
      showAlert(err?.message || 'Erro durante o download.', 'error');
    }
  } finally {
    activeJob = null;
    btnStart.disabled = Boolean(activeVideoPlaylist?.hasDrm);
    btnDownloadAudioOnly.disabled = false;
    btnAnalyze.disabled = false;
    btnPause.classList.add('hidden');
    btnCancel.classList.add('hidden');
  }
}

// ---------- Events ----------

btnAnalyze.addEventListener('click', () => {
  currentSyntheticKey = '';
  analyzeStream();
});

inputUrl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    currentSyntheticKey = '';
    analyzeStream();
  }
});

chkRemuxMp4.addEventListener('change', updateOutputLabels);
chkMergeAudio.addEventListener('change', updateOutputLabels);
chkDiskStream.addEventListener('change', () => {
  chkRemuxMp4.disabled = chkDiskStream.checked;
  chkMergeAudio.disabled = chkDiskStream.checked;
  updateOutputLabels();
});

btnStart.addEventListener('click', () => startDownload({ audioOnly: false }));
btnDownloadAudioOnly.addEventListener('click', () => startDownload({ audioOnly: true }));

btnPause.addEventListener('click', () => {
  if (!activeJob) return;
  if (activeJob.paused) {
    activeJob.resume();
    btnPause.textContent = 'Pausar';
  } else {
    activeJob.pause();
    btnPause.textContent = 'Retomar';
  }
});

btnCancel.addEventListener('click', () => {
  if (activeJob) activeJob.cancel();
});

btnCopyFfmpeg.addEventListener('click', () => {
  const targetUrl =
    currentProtocol === 'dash' || selectedVariant?.hasSeparateAudio
      ? inputUrl.value.trim()
      : (selectedVariant?.url || inputUrl.value.trim());
  const cli = buildCliCommands({
    url: targetUrl,
    referer: inputReferer.value.trim(),
    origin: currentOrigin,
    pageTitle: inputTitle.value.trim(),
    type: currentProtocol,
    ext: 'mp4'
  });
  copyText(cli.ffmpeg, 'Comando FFmpeg');
});

btnCopyYtdlp.addEventListener('click', () => {
  const cli = buildCliCommands({
    url: inputUrl.value.trim(),
    referer: inputReferer.value.trim(),
    origin: currentOrigin,
    pageTitle: inputTitle.value.trim(),
    type: currentProtocol,
    ext: 'mp4'
  });
  copyText(cli.ytdlp, 'Comando yt-dlp');
});

window.addEventListener('beforeunload', () => {
  if (activeJob) activeJob.cancel();
  if (activeRuleId) removeHeaderRule(activeRuleId);
});

// ---------- Init ----------

async function init() {
  settings = await getSettings();
  chkRemuxMp4.checked = settings.autoRemuxMp4 !== false;
  chkMergeAudio.checked = settings.autoMergeAudio !== false;
  selectThreads.value = String(settings.defaultThreads || 5);

  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab?.id !== undefined) currentTabId = tab.id;
  } catch {
    // Non-extension preview fallback
  }

  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('job');

  if (jobId && chrome?.storage?.session) {
    const key = `stream_${jobId}`;
    const stored = await chrome.storage.session.get(key);
    const job = stored[key];
    if (job) {
      inputUrl.value = job.url || '';
      initialJobOrigin = getOriginOf(job.url || '');
      inputTitle.value = job.pageTitle || '';
      inputReferer.value = job.referer || '';
      currentOrigin = job.origin || '';
      currentDocumentUrl = job.documentUrl || '';
      currentInitiator = job.initiator || '';
      currentAuthorization = job.authorization || '';
      currentSourceTabId = job.tabId ?? -1;
      currentSourceFrameId = job.frameId ?? 0;
      currentSyntheticKey = job.syntheticKey || '';
      await chrome.storage.session.remove(key);
      updateCliButtons();

      const ok = await analyzeStream({
        preselectUrl: job.preselectedVariantUrl || '',
        preselectTrackId: job.preselectedTrackId || ''
      });
      if (ok && job.autoStart && activeVideoPlaylist && !activeVideoPlaylist.hasDrm) {
        await startDownload({ audioOnly: false });
      }
    }
  }
}

init();
