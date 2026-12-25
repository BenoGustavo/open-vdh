# OpenVDH v3.1 — Cross-Platform Companion App (Ponytail Ultra 5-Task Plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a cross-platform (Windows, macOS, Linux), zero-dependency Node.js 18+ Companion App integrated into OpenVDH Studio for downloading YouTube videos, Shorts, M4A/MP3 audio, pure-JS `.srt` subtitles, YouTube playlists (clean folder on PC or Drive), and 1,000+ `yt-dlp` sites directly to PC and/or Google Drive — with the smallest clean codebase that hits every security, edge-case, and UX requirement.

**Architecture:** Demand-managed persistent Chrome Native Messaging port (`connectNative 'com.openvdh.companion'`) connecting `background/service-worker.js` to 3 lean Node.js modules in `companion/` (`ytdlp.mjs`, `host.mjs`, `setup.mjs`). Reuses `shared/gdrive-client.js` (fixed once for 308/401 + disk-backed chunk reader) for direct 4 MiB resumable Google Drive uploads and `shared/subtitle-utils.js` (`vttToSrt`) for pure-JS `.srt` subtitles without `ffmpeg`. Playlists download sequentially into clean folders (`Downloads/<Playlist>/01 - Video.mp4` or Drive `OpenVDH/<Playlist>/`) without hand-rolling giant ZIP64 wrappers for YouTube MP4s.

**Tech Stack:** Chrome Manifest V3 (ES Modules), Node.js 18+ stdlib (`node:child_process`, `node:fs`, `node:http`, `node:os`, `node:path`, `node:test`, `node:assert/strict`), external user binaries (`yt-dlp`, optional `ffmpeg`), Headless Chrome CDP test suite.

**Spec:** `docs/superpowers/specs/2026-12-25-youtube-companion-design.md` (with user-approved Ponytail Ultra simplifications: reuse `shared/gdrive-client.js` instead of `companion/drive-upload.mjs`; playlists save to clean folders on PC/Drive instead of `companion/zip-file.mjs`; 8-line in-memory `Map` probe cache instead of `storage.session` LRU; 3 files in `companion/` removing legacy `.ps1`/`.cmd`).

## Global Constraints

- **Ponytail Ultra discipline:** Smallest complete working diff. Reuse existing `shared/` modules (`gdrive-client.js`, `subtitle-utils.js`, `media-utils.js`, `design-system.css`). Zero external dependencies, zero build step, no bloat/wrappers "for later".
- **No root `package.json`:** Put `{ "type": "module" }` ONLY in `shared/package.json` so Node 18+ imports `shared/*.js` without breaking `content/*.js` classic scripts.
- **Browser/Node separation:** Modules in `shared/` MUST NEVER import `node:*`.
- **Native Messaging safety:** `console.log = (...a) => console.error(...a)` on startup in `companion/host.mjs`; serialized `stdout` frame queue with hard `950 * 1024` byte outbound cap (`ERR_NATIVE_MSG_TOO_LARGE` fallback response) and `<= 1048576` inbound guard; never send raw media bytes over Native Messaging.
- **Cross-platform OS parity (Windows, macOS, Linux):**
  - `spawn(..., { shell: false, windowsHide: true, detached: process.platform !== 'win32' })`.
  - Windows `findBinary` resolves **`.exe` ONLY** (never `.cmd`/`.bat` — Node `shell: false` `EINVAL`); WinGet scan filtered to `/yt-dlp|ffmpeg|gyan|btbn/i` up to depth 3.
  - `.cmd` launcher: UTF-8 **no BOM**, `setlocal DisableDelayedExpansion`, `chcp 65001 >nul 2>&1`, `%`→`%%`. `.sh` launcher: LF, POSIX single-quote escaping, `chmod 0o755`.
  - Use `isMainModule(import.meta.url)` (`realpathSync` + case-insensitive compare on `win32`, safe when `!process.argv[1]`).
  - Always pass `--no-simulate --progress --no-colors --ignore-config --no-playlist --match-filter "!is_live & live_status!=is_upcoming"`, `--ffmpeg-location` (when found), conditional `--js-runtimes node:<execPath>`, and parse `OVDH_PROG|`/`OVDH_PP|` from BOTH `stdout` and `stderr`.
  - Classify vertical Shorts (`1080×1920`) and ultrawide by `shortEdge = min(w, h)` + ultrawide lift; select via `-S "res:${H},..."`.
