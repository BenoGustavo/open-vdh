// companion/host.mjs
// Cross-platform Chrome Native Messaging host for OpenVDH v3.1 Companion App.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { vttToSrt } from '../shared/subtitle-utils.js';
import {
  uploadBlobToGoogleDrive,
  inferDriveMimeType,
  scrubSensitiveTokens
} from '../shared/gdrive-client.js';
import { parseYouTubeUrl } from '../shared/youtube-utils.js';
import {
  isMainModule,
  detectBinaries,
  buildChildEnv,
  ALLOWED_PRESETS,
  validateHttpUrl,
  sanitizeFilenameLeaf,
  sanitizeSubfolderName,
  validateSubtitleLang,
  validateFormatId,
  validateDriveFolderId,
  assertSafeDestinationPath,
  normalizeProbeJson,
  normalizePlaylistJson,
  buildProbeArgs,
  buildPlaylistProbeArgs,
  buildDownloadArgs,
  buildSubtitleArgs,
  createProgressTracker,
  parseProgressLine,
  mapYtdlpError
} from './ytdlp.mjs';

// Must redirect stdout console logging before anything can corrupt framed Native Messaging output.
console.log = (...args) => console.error(...args);

export const MAX_INBOUND_BYTES = 1024 * 1024;
export const MAX_OUTBOUND_BYTES = 950 * 1024;

const HOST_VERSION = '3.1.1';
const MAX_CONCURRENT_DOWNLOADS = 3;
const MAX_PENDING_PROBES = 16;
const MAX_CONCURRENT_PROBES = 2;
const MAX_BATCH_ITEMS = 250;
const PROBE_TIMEOUT_MS = 45_000;
const PLAYLIST_PROBE_TIMEOUT_MS = 90_000;
const KEEPALIVE_INTERVAL_MS = 15_000;
const PROGRESS_THROTTLE_MS = 350;
const STDERR_TAIL_LIMIT = 16 * 1024;
const ALLOWED_DESTINATIONS = new Set(['local', 'gdrive', 'both']);

/**
 * Encodes a JS object as a UInt32LE-prefixed Native Messaging frame capped at `maxBytes`.
 */
export function encodeNativeMessage(obj, maxBytes = MAX_OUTBOUND_BYTES) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > maxBytes) {
    const err = new Error(`Mensagem excede o limite de ${maxBytes} bytes do Native Messaging.`);
    err.code = 'ERR_NATIVE_MSG_TOO_LARGE';
    throw err;
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Attaches a length-prefixed Native Messaging decoder to a readable stream.
 */
export function createNativeReader(stream, onMessage, onError = () => {}) {
  let buf = Buffer.alloc(0);

  const onData = (chunk) => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buf = buf.length === 0 ? incoming : Buffer.concat([buf, incoming]);

    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len === 0 || len > MAX_INBOUND_BYTES) {
        buf = Buffer.alloc(0);
        onError(new Error(`Tamanho de frame Native Messaging inválido: ${len}`));
        break;
      }
      if (buf.length < 4 + len) break;

      const slice = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg;
      try {
        msg = JSON.parse(slice.toString('utf8'));
      } catch (err) {
        onError(new Error(`JSON inválido no frame Native Messaging: ${err?.message || err}`));
        continue;
      }
      onMessage(msg);
    }
  };

  stream.on('data', onData);
  return {
    detach: () => stream.removeListener('data', onData)
  };
}

/**
 * Serialized Native Messaging writer honoring stream backpressure and outbound byte cap.
 */
export function createNativeWriter(stream, { maxBytes = MAX_OUTBOUND_BYTES } = {}) {
  let tail = Promise.resolve();

  const writeRaw = (frame) =>
    new Promise((resolve) => {
      if (!stream || stream.destroyed || stream.writableEnded) {
        resolve();
        return;
      }
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        stream.removeListener('drain', done);
        stream.removeListener('error', done);
        stream.removeListener('close', done);
        resolve();
      };
      stream.once('error', done);
      stream.once('close', done);
      try {
        const ok = stream.write(frame);
        if (ok) {
          done();
        } else {
          stream.once('drain', done);
        }
      } catch {
        done();
      }
    });

  return {
    write(obj) {
      let frame;
      try {
        frame = encodeNativeMessage(obj, maxBytes);
      } catch (err) {
        return Promise.reject(err);
      }
      const next = tail.then(() => writeRaw(frame));
      tail = next.catch(() => {});
      return next;
    },
    flush() {
      return tail;
    }
  };
}