- **Security invariants:** Validate URLs via `new URL()` (`http:`/`https:`, no `[\r\n\0]`) after `--`; closed preset `Set`; `formatId` `/^[a-zA-Z0-9._-]{1,40}$/`; `subtitleLang` `/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/`; `drive.folderId` `/^[a-zA-Z0-9_-]{0,128}$/`; temp dirs strictly via `fs.mkdtemp(path.join(os.tmpdir(), 'openvdh-'))` (`0o700`); short `-o "media.%(ext)s"` + safe `deliverLocalFile` (blocks `CON/NUL/..`, checks `startsWith(downloadsDir + sep)`, handles `EXDEV` `copyFile+unlink` and `(2)` collisions); scrub `ya29.`/`Bearer` from all errors; never persist tokens to disk or `bg_downloads`.
- **Live streams (`isLive: true`):** Disabled in popup with PT-BR notice (`Transmissão ao vivo em andamento — aguarde o VOD finalizar ou use a Captura MSE`) and skipped automatically in batches.
- **Manifest V3 & Studio UI:** Bump `manifest.json` and `SW_VERSION` to `3.1.0`, add `'COMPANION_V31'` to `PING_SW`, zero new permissions, use `shared/design-system.css` tokens in Dark & Light themes.

## Review Focus

1. **Windows cross-drive `EXDEV` move & filename collisions:** `deliverLocalFile` handles `EXDEV` (`copyFile + unlink`), appends ` (2)`, blocks reserved names `CON`/`NUL` and `..` → tested in Task 2.
2. **`yt-dlp` multi-stream progress, Shorts (`1080×1920`) & `"NA"` totals:** Video `0–85%` → Audio `85–95%` → Postprocess `96–99%`; audio-only `0–95%`; vertical `1080×1920` maps to `1080p` (`-S res:1080`) → tested in Task 2.
3. **Google Drive `HTTP 308` (missing/stalled `Range`) & `HTTP 401` refresh:** `Authorization` on all `PUT`/status calls, stagnant `308` cap, `initSession` 1-retry cap, 20s refresh timeout, local file preserved on `both` → tested in Task 1 & Task 2.
4. **Abrupt `stdin` EOF / `port.onDisconnect` mid-download:** Host awaits `killProcessTree` + `fs.rm(..., { maxRetries: 6, retryDelay: 250 })` before exiting; SW rejects pending RPCs and marks orphaned `source === 'companion'` jobs as `status: 'error'` → tested in Task 2 & Task 3.
5. **YouTube URL edge cases:** `watch?v=...&list=RD...` Mix ignored as playlist, `playlist?list=WL`/`LL` flagged `isPrivateList: true`, `live/<id>` & `shorts/<id>` & `youtu.be/<id>?list=...` parsed cleanly → tested in Task 1.

---

### Task 1: Shared ESM Bridge, YouTube URL Classifier & Google Drive Resumable Fixes

**Files:**
- Create: `shared/package.json`
- Create: `shared/youtube-utils.js`
- Modify: `shared/gdrive-client.js`
- Create: `tests/companion.test.mjs`
- Modify: `tests/test-runner.html`

**Interfaces:**
- Consumes: `shared/subtitle-utils.js` (`vttToSrt`)
- Produces:
  - `shared/package.json`: `{ "type": "module" }`
  - `shared/youtube-utils.js`: `parseYouTubeUrl(url)`, `isYouTubeUrl(url)`, `isYouTubePlaylistUrl(url)`, `normalizeProbeCacheKey(url)`
  - `shared/gdrive-client.js`: `scrubSensitiveTokens(text)`, `inferDriveMimeType(filename)`, and updated `uploadBlobToGoogleDrive({ blob, filename, mimeType, accessToken, folderId, chunkSize, uploadBaseUrl, tokenRefreshTimeoutMs, onProgress, signal, waitIfPaused, onTokenExpired })` supporting both browser `Blob` and async disk-slice `{ size, type, slice(start, end) -> Promise<Uint8Array|Blob> }`.

- [ ] **Step 1: Write failing tests in `tests/companion.test.mjs`**
  - Verify `import { vttToSrt } from '../shared/subtitle-utils.js'` works in Node ESM and converts VTT cues with YouTube `<c>`/`<00:00:...>` tags to `.srt`.
  - Verify `parseYouTubeUrl`, `isYouTubeUrl`, `isYouTubePlaylistUrl`, `normalizeProbeCacheKey` across: `watch?v=...&t=42s`, `shorts/<id>`, `live/<id>`, `youtu.be/<id>?list=PL...`, `playlist?list=PL...`, `watch?v=...&list=PL...`, `watch?v=...&list=RD...` (`isMix: true`, `playlistId: ''`), `playlist?list=RD...` (`isMix: true`, `playlistId: ''`), `playlist?list=WL` and `watch?v=...&list=LL` (`isPrivateList: true`, `privateListKind: 'WL'|'LL'`, `playlistId: ''`), non-YouTube URLs.
  - Verify `uploadBlobToGoogleDrive` against a local `node:http` mock server using an async disk-slice object `{ size, type, slice(start, end) }`:
    - Sends `Authorization: Bearer` on `POST`, chunk `PUT`, 0-byte `PUT`, and `PUT bytes */total`.
    - On `HTTP 308` with NO `Range` header, resets `offset = 0` (never advances past unconfirmed chunk).
    - On `HTTP 503`, queries offset with `Authorization` and resumes cleanly.
    - On `HTTP 401`, refreshes via `onTokenExpired()` with `tokenRefreshTimeoutMs`, syncs offset with new `Bearer` token, and finishes.
    - Handles 0-byte files (`Content-Length: 0`, normalized `{ id, name, size, webViewLink }`), exact chunk-size multiples, stagnant `HTTP 308` cap (4 attempts → throws), repeated `401` on `initSession` (1 retry → throws), `onTokenExpired` timeout, and `scrubSensitiveTokens` redacting `ya29.`/`Bearer`.
- [ ] **Step 2: Run `node --test tests/companion.test.mjs` to confirm RED**
- [ ] **Step 3: Implement `shared/package.json`, `shared/youtube-utils.js`, and fix `shared/gdrive-client.js`**
  - Keep `shared/gdrive-client.js` 100% browser+Node compatible (zero `node:*` imports; `uploadBaseUrl` optional parameter defaults to `DRIVE_UPLOAD_BASE`).
  - Zero `token = ''` in `finally` and pass all error messages through `scrubSensitiveTokens`.
- [ ] **Step 4: Add Test #17 to `tests/test-runner.html`** covering `shared/youtube-utils.js` and `shared/gdrive-client.js` 308/401 fixes in Chromium.
- [ ] **Step 5: Run `node --test tests/companion.test.mjs` and Headless Chrome `tests/test-runner.html` (`17/17 PASSED, 0 FAILED`) to confirm GREEN**
- [ ] **Step 6: Commit** (`feat(shared): add YouTube URL classifier, ESM bridge, and fix Drive resumable 308/401`)

---

### Task 2: Cross-Platform Companion App (`companion/ytdlp.mjs`, `companion/host.mjs`, `companion/setup.mjs`)

**Files:**
- Create: `companion/ytdlp.mjs`
- Create: `companion/host.mjs`
- Create: `companion/setup.mjs`
- Delete: `companion/companion-host.ps1`, `companion/companion-host.cmd`, `companion/install-windows.ps1`, `companion/uninstall-windows.ps1`
- Modify: `.gitignore` (ignore generated `companion/com.openvdh.companion.json`, `companion/companion-host.cmd`, `companion/companion-host.sh`)
- Modify: `tests/companion.test.mjs`