function createDiskSliceBlob(filePath, size, mimeType) {
  let handlePromise = null;
  return {
    size,
    type: mimeType,
    async slice(start, end) {
      const length = Math.max(0, end - start);
      if (length === 0) return Buffer.alloc(0);
      if (!handlePromise) handlePromise = fsp.open(filePath, 'r');
      const fh = await handlePromise;
      const out = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await fh.read(out, offset, length - offset, start + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return offset === length ? out : out.subarray(0, offset);
    },
    async close() {
      if (!handlePromise) return;
      const pending = handlePromise;
      handlePromise = null;
      try {
        const fh = await pending;
        await fh.close();
      } catch {
        // ignore close failure
      }
    }
  };
}

async function fileExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Safely moves a completed temp file into `downloadsDir[/subfolder]` avoiding overwrites
 * (` (2)`, ` (3)`) and handling cross-drive `EXDEV` moves via `copyFile + unlink`.
 */
export async function deliverLocalFile({
  srcPath,
  downloadsDir,
  subfolder = '',
  filenameLeaf,
  ext = '',
  linkFn = fsp.link,
  renameFn = null
}) {
  const safeSub = sanitizeSubfolderName(subfolder);
  const targetDir = safeSub
    ? assertSafeDestinationPath(downloadsDir, path.join(downloadsDir, safeSub))
    : path.resolve(downloadsDir);
  await fsp.mkdir(targetDir, { recursive: true });

  const cleanExt = ext
    ? (ext.startsWith('.') ? ext : `.${ext}`).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12)
    : '';
  const safeExt = cleanExt && /^\.[a-zA-Z0-9]+$/.test(cleanExt) ? cleanExt : '';
  const maxLeaf = Math.max(10, 100 - safeExt.length);
  const safeLeaf = sanitizeFilenameLeaf(filenameLeaf, maxLeaf);

  const atomicMove = async (src, dest) => {
    if (typeof renameFn === 'function') {
      if (await fileExists(dest)) {
        const e = new Error('Destination exists');
        e.code = 'EEXIST';
        throw e;
      }
      await renameFn(src, dest);
      return;
    }
    await linkFn(src, dest);
    await fsp.unlink(src);
  };

  for (let n = 1; n < 10_000; n++) {
    const suffix = n === 1 ? '' : ` (${n})`;
    const candidateName = `${sanitizeFilenameLeaf(safeLeaf, Math.max(1, maxLeaf - suffix.length))}${suffix}${safeExt}`;
    const destPath = assertSafeDestinationPath(downloadsDir, path.join(targetDir, candidateName));

    try {
      await atomicMove(srcPath, destPath);
      return destPath;
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOTSUP') {
        try {
          await fsp.copyFile(srcPath, destPath, fs.constants.COPYFILE_EXCL);
        } catch (copyErr) {
          if (copyErr?.code === 'EEXIST') continue;
          throw copyErr;
        }
        await fsp.unlink(srcPath);
        return destPath;
      }
      throw err;
    }
  }
  throw new Error('Não foi possível encontrar um nome disponível na pasta de Downloads.');
}

function waitForClose(emitter, timeoutMs) {
  return new Promise((resolve) => {
    if (!emitter || emitter.exitCode !== null || emitter.signalCode !== null) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (closed) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      emitter.removeListener('close', onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    emitter.once('close', onClose);
  });
}

/**
 * Kills a spawned child process and all of its descendants cleanly on Windows and POSIX.
 */
export async function killProcessTree(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  if (process.platform === 'win32') {
    let fallbackKill = false;
    await new Promise((resolve) => {
      let killer;
      let done = false;
      const finish = (needFallback) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (needFallback) fallbackKill = true;
        resolve();
      };
      try {
        killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore'
        });
      } catch {
        finish(true);
        return;
      }
      const timer = setTimeout(() => {
        try { killer.kill('SIGKILL'); } catch { /* ignore */ }
        finish(true);
      }, 1500);
      timer.unref?.();
      killer.once('error', () => finish(true));
      killer.once('close', (code) => finish(code !== 0));
    });
    if (fallbackKill || (child.exitCode === null && child.signalCode === null)) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    await waitForClose(child, 3000);
    return;
  }

  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }
  const closed = await waitForClose(child, 3000);
  if (!closed && child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    await waitForClose(child, 1000);
  }
}

async function createJobTempDir() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'openvdh-'));
  if (process.platform !== 'win32') {
    await fsp.chmod(dir, 0o700).catch(() => {});
  }
  return dir;
}

async function cleanupTempDir(dir) {
  if (!dir) return;
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }).catch(() => {});
}

async function findDownloadedFile(tmpDir, printedPath, prefix) {
  if (printedPath) {
    try {
      const safePath = assertSafeDestinationPath(tmpDir, printedPath);
      const st = await fsp.stat(safePath);
      if (st.isFile()) return safePath;
    } catch {
      // Fallback to directory scan below
    }
  }
  const entries = await fsp.readdir(tmpDir).catch(() => []);
  const files = [];
  for (const name of entries) {
    if (/\.(part|ytdl|temp)$/i.test(name)) continue;
    const full = path.join(tmpDir, name);
    try {
      if ((await fsp.stat(full)).isFile()) files.push({ name, full });
    } catch {
      // ignore
    }
  }
  if (prefix) {
    const matched = files.find((f) => f.name.startsWith(prefix));
    if (matched) return matched.full;
  }
  return files[0]?.full || null;
}

function appendTail(prev, chunk) {
  const next = prev + chunk;
  return next.length > STDERR_TAIL_LIMIT ? next.slice(-STDERR_TAIL_LIMIT) : next;
}

function createLinePump(onLine) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  return {
    push(chunk) {
      buffer += decoder.write(chunk);
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    },
    end() {
      buffer += decoder.end();
      const tail = buffer.replace(/\r$/, '');
      buffer = '';
      if (tail) onLine(tail);
    }
  };
}

function scrubPatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const out = { ...patch };
  if (typeof out.error === 'string') out.error = scrubSensitiveTokens(out.error);
  if (out.itemStatePatch && typeof out.itemStatePatch === 'object') {
    const cleanMap = {};
    for (const [id, st] of Object.entries(out.itemStatePatch)) {
      if (!st || typeof st !== 'object') continue;
      cleanMap[id] = {
        state: String(st.state || ''),
        label: String(st.label || ''),
        ...(typeof st.detail === 'string' && st.detail
          ? { detail: scrubSensitiveTokens(st.detail).slice(0, 200) }
          : {})
      };
    }
    out.itemStatePatch = cleanMap;
  }
  return out;
}

/**
 * Starts the Native Messaging host loop over `stdin`/`stdout`.
 * `uploadBaseUrl` is accepted ONLY via options (never from Native Messaging payloads).
 */
export function startNativeHost({
  stdin = process.stdin,
  stdout = process.stdout,
  spawnImpl = spawn,
  detectBinariesImpl = detectBinaries,
  downloadsDir = null,
  idleTimeoutMs = 60_000,
  uploadBaseUrl = undefined,
  tokenRefreshTimeoutMs = 20_000,
  exitFn = process.exit
} = {}) {
  const writer = createNativeWriter(stdout);
  const activeJobs = new Map();
  const activeProbeChildren = new Set();
  const pendingTokenReplies = new Map();
  const probeQueue = [];
  let activeProbes = 0;
  let idleTimer = null;
  let keepaliveTimer = null;
  let shuttingDown = false;

  const sendFrame = (msg) => writer.write(msg).catch(() => {});

  const sendResponse = async (reqId, payload) => {
    try {
      await writer.write({ type: 'response', reqId, ...payload });
    } catch (err) {
      if (err?.code === 'ERR_NATIVE_MSG_TOO_LARGE') {
        await sendFrame({
          type: 'response',
          reqId,
          ok: false,
          error: 'Resposta excedeu o limite de 950 KiB do Native Messaging.'
        });
      }
    }
  };

  const sendProgress = (jobId, patch) => {
    sendFrame({
      type: 'job_progress',
      jobId,
      patch: { source: 'companion', ...scrubPatch(patch) }
    });
  };

  const isBusy = () => activeJobs.size > 0 || activeProbes > 0 || probeQueue.length > 0;

  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const refreshTimers = () => {
    if (shuttingDown) return;
    if (activeJobs.size > 0 && !keepaliveTimer) {
      keepaliveTimer = setInterval(() => {
        if (activeJobs.size > 0 && !shuttingDown) {
          sendFrame({ type: 'keepalive' });
        }
      }, KEEPALIVE_INTERVAL_MS);
      keepaliveTimer.unref?.();
    } else if (activeJobs.size === 0 && keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }

    clearIdleTimer();
    if (!isBusy() && idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => { shutdown(); }, idleTimeoutMs);
      idleTimer.unref?.();
    }
  };

  const rejectTokenReply = (jobId, message) => {
    const entry = pendingTokenReplies.get(jobId);
    if (!entry) return;
    pendingTokenReplies.delete(jobId);
    clearTimeout(entry.timer);
    entry.reject(new Error(scrubSensitiveTokens(message)));
  };

  const requestDriveTokenRefresh = (jobId, subfolder) => {
    rejectTokenReply(jobId, 'Nova solicitação de renovação de token substituiu a anterior.');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingTokenReplies.delete(jobId);
        reject(new Error(`Timeout ao renovar token do Google Drive (${tokenRefreshTimeoutMs} ms).`));
      }, tokenRefreshTimeoutMs);
      timer.unref?.();
      pendingTokenReplies.set(jobId, { resolve, reject, timer });
      sendFrame({ type: 'drive_refresh_token', jobId, subfolder: subfolder || '' });
    });
  };

  const resolveDownloadsDir = async (binaries) => downloadsDir || binaries?.downloadsDir || path.join(os.homedir(), 'Downloads');

  const runYtdlpProcess = (args, binaries, { onStdoutLine, onStderrLine, timeoutMs = 0, job = null } = {}) =>
    new Promise((resolve) => {
      if (job?.cancelled || shuttingDown) {
        resolve({ code: -1, stdout: '', stderrTail: '', stdoutTail: '', timedOut: false });
        return;
      }

      let child;
      try {
        child = spawnImpl(binaries.ytdlp.path, args, {
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: buildChildEnv(binaries)
        });
      } catch (err) {
        resolve({ code: -1, stdout: '', stderrTail: String(err?.message || err), stdoutTail: '', timedOut: false });
        return;
      }

      if (job) {
        job.child = child;
      } else {
        activeProbeChildren.add(child);
      }
      let stderrTail = '';
      let stdoutTail = '';
      const stdoutChunks = [];
      let stdoutBytes = 0;
      const MAX_PROBE_STDOUT_BYTES = 16 * 1024 * 1024;
      let stdoutOverflow = false;
      let timedOut = false;
      let timer = null;

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child).catch(() => {});
        }, timeoutMs);
        timer.unref?.();
      }

      const outPump = onStdoutLine ? createLinePump(onStdoutLine) : null;
      const errPump = createLinePump((line) => {
        if (onStderrLine) onStderrLine(line);
      });
      const stdoutTailDecoder = new StringDecoder('utf8');
      const stderrTailDecoder = new StringDecoder('utf8');

      child.stdout?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (onStdoutLine) {
          stdoutTail = appendTail(stdoutTail, stdoutTailDecoder.write(buf));
          outPump.push(buf);
        } else if (!stdoutOverflow) {
          stdoutBytes += buf.byteLength;
          if (stdoutBytes > MAX_PROBE_STDOUT_BYTES) {
            stdoutOverflow = true;
            stdoutChunks.length = 0;
            stderrTail = appendTail(stderrTail, 'Saída JSON do yt-dlp excedeu o limite de 16 MB.');
            killProcessTree(child).catch(() => {});
          } else {
            stdoutChunks.push(buf);
          }
        }
      });

      child.stderr?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        stderrTail = appendTail(stderrTail, stderrTailDecoder.write(buf));
        errPump.push(buf);
      });

      const finish = (code) => {
        if (timer) clearTimeout(timer);
        if (job && job.child === child) job.child = null;
        activeProbeChildren.delete(child);
        if (onStdoutLine) stdoutTail = appendTail(stdoutTail, stdoutTailDecoder.end());
        stderrTail = appendTail(stderrTail, stderrTailDecoder.end());
        if (outPump) outPump.end();
        errPump.end();
        resolve({
          code: typeof code === 'number' ? code : -1,
          stdout: onStdoutLine ? '' : Buffer.concat(stdoutChunks).toString('utf8'),
          stdoutTail,
          stderrTail,
          timedOut
        });
      };

      child.once('error', (err) => {
        stderrTail = appendTail(stderrTail, String(err?.message || err));
        finish(-1);
      });
      child.once('close', (code) => finish(code));
    });

  const pumpProbeQueue = () => {
    while (activeProbes < MAX_CONCURRENT_PROBES && probeQueue.length > 0) {
      const task = probeQueue.shift();
      activeProbes++;
      refreshTimers();
      task().finally(() => {
        activeProbes--;
        pumpProbeQueue();
        refreshTimers();
      });
    }
  };

  const enqueueProbe = (reqId, fn) => {
    if (probeQueue.length >= MAX_PENDING_PROBES) {
      sendResponse(reqId, { ok: false, error: 'Fila de análise cheia. Tente novamente em instantes.' });
      return;
    }
    probeQueue.push(fn);
    refreshTimers();
    pumpProbeQueue();
  };

  const handlePing = async (msg) => {
    const binaries = await detectBinariesImpl({ refresh: true });
    const resolvedDir = await resolveDownloadsDir(binaries);
    await sendResponse(msg.reqId, {
      ok: true,
      version: HOST_VERSION,
      platform: binaries.platform,
      nodeVersion: binaries.nodeVersion,
      ytdlp: binaries.ytdlp,
      ffmpeg: binaries.ffmpeg,
      downloadsDir: resolvedDir
    });
  };

  const handleProbe = (msg) => {
    let url;
    try {
      url = validateHttpUrl(msg.url);
    } catch (err) {
      sendResponse(msg.reqId, { ok: false, error: err.message });
      return;
    }

    enqueueProbe(msg.reqId, async () => {
      const binaries = await detectBinariesImpl();
      if (!binaries.ytdlp?.installed) {
        await sendResponse(msg.reqId, { ok: false, error: 'yt-dlp não encontrado no sistema.' });
        return;
      }
      const args = buildProbeArgs(url, binaries);
      const res = await runYtdlpProcess(args, binaries, { timeoutMs: PROBE_TIMEOUT_MS });
      if (res.timedOut) {
        await sendResponse(msg.reqId, { ok: false, error: 'Tempo esgotado ao analisar o vídeo (45s).' });
        return;
      }
      if (res.code !== 0) {
        await sendResponse(msg.reqId, { ok: false, error: mapYtdlpError(res.stderrTail) });
        return;
      }
      try {
        const parsed = JSON.parse(res.stdout);
        const data = normalizeProbeJson(parsed, { hasFfmpeg: Boolean(binaries.ffmpeg?.installed) });
        await sendResponse(msg.reqId, { ok: true, data });
      } catch {
        await sendResponse(msg.reqId, { ok: false, error: 'Resposta JSON inválida do yt-dlp.' });
      }
    });
  };

  const handleProbePlaylist = (msg) => {
    let url;
    try {
      url = validateHttpUrl(msg.url);
    } catch (err) {
      sendResponse(msg.reqId, { ok: false, error: err.message });
      return;
    }
    const yt = parseYouTubeUrl(url);
    if (yt.isYouTube && yt.isPrivateList) {
      sendResponse(msg.reqId, { ok: false, error: 'Listas privadas (WL/LL) exigem login e não são suportadas.' });
      return;
    }
    if (yt.isYouTube && yt.isMix && yt.kind === 'playlist') {
      sendResponse(msg.reqId, { ok: false, error: 'Mixes infinitos do YouTube não são suportados como playlist.' });
      return;
    }
    const maxItems = Math.max(1, Math.min(MAX_BATCH_ITEMS, Math.floor(Number(msg.maxItems) || MAX_BATCH_ITEMS)));

    enqueueProbe(msg.reqId, async () => {
      const binaries = await detectBinariesImpl();
      if (!binaries.ytdlp?.installed) {
        await sendResponse(msg.reqId, { ok: false, error: 'yt-dlp não encontrado no sistema.' });
        return;
      }
      const args = buildPlaylistProbeArgs(url, maxItems, binaries);
      const res = await runYtdlpProcess(args, binaries, { timeoutMs: PLAYLIST_PROBE_TIMEOUT_MS });
      if (res.timedOut) {
        await sendResponse(msg.reqId, { ok: false, error: 'Tempo esgotado ao analisar a playlist (90s).' });
        return;
      }
      if (res.code !== 0) {
        await sendResponse(msg.reqId, { ok: false, error: mapYtdlpError(res.stderrTail) });
        return;
      }
      try {
        const parsed = JSON.parse(res.stdout);
        const data = normalizePlaylistJson(parsed, maxItems);
        await sendResponse(msg.reqId, { ok: true, data });
      } catch {
        await sendResponse(msg.reqId, { ok: false, error: 'Resposta JSON inválida da playlist.' });
      }
    });
  };

  const uploadFileToDrive = async ({ filePath, filename, job, tokenState, subfolder, onProgress }) => {
    const stat = await fsp.stat(filePath);
    const mimeType = inferDriveMimeType(filename);
    const blob = createDiskSliceBlob(filePath, stat.size, mimeType);
    try {
      return await uploadBlobToGoogleDrive({
        blob,
        filename,
        mimeType,
        accessToken: tokenState.accessToken,
        folderId: tokenState.folderId,
        ...(uploadBaseUrl ? { uploadBaseUrl } : {}),
        tokenRefreshTimeoutMs,
        signal: job.abortController.signal,
        onProgress,
        onTokenExpired: async () => {
          const reply = await requestDriveTokenRefresh(job.jobId, subfolder);
          tokenState.accessToken = reply.accessToken;
          if (typeof reply.folderId === 'string') {
            tokenState.folderId = validateDriveFolderId(reply.folderId);
          }
          return tokenState.accessToken;
        }
      });
    } finally {
      await blob.close();
    }
  };

  const registerJob = (jobId) => {
    let resolveDone;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    const job = {
      jobId,
      cancelled: false,
      child: null,
      abortController: new AbortController(),
      tmpDir: '',
      donePromise,
      resolveDone
    };
    activeJobs.set(jobId, job);
    refreshTimers();
    return job;
  };

  const finishJob = (job) => {
    activeJobs.delete(job.jobId);
    rejectTokenReply(job.jobId, 'Job encerrado.');
    job.resolveDone();
    refreshTimers();
  };

  const downloadMediaIntoDir = async ({ job, binaries, url, preset, formatId, tmpDir, onPatch }) => {
    const tracker = createProgressTracker();
    let printedPath = '';
    let lastEmitAt = 0;
    let lastPhase = '';

    const handleLine = (line, isStdout) => {
      const parsed = parseProgressLine(line, tracker);
      if (parsed.type === 'filepath' && isStdout) {
        printedPath = parsed.filepath;
        return;
      }
      if (parsed.type === 'progress' || parsed.type === 'postprocess') {
        const now = Date.now();
        const phaseChanged = parsed.patch.phase !== lastPhase;
        if (phaseChanged || parsed.type === 'postprocess' || now - lastEmitAt >= PROGRESS_THROTTLE_MS) {
          lastEmitAt = now;
          lastPhase = parsed.patch.phase;
          onPatch(parsed.patch);
        }
      }
    };

    const args = buildDownloadArgs({ url, preset, formatId, outDir: tmpDir, binaries });
    const res = await runYtdlpProcess(args, binaries, {
      job,
      onStdoutLine: (line) => handleLine(line, true),
      onStderrLine: (line) => handleLine(line, false)
    });

    if (job.cancelled) return { cancelled: true };
    const downloadedPath = await findDownloadedFile(tmpDir, printedPath, 'media.');
    const combinedOutput = `${res.stdoutTail}\n${res.stderrTail}`;
    if (res.code === 0 && !downloadedPath && /does not pass filter/i.test(combinedOutput)) {
      return { liveSkipped: true };
    }
    if (res.code !== 0) {
      return { error: mapYtdlpError(res.stderrTail) };
    }
    if (!downloadedPath) {
      return { error: 'Arquivo baixado não encontrado após concluir o yt-dlp.' };
    }
    return { filePath: downloadedPath };
  };

  const handleDownload = async (msg) => {
    const reqId = msg.reqId;
    const jobId = typeof msg.jobId === 'string' ? msg.jobId.trim() : '';
    let url;
    let preset;
    let formatId = '';
    let subtitleLang = '';
    let subfolder = '';
    let destination = String(msg.destination || 'local');
    let folderId = '';
    let initialToken = '';

    let job;
    try {
      if (!jobId) throw new Error('jobId inválido.');
      if (activeJobs.has(jobId)) throw new Error('jobId já está em execução.');
      if (activeJobs.size >= MAX_CONCURRENT_DOWNLOADS) {
        throw new Error(`Limite de ${MAX_CONCURRENT_DOWNLOADS} downloads simultâneos atingido.`);
      }
      url = validateHttpUrl(msg.url);
      preset = String(msg.preset || 'best');
      if (!ALLOWED_PRESETS.has(preset)) throw new Error(`Preset inválido: ${preset}`);
      if (!ALLOWED_DESTINATIONS.has(destination)) throw new Error(`Destino inválido: ${destination}`);
      if (msg.formatId) formatId = validateFormatId(msg.formatId);
      if (preset === 'subtitle') subtitleLang = validateSubtitleLang(msg.subtitleLang);
      subfolder = sanitizeSubfolderName(msg.subfolder || '');
      if (destination === 'gdrive' || destination === 'both') {
        initialToken = String(msg.drive?.accessToken || '').trim();
        if (!initialToken) throw new Error('Token do Google Drive ausente.');
        folderId = validateDriveFolderId(msg.drive?.folderId || '');
      }
      // Reserve slot synchronously before any await to prevent TOCTOU cap bypass / jobId overwrite.
      job = registerJob(jobId);
    } catch (err) {
      await sendResponse(reqId, { ok: false, error: scrubSensitiveTokens(err.message) });
      return;
    }

    const tokenState = { accessToken: initialToken, folderId };
    let localPath = '';
    let accepted = false;

    try {
      const binaries = await detectBinariesImpl();
      if (!binaries.ytdlp?.installed) {
        await sendResponse(reqId, { ok: false, error: 'yt-dlp não encontrado no sistema.' });
        return;
      }
      if (preset === 'audio_mp3' && !binaries.ffmpeg?.installed) {
        await sendResponse(reqId, { ok: false, error: 'FFmpeg é necessário para converter áudio para MP3.' });
        return;
      }

      const resolvedDownloadsDir = await resolveDownloadsDir(binaries);
      accepted = true;
      await sendResponse(reqId, { ok: true });
      if (job.cancelled) {
        sendProgress(jobId, { status: 'cancelled' });
        return;
      }

      job.tmpDir = await createJobTempDir();
      sendProgress(jobId, { status: 'analyzing', phase: 'analyzing', percent: 0 });

      let srcPath = '';
      let finalExt = '';

      if (preset === 'subtitle') {
        const subArgs = buildSubtitleArgs({
          url,
          subtitleLang,
          subtitleAuto: Boolean(msg.subtitleAuto),
          outDir: job.tmpDir,
          binaries
        });
        const res = await runYtdlpProcess(subArgs, binaries, { job });
        if (job.cancelled) {
          sendProgress(jobId, { status: 'cancelled' });
          return;
        }
        if (res.code !== 0) {
          throw new Error(mapYtdlpError(res.stderrTail));
        }
        const entries = await fsp.readdir(job.tmpDir).catch(() => []);
        const vttName = entries.find((n) => n.toLowerCase().endsWith('.vtt'));
        const srtName = entries.find((n) => n.toLowerCase().endsWith('.srt'));
        if (vttName) {
          const rawVtt = await fsp.readFile(path.join(job.tmpDir, vttName), 'utf8');
          const srt = vttToSrt(rawVtt);
          if (!srt.trim()) throw new Error('Legenda indisponível ou vazia para este idioma.');
          srcPath = path.join(job.tmpDir, 'sub.srt');
          await fsp.writeFile(srcPath, srt, 'utf8');
        } else if (srtName) {
          srcPath = path.join(job.tmpDir, srtName);
          const rawSrt = await fsp.readFile(srcPath, 'utf8');
          if (!rawSrt.trim()) throw new Error('Legenda indisponível ou vazia para este idioma.');
        } else {
          throw new Error('Legenda indisponível para este idioma.');
        }
        finalExt = '.srt';
      } else {
        const dl = await downloadMediaIntoDir({
          job,
          binaries,
          url,
          preset,
          formatId,
          tmpDir: job.tmpDir,
          onPatch: (patch) => sendProgress(jobId, patch)
        });
        if (dl.cancelled || job.cancelled) {
          sendProgress(jobId, { status: 'cancelled' });
          return;
        }
        if (dl.liveSkipped) {
          throw new Error('Transmissão ao vivo em andamento — aguarde o VOD finalizar ou use a Captura MSE.');
        }
        if (dl.error) throw new Error(dl.error);
        srcPath = dl.filePath;
        finalExt = path.extname(srcPath);
      }

      const rawBase = String(msg.filename || 'video').replace(/\.(?:mp4|mkv|webm|mov|m4v|m4a|mp3|opus|ogg|wav|flac|aac|srt|vtt)$/i, '');
      const baseLeaf = sanitizeFilenameLeaf(rawBase, Math.max(10, 100 - finalExt.length));
      let uploadPath = srcPath;
      let finalFilename = `${baseLeaf}${finalExt}`;

      if (destination === 'local' || destination === 'both') {
        localPath = await deliverLocalFile({
          srcPath,
          downloadsDir: resolvedDownloadsDir,
          subfolder,
          filenameLeaf: baseLeaf,
          ext: finalExt
        });
        uploadPath = localPath;
        finalFilename = path.basename(localPath);
      }

      if (job.cancelled) {
        sendProgress(jobId, { status: 'cancelled', ...(localPath ? { localPath } : {}) });
        return;
      }

      let driveInfo = null;
      if (destination === 'gdrive' || destination === 'both') {
        let lastUpEmit = 0;
        sendProgress(jobId, { status: 'uploading', phase: 'uploading', percent: 0, filename: finalFilename });
        driveInfo = await uploadFileToDrive({
          filePath: uploadPath,
          filename: finalFilename,
          job,
          tokenState,
          subfolder,
          onProgress: (p) => {
            const now = Date.now();
            if (p.percent === 100 || now - lastUpEmit >= PROGRESS_THROTTLE_MS) {
              lastUpEmit = now;
              sendProgress(jobId, {
                status: 'uploading',
                phase: 'uploading',
                percent: p.percent,
                downloadedBytes: p.uploadedBytes,
                totalBytes: p.totalBytes,
                speedBps: p.speedBps,
                etaSeconds: p.etaSeconds,
                filename: finalFilename
              });
            }
          }
        });
      }

      sendProgress(jobId, {
        status: 'completed',
        percent: 100,
        etaSeconds: 0,
        filename: finalFilename,
        ...(localPath ? { localPath } : {}),
        ...(driveInfo ? { driveFileId: driveInfo.id, driveWebViewLink: driveInfo.webViewLink } : {})
      });
    } catch (err) {
      if (!accepted) {
        await sendResponse(reqId, { ok: false, error: scrubSensitiveTokens(err?.message || String(err)) });
      } else if (job.cancelled || err?.name === 'AbortError') {
        sendProgress(jobId, { status: 'cancelled', ...(localPath ? { localPath } : {}) });
      } else {
        sendProgress(jobId, {
          status: 'error',
          error: scrubSensitiveTokens(err?.message || String(err)),
          ...(localPath ? { localPath } : {})
        });
      }
    } finally {
      tokenState.accessToken = '';
      initialToken = '';
      await cleanupTempDir(job.tmpDir);
      finishJob(job);
    }
  };

  const handleBatchDownload = async (msg) => {
    const reqId = msg.reqId;
    const jobId = typeof msg.jobId === 'string' ? msg.jobId.trim() : '';
    let preset;
    let subfolder = '';
    let destination = String(msg.destination || 'local');
    let folderId = '';
    let initialToken = '';
    let items;

    let job;
    try {
      if (!jobId) throw new Error('jobId inválido.');
      if (activeJobs.has(jobId)) throw new Error('jobId já está em execução.');
      if (activeJobs.size >= MAX_CONCURRENT_DOWNLOADS) {
        throw new Error(`Limite de ${MAX_CONCURRENT_DOWNLOADS} downloads simultâneos atingido.`);
      }
      if (!Array.isArray(msg.items) || msg.items.length === 0) {
        throw new Error('Nenhum item informado para download em lote.');
      }
      if (msg.items.length > MAX_BATCH_ITEMS) {
        throw new Error(`Lote excede o limite de ${MAX_BATCH_ITEMS} itens.`);
      }
      preset = String(msg.preset || 'best');
      if (!ALLOWED_PRESETS.has(preset) || preset === 'subtitle') {
        throw new Error(`Preset inválido para lote: ${preset}`);
      }
      if (!ALLOWED_DESTINATIONS.has(destination)) throw new Error(`Destino inválido: ${destination}`);
      subfolder = sanitizeSubfolderName(msg.subfolder || '');
      if (destination === 'gdrive' || destination === 'both') {
        initialToken = String(msg.drive?.accessToken || '').trim();
        if (!initialToken) throw new Error('Token do Google Drive ausente.');
        folderId = validateDriveFolderId(msg.drive?.folderId || '');
      }
      items = msg.items.map((it, idx) => ({
        id: String(it?.id || idx + 1),
        url: validateHttpUrl(it?.url),
        title: String(it?.title || `Vídeo ${idx + 1}`),
        isLive: Boolean(it?.isLive)
      }));
      // Reserve slot synchronously before any await to prevent TOCTOU cap bypass / jobId overwrite.
      job = registerJob(jobId);
    } catch (err) {
      await sendResponse(reqId, { ok: false, error: scrubSensitiveTokens(err.message) });
      return;
    }

    const tokenState = { accessToken: initialToken, folderId };
    let okCount = 0;
    let failed = 0;
    const total = items.length;
    let accepted = false;
    let binaries;
    let resolvedDownloadsDir;

    try {
      binaries = await detectBinariesImpl();
      if (!binaries.ytdlp?.installed) {
        await sendResponse(reqId, { ok: false, error: 'yt-dlp não encontrado no sistema.' });
        return;
      }
      if (preset === 'audio_mp3' && !binaries.ffmpeg?.installed) {
        await sendResponse(reqId, { ok: false, error: 'FFmpeg é necessário para converter áudio para MP3.' });
        return;
      }

      resolvedDownloadsDir = await resolveDownloadsDir(binaries);
      accepted = true;
      await sendResponse(reqId, { ok: true });
      if (job.cancelled) {
        sendProgress(jobId, { status: 'cancelled', completed: 0, total, okCount: 0, failed: 0 });
        return;
      }

      for (let i = 0; i < total; i++) {
        if (job.cancelled) break;
        const item = items[i];
        const prefix = String(i + 1).padStart(Math.max(2, String(total).length), '0');

        if (item.isLive) {
          failed++;
          sendProgress(jobId, {
            phase: 'batch_individual',
            completed: i + 1,
            total,
            okCount,
            failed,
            percent: Math.round(((i + 1) / total) * 100),
            itemStatePatch: { [item.id]: { state: 'err', label: 'Ao vivo (pulado)' } }
          });
          continue;
        }

        sendProgress(jobId, {
          status: 'downloading',
          phase: 'batch_individual',
          completed: i,
          total,
          okCount,
          failed,
          percent: Math.round((i / total) * 100),
          itemStatePatch: { [item.id]: { state: 'active', label: 'Baixando...' } }
        });

        let itemTmpDir = '';
        try {
          itemTmpDir = await createJobTempDir();
          job.tmpDir = itemTmpDir;
          const dl = await downloadMediaIntoDir({
            job,
            binaries,
            url: item.url,
            preset,
            formatId: '',
            tmpDir: itemTmpDir,
            onPatch: (p) => {
              const overall = Math.round(((i + (p.percent || 0) / 100) / total) * 100);
              sendProgress(jobId, {
                status: p.status,
                phase: 'batch_individual',
                percent: Math.min(99, overall),
                completed: i,
                total,
                okCount,
                failed,
                speedBps: p.speedBps,
                etaSeconds: p.etaSeconds
              });
            }
          });

          if (dl.cancelled || job.cancelled) break;
          if (dl.liveSkipped) {
            failed++;
            sendProgress(jobId, {
              phase: 'batch_individual',
              completed: i + 1,
              total,
              okCount,
              failed,
              itemStatePatch: { [item.id]: { state: 'err', label: 'Ao vivo (pulado)' } }
            });
            continue;
          }
          if (dl.error) {
            failed++;
            sendProgress(jobId, {
              phase: 'batch_individual',
              completed: i + 1,
              total,
              okCount,
              failed,
              itemStatePatch: { [item.id]: { state: 'err', label: 'Erro', detail: dl.error.slice(0, 200) } }
            });
            continue;
          }

          const finalExt = path.extname(dl.filePath);
          const itemLeaf = sanitizeFilenameLeaf(`${prefix} - ${item.title}`, Math.max(10, 100 - finalExt.length));
          let uploadPath = dl.filePath;
          let finalFilename = `${itemLeaf}${finalExt}`;

          if (destination === 'local' || destination === 'both') {
            const localPath = await deliverLocalFile({
              srcPath: dl.filePath,
              downloadsDir: resolvedDownloadsDir,
              subfolder,
              filenameLeaf: itemLeaf,
              ext: finalExt
            });
            uploadPath = localPath;
            finalFilename = path.basename(localPath);
          }

          if (destination === 'gdrive' || destination === 'both') {
            sendProgress(jobId, {
              status: 'uploading',
              phase: 'batch_individual',
              completed: i,
              total,
              okCount,
              failed,
              filename: finalFilename,
              itemStatePatch: { [item.id]: { state: 'active', label: 'Enviando ao Drive...' } }
            });
            let lastBatchUploadEmit = 0;
            await uploadFileToDrive({
              filePath: uploadPath,
              filename: finalFilename,
              job,
              tokenState,
              subfolder,
              onProgress: (p) => {
                const now = Date.now();
                if (now - lastBatchUploadEmit < 300 && (p.percent || 0) < 100) return;
                lastBatchUploadEmit = now;
                sendProgress(jobId, {
                  status: 'uploading',
                  phase: 'batch_individual',
                  completed: i,
                  total,
                  okCount,
                  failed,
                  percent: Math.min(99, Math.round(((i + (p.percent || 0) / 100) / total) * 100)),
                  speedBps: p.speedBps || 0,
                  etaSeconds: p.etaSeconds ?? null,
                  filename: finalFilename,
                  itemStatePatch: { [item.id]: { state: 'active', label: `☁️ ${p.percent || 0}%` } }
                });
              }
            });
          }

          okCount++;
          sendProgress(jobId, {
            phase: 'batch_individual',
            completed: i + 1,
            total,
            okCount,
            failed,
            percent: Math.round(((i + 1) / total) * 100),
            itemStatePatch: { [item.id]: { state: 'done', label: 'Concluído' } }
          });
        } catch (err) {
          if (job.cancelled || err?.name === 'AbortError') break;
          failed++;
          sendProgress(jobId, {
            phase: 'batch_individual',
            completed: i + 1,
            total,
            okCount,
            failed,
            itemStatePatch: {
              [item.id]: {
                state: 'err',
                label: 'Erro',
                detail: scrubSensitiveTokens(err?.message || String(err)).slice(0, 200)
              }
            }
          });
        } finally {
          job.tmpDir = '';
          await cleanupTempDir(itemTmpDir);
        }
      }

      if (job.cancelled) {
        sendProgress(jobId, { status: 'cancelled', completed: okCount + failed, total, okCount, failed });
      } else if (okCount === 0) {
        sendProgress(jobId, {
          status: 'error',
          error: 'Nenhum item do lote pôde ser baixado.',
          completed: total,
          total,
          okCount: 0,
          failed
        });
      } else {
        sendProgress(jobId, {
          status: 'completed',
          percent: 100,
          etaSeconds: 0,
          completed: total,
          total,
          okCount,
          failed
        });
      }
    } catch (err) {
      if (!accepted) {
        await sendResponse(reqId, { ok: false, error: scrubSensitiveTokens(err?.message || String(err)) });
      } else if (job.cancelled || err?.name === 'AbortError') {
        sendProgress(jobId, { status: 'cancelled', completed: okCount + failed, total, okCount, failed });
      } else {
        sendProgress(jobId, {
          status: 'error',
          error: scrubSensitiveTokens(err?.message || String(err)),
          completed: okCount + failed,
          total,
          okCount,
          failed
        });
      }
    } finally {
      tokenState.accessToken = '';
      initialToken = '';
      await cleanupTempDir(job.tmpDir);
      finishJob(job);
    }
  };

  const cancelJob = async (jobId) => {
    const job = activeJobs.get(jobId);
    if (!job) return;
    job.cancelled = true;
    job.abortController.abort();
    rejectTokenReply(jobId, 'Cancelado pelo usuário.');
    await killProcessTree(job.child);
    await Promise.race([job.donePromise, new Promise((r) => setTimeout(r, 4000))]);
  };

  const handleMessage = (msg) => {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.action) {
      case 'ping':
        handlePing(msg).catch((err) => sendResponse(msg.reqId, { ok: false, error: scrubSensitiveTokens(err?.message || String(err)) }));
        break;
      case 'probe':
        handleProbe(msg);
        break;
      case 'probe_playlist':
        handleProbePlaylist(msg);
        break;
      case 'download':
        handleDownload(msg).catch((err) => sendResponse(msg.reqId, { ok: false, error: scrubSensitiveTokens(err?.message || String(err)) }));
        break;
      case 'batch_download':
        handleBatchDownload(msg).catch((err) => sendResponse(msg.reqId, { ok: false, error: scrubSensitiveTokens(err?.message || String(err)) }));
        break;
      case 'cancel':
        if (typeof msg.jobId === 'string') {
          cancelJob(msg.jobId).catch(() => {});
        }
        break;
      case 'drive_token_reply': {
        const entry = pendingTokenReplies.get(msg.jobId);
        if (!entry) break;
        pendingTokenReplies.delete(msg.jobId);
        clearTimeout(entry.timer);
        if (msg.ok && typeof msg.accessToken === 'string' && msg.accessToken.trim()) {
          entry.resolve({
            accessToken: msg.accessToken.trim(),
            folderId: typeof msg.folderId === 'string' ? msg.folderId : undefined
          });
        } else {
          entry.reject(new Error(scrubSensitiveTokens(msg.error || 'Renovação de token do Google Drive recusada.')));
        }
        break;
      }
      default:
        if (msg.reqId) {
          sendResponse(msg.reqId, { ok: false, error: `Ação desconhecida: ${String(msg.action)}` });
        }
        break;
    }
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearIdleTimer();
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    reader.detach();
    for (const jobId of [...pendingTokenReplies.keys()]) {
      rejectTokenReply(jobId, 'Host encerrando.');
    }
    const jobs = [...activeJobs.values()];
    for (const job of jobs) {
      job.cancelled = true;
      job.abortController.abort();
    }
    const probeChildren = [...activeProbeChildren];
    activeProbeChildren.clear();
    await Promise.race([
      Promise.allSettled([
        ...jobs.map(async (job) => {
          await killProcessTree(job.child);
          await job.donePromise;
        }),
        ...probeChildren.map((child) => killProcessTree(child))
      ]),
      new Promise((resolve) => setTimeout(resolve, 4000))
    ]);
    await writer.flush();
    exitFn(0);
  };

  const reader = createNativeReader(stdin, handleMessage, (err) => {
    console.error('[openvdh-host]', scrubSensitiveTokens(err?.message || String(err)));
  });

  stdin.once('end', () => { shutdown(); });
  stdin.once('close', () => { shutdown(); });
  refreshTimers();
  return { shutdown };
}

if (isMainModule(import.meta.url)) {
  startNativeHost();
}