**Interfaces:**
- Consumes: `../shared/subtitle-utils.js` (`vttToSrt`), `../shared/gdrive-client.js` (`uploadBlobToGoogleDrive`, `inferDriveMimeType`, `scrubSensitiveTokens`), `../shared/youtube-utils.js` (`parseYouTubeUrl`)
- Produces:
  - `companion/ytdlp.mjs`:
    - `isMainModule(metaUrl)`
    - `findBinary(name, opts)`, `detectBinaries(opts)`, `buildChildEnv(binaries, baseEnv)`
    - `ALLOWED_PRESETS`, `validateHttpUrl`, `sanitizeFilenameLeaf`, `sanitizeSubfolderName`, `validateSubtitleLang`, `validateFormatId`, `validateDriveFolderId`, `assertSafeDestinationPath`
    - `normalizeProbeJson(raw, { hasFfmpeg })`, `normalizePlaylistJson(raw, maxItems)`
    - `buildProbeArgs(url, binaries)`, `buildPlaylistProbeArgs(url, maxItems, binaries)`, `buildDownloadArgs({ url, preset, formatId, outDir, binaries })`, `buildSubtitleArgs({ url, subtitleLang, subtitleAuto, outDir, binaries })`
    - `createProgressTracker()`, `parseProgressLine(line, tracker)`, `mapYtdlpError(stderr)`
  - `companion/host.mjs`:
    - `MAX_INBOUND_BYTES = 1024 * 1024`, `MAX_OUTBOUND_BYTES = 950 * 1024`
    - `encodeNativeMessage(obj, maxBytes)`, `createNativeReader(stream, onMsg, onErr)`, `createNativeWriter(stream, opts)`
    - `deliverLocalFile({ srcPath, downloadsDir, subfolder, filenameLeaf, ext, renameFn })`, `killProcessTree(child)`
    - `startNativeHost({ stdin, stdout, spawnImpl, detectBinariesImpl, downloadsDir, idleTimeoutMs, uploadBaseUrl })` speaking protocol:
      - Inbound: `ping`, `probe`, `probe_playlist`, `download` (with `reqId` ack), `batch_download` (with `reqId` ack, sequential folder delivery to PC and/or Drive), `cancel`, `drive_token_reply`
      - Outbound: `response`, `job_progress` (`status` strictly in `analyzing|downloading|muxing|uploading|completed|cancelled|error`, `speedBps`, `etaSeconds`, delta `itemStatePatch: { [id]: { state, label, detail? } }`), `drive_refresh_token`, `keepalive`
  - `companion/setup.mjs`:
    - CLI `node companion/setup.mjs install <EXTENSION_ID> [--replace]` and `node companion/setup.mjs uninstall`
    - Exported pure helpers: `HOST_NAME`, `validateExtensionId`, `getBrowserHostTargets(platform, homeDir, env)`, `mergeHostManifest(existing, extensionId, launcherPath, { replace })`, `renderLauncherContent(platform, nodePath, hostPath)`

- [ ] **Step 1: Write failing tests in `tests/companion.test.mjs`** covering:
  - `ytdlp.mjs`: WinGet depth-3 filtered `ffmpeg.exe` discovery (win32 `.exe` only, never `.cmd`), `--js-runtimes` probe + `buildChildEnv`; security validators (reject `file://`, `\r\n`, `subtitleLang='all'`, `../`, `C:\`, sanitize `CON`/`NUL`/180-char emoji titles); `normalizeProbeJson` (4K/1080p60/720p progressive/M4A/MP3, vertical Short `1080×1920` → `1080p`, strip `"live_chat"`, cap auto-captions `<= 15`, `isLive: true`, gating without `ffmpeg`); `normalizePlaylistJson` (filter `[Private video]`/`[Deleted video]`, truncate titles/uploaders, `truncated: true`); `buildDownloadArgs` (`--no-simulate --progress --no-colors --ignore-config --no-playlist --match-filter "!is_live & live_status!=is_upcoming"`, `-S res:1080,...`, `--ffmpeg-location`, `--js-runtimes`), `buildPlaylistProbeArgs` (`--yes-playlist --playlist-end 251`), `buildSubtitleArgs`; `parseProgressLine` (dual-stream monotonic `0–85%`→`85–95%`→`96–99%`, audio-only `0–95%`, `"NA"` never produces `NaN`, `OVDH_PP`, `OVDH_FILE`).
  - `host.mjs`: `encodeNativeMessage`/`createNativeReader`/`createNativeWriter` (fragmented chunks, UTF-8 accents, multi-frame buffer, invalid len rejection, `950 KiB` cap); `deliverLocalFile` (collision `(2)` + simulated `EXDEV` `copyFile+unlink`); full stdio subprocess integration test spawning `startNativeHost` with injected `spawnImpl` running `spawn(process.execPath, [stubMjs, ...args], opts)` testing `ping`, `probe`, `download` (video parsing `OVDH_PROG` from `stderr` + `OVDH_FILE` from `stdout`, actual file ext), `download` (subtitle `.vtt → .srt` + missing subtitle exit `0` error), `download` (`destination: 'both'` preserving local file on Drive failure), `batch_download` (sequential folder delivery, delta `itemStatePatch`, skipping live `does not pass filter` exit `0`, failing cleanly when 0 items succeed), 4th concurrent download rejection without leaking `activeJobs`, `cancel` killing sleeping child + removing `openvdh-*` dir without `EBUSY`, and abrupt `stdin.end()` killing child + removing temp dir + exiting `0`.
  - `setup.mjs`: `validateExtensionId`, `getBrowserHostTargets` for `win32`/`darwin` (`Microsoft Edge`)/`linux`, `mergeHostManifest` (`allowed_origins` dedupe + `--replace`), `renderLauncherContent` (Windows `.cmd` UTF-8 **no BOM** + `setlocal DisableDelayedExpansion` + `chcp 65001 >nul 2>&1` + `%`→`%%`; POSIX `.sh` single-quote escaping + `0o755`).
- [ ] **Step 2: Run `node --test tests/companion.test.mjs` to confirm RED**
- [ ] **Step 3: Implement `companion/ytdlp.mjs`, `companion/host.mjs`, `companion/setup.mjs`, update `.gitignore`, delete legacy `.ps1`/`.cmd`**
  - In `host.mjs`: line 1 redirects `console.log = (...a) => console.error(...a)`. Use a 15-line `createDiskSliceBlob(filePath, size, mimeType)` reading chunks in a loop (guarding short reads) passed straight to `uploadBlobToGoogleDrive` from `../shared/gdrive-client.js` (never passing `uploadBaseUrl` from Native Messaging input). Max 3 concurrent downloads, probe queue up to 16 running 2 concurrently, 45s/90s probe timeouts, 60s idle exit timer, 15s `keepalive` while active jobs exist, `killProcessTree` awaiting `taskkill`/`SIGTERM`+`'close'` + `fs.rm(..., { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })`, and shared refreshed Drive token across remaining `batch_download` items.
- [ ] **Step 4: Run `node --test tests/companion.test.mjs` to confirm GREEN (0 failures, 0 warnings, 0 stray temp dirs)**
- [ ] **Step 5: Commit** (`feat(companion): implement cross-platform Node.js host, yt-dlp engine, and setup CLI`)

---

### Task 3: Persistent Native Port Client & Service Worker Orchestration

**Files:**
- Modify: `shared/companion-bridge.js`
- Modify: `background/service-worker.js`
- Modify: `manifest.json`
- Modify: `tests/companion.test.mjs`

**Interfaces:**
- Consumes: `shared/youtube-utils.js` (`parseYouTubeUrl`, `normalizeProbeCacheKey`), `shared/gdrive-client.js`
- Produces:
  - `shared/companion-bridge.js`: `COMPANION_HOST_NAME`, `buildProbeCacheKey(kind, url, maxItems?)`, `mergeCompanionJobPatch(prevJob, patch)`, `createCompanionClient({ connectNative, idleTimeoutMs, onJobProgress, onDriveRefreshToken, onDisconnect })`
  - `background/service-worker.js`: `SW_VERSION = '3.1.0'`, `'COMPANION_V31'` in `PING_SW.capabilities`, actions `COMPANION_PING`, `COMPANION_PROBE`, `COMPANION_PROBE_PLAYLIST`, `COMPANION_DOWNLOAD`, `COMPANION_BATCH_DOWNLOAD`, Companion cancel routing in `CONTROL_BG_DOWNLOAD`, 8-line in-memory `Map` probe cache (10-min TTL, max 40 entries), coalesced `bg_downloads` progress (280 ms with deep-merged `itemStatePatch`), `onDisconnect` + cold-start orphaned job reconciliation.
  - `manifest.json`: `"version": "3.1.0"`

- [ ] **Step 1: Write failing tests in `tests/companion.test.mjs` for `shared/companion-bridge.js`**
  - Verify `ping()` normalizes `{ ok: true, installed: true, ... }`, ignores `{ type: 'keepalive' }` frames, multiplexes concurrent `ping`/`probe`/`startDownload` (`reqId` ack), does not leak `activeJobIds` when `startDownload` ack returns `ok: false`, auto-disconnects after `idleTimeoutMs` when idle and reconnects cleanly, and rejects all pending RPCs + invokes `onDisconnect` on abrupt `port.onDisconnect`.
  - Verify `buildProbeCacheKey('probe', url)` vs `buildProbeCacheKey('playlist', url, 250)` never collide on `watch?v=abc&list=PL123`.
  - Verify `mergeCompanionJobPatch(prevJob, patch)` deep-merges `itemStatePatch` into `itemStates` and strips `itemStatePatch`.
- [ ] **Step 2: Run `node --test tests/companion.test.mjs` to confirm RED**
- [ ] **Step 3: Implement `shared/companion-bridge.js`, update `background/service-worker.js`, and bump `manifest.json` to `3.1.0`**
  - In `service-worker.js`: resolve `resolveDriveUploadContext` BEFORE inserting `bg_downloads` entry; roll back entry if host ack fails; check `job.source === 'companion'` in `CONTROL_BG_DOWNLOAD` BEFORE forwarding to Offscreen; handle `onDriveRefreshToken` via `resolveDriveUploadContext({ subfolder, forceRefresh: true })`; reconcile active `source === 'companion'` jobs as `status: 'error'` on cold start and `onDisconnect`.
- [ ] **Step 4: Run `node --test tests/companion.test.mjs` and Headless Chrome `tests/test-runner.html` to confirm GREEN**
- [ ] **Step 5: Commit** (`feat(sw): integrate persistent Companion port, probe cache, Drive token refresh, and cancel routing`)

---

### Task 4: OpenVDH Studio Popup & Batch Explorer UI (YouTube, Playlists, Setup Card & 1,000+ Sites)

**Files:**
- Modify: `popup/popup.html`, `popup/popup.js`, `popup/popup.css`
- Modify: `batch/batch.html`, `batch/batch.js`, `batch/batch.css`

**Interfaces:**
- Consumes: `shared/youtube-utils.js` (`parseYouTubeUrl`, `isYouTubeUrl`), SW actions `PING_SW` (`COMPANION_V31`), `COMPANION_PING`, `COMPANION_PROBE`, `COMPANION_PROBE_PLAYLIST`, `COMPANION_DOWNLOAD`, `COMPANION_BATCH_DOWNLOAD`, `CONTROL_BG_DOWNLOAD`.
- Produces:
  - **Popup (`v3.1`):**
    - Calls `checkCompanion(false)` on init regardless of `viewScope` and reads `Boolean(res?.ytdlp?.installed)` / `Boolean(res?.ffmpeg?.installed)`.
    - Removes legacy YouTube block from `renderContextBanner()`.
    - Renders `#companion-panel` (hidden in `viewScope === 'all'` and in `Galeria`/`Legendas`/`Streams`; hides `#empty-state` while visible; never flickers on `bg_downloads`-only storage updates):
      - Disconnected / missing `yt-dlp`: Studio Setup Card with status dots (`Host`, `yt-dlp`, `ffmpeg`), OS tabs (`Windows | macOS | Linux`), copyable prerequisite + `node companion/setup.mjs install ${chrome.runtime?.id || '<SEU_EXTENSION_ID>'}`, *Testar conexão* button (auto-probes on connect), secondary *Copiar yt-dlp*.
      - YouTube `kind === 'other'`: compact hint to open a video, Short, or playlist.
      - Private list `WL`/`LL` or Mix `playlist?list=RD...`: friendly notice explaining limitation.
      - Public playlist (`kind === 'playlist'`): title + count (+ truncation note), **`Abrir playlist no Lote (N vídeos)`** (`batch/batch.html?companionUrl=${encodeURIComponent(parsedYt.playlistUrl)}`) and **`Baixar tudo (Melhor MP4)`** (`COMPANION_BATCH_DOWNLOAD` to folder `playlist.title`).
      - Video / Short: compact header + `Playlist detectada · Abrir playlist no Lote` bar (normal playlists only; subtle notice if `WL`/`LL`) + `AO VIVO` disabled notice when `isLive` + quality preset cards (`2160p/1440p/1080p/720p/480p/360p/M4A/MP3`, disabling `requiresFfmpeg` when `!hasFfmpeg`) respecting global `PC | Drive | Ambos`; feeds `probe.subtitles` as `source: 'companion_subtitle'` into `Legendas` tab & `count-subtitle` (deduplicating sniffed YouTube `.vtt`, handling `COMPANION_DOWNLOAD` with `subtitleAuto: Boolean(item.isAuto)`, excluded from Offscreen `#popup-batch-bar`).
      - Non-YouTube pages with Companion connected: discrete footer & empty-state button **"Extrair via Companion"** running on-demand `COMPANION_PROBE` (cleared on `btnClear`).
    - `renderBgDownloads`: hides `Pausar` when `job.source === 'companion'`, displays `speedBps` + formatted `etaSeconds` + PT-BR phase labels (`video`, `audio`, `muxing`, `batch_individual`, `uploading`).
  - **Batch Explorer (`v3.1`):**
    - Adds `Companion (YouTube / Playlists / 1.000+ sites)` scan mode + `Áudio M4A` / `Áudio MP3` quality options (mapped to `'best'` for non-Companion web items).
    - Reads `?companionUrl=<URL>` on load to auto-fill and scan immediately.
    - Intercepts YouTube URLs (in `auto` & `companion` modes) BEFORE fast/deep scan; handles `WL`/`LL` & `RD...` Mix errors cleanly; expands playlists setting `title: entry.title`, `pageTitle: entry.title`, `playlistTitle: data.title`, `playlistIndex: entry.index`, `duration`, `uploader`, `YT` badge (searchable by video title; never pre-selecting `isLive: true`).
    - Dispatches Companion items sequentially via `COMPANION_BATCH_DOWNLOAD` into clean folder (`Downloads/<Subfolder>/` or Drive `OpenVDH/<Subfolder>/`), syncing `activeCompanionJobId` live progress & `itemStates` and wiring `btnBatchStop` to cancel it; in mixed batches, checks `batchCancelled` before running web items (which retain `1 único .ZIP`).

- [ ] **Step 1: Implement Popup HTML/CSS/JS updates (`popup/popup.html`, `popup/popup.css`, `popup/popup.js`)**
- [ ] **Step 2: Implement Batch Explorer HTML/CSS/JS updates (`batch/batch.html`, `batch/batch.css`, `batch/batch.js`)**
- [ ] **Step 3: Visually QA Popup (Setup Card, YouTube Presets Dark & Light, Live Guard) & Batch Explorer (Playlist items) in Headless Chrome with 0 JS console errors**
- [ ] **Step 4: Commit** (`feat(ui): add YouTube quality cards, guided Companion setup, subtitles, and playlist batch support`)

---

### Task 5: CI Pipeline, Documentation & End-to-End Verification

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `README.md`
- Modify: `CHANGELOG.md`
- Modify: `CONTRIBUTING.md`

**Interfaces:**
- Consumes: `tests/companion.test.mjs`, `tests/test-runner.html`, `companion/*.mjs`
- Produces: Green CI workflow covering manifest + all `.js`/`.mjs` syntax + `node --test tests/companion.test.mjs` + 17-case Chromium CDP suite, plus concise cross-platform v3.1 docs.

- [ ] **Step 1: Update `.github/workflows/ci.yml`**
  - Validate `.mjs` files directly (`node --check <full>`) in `companion/` and `tests/` alongside existing `*.js` directories (keeping `content/*.js` classic).
  - Add step `Run Companion App Node.js test suite`: `node --test tests/companion.test.mjs`.
  - Update Chromium step title to `Run 17-case automated suite in Headless Chrome`.
- [ ] **Step 2: Update `README.md`, `CHANGELOG.md`, and `CONTRIBUTING.md`**
  - Document cross-platform Windows/macOS/Linux `node companion/setup.mjs install <EXTENSION_ID>` setup, YouTube quality cards, Shorts, M4A/MP3, pure-JS `.srt` subtitles, Playlists in Batch Explorer, 1,000+ sites, and direct Companion→Google Drive upload.
- [ ] **Step 3: Run full local verification**
  - Syntax check across every `.js` and `.mjs` file (`0` errors).
  - `node --test tests/companion.test.mjs` (`ALL PASS`, `0` failures, pristine output).
  - Headless Chrome `tests/test-runner.html` (`TEST_SUMMARY: 17/17 PASSED, 0 FAILED`).
- [ ] **Step 4: Commit** (`docs(release): update CI workflow and documentation for v3.1 cross-platform Companion`)
