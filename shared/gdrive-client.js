// shared/gdrive-client.js
// Pure-JS Google Drive API v3 OAuth 2.0 (chrome.identity.launchWebAuthFlow) &
// Resumable Chunked Upload client (zero external dependencies, zero backend server).

const DRIVE_AUTH_KEY = 'openvdh_gdrive_auth';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const DRIVE_SCOPES = 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email';

// Google Drive Resumable Upload requires every non-final chunk to be an exact multiple of 256 KiB.
export const DRIVE_CHUNK_SIZE = 16 * 256 * 1024; // 4 MiB

const DRIVE_MIME_BY_EXT = {
  '.mp4': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.zip': 'application/zip'
};

/**
 * Redacts Google OAuth access tokens and Bearer header values from error/log messages.
 */
export function scrubSensitiveTokens(text) {
  return String(text ?? '')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/Bearer\s+\S+/gi, '[REDACTED]');
}

/**
 * Infers a Google Drive MIME type from a filename extension.
 */
export function inferDriveMimeType(filename) {
  const leaf = String(filename || '').split(/[\\/]/).pop() || '';
  const dot = leaf.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  const ext = leaf.slice(dot).toLowerCase();
  return DRIVE_MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * Returns the exact chromiumapp.org redirect URI that must be added to the user's
 * Google Cloud OAuth 2.0 Web Application Client ID.
 */
export function getExtensionRedirectUri() {
  if (chrome?.identity?.getRedirectURL) {
    return chrome.identity.getRedirectURL('oauth2');
  }
  const id = chrome?.runtime?.id || '<EXTENSION_ID>';
  return `https://${id}.chromiumapp.org/oauth2`;
}

/**
 * Extracts a Google Drive Folder ID from either a full Drive folder URL or a raw folder ID string.
 * Returns '' if the input looks like a plain human folder name (e.g. "OpenVDH" or "Animes").
 */
export function extractDriveFolderId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';

  // Full URL: https://drive.google.com/drive/folders/<ID> or /drive/u/0/folders/<ID>
  const urlMatch = /drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders|open\?id=)\/?([a-zA-Z0-9_-]{12,})/i.exec(raw);
  if (urlMatch) return urlMatch[1];

  const idParamMatch = /[?&]id=([a-zA-Z0-9_-]{12,})/i.exec(raw);
  if (idParamMatch && raw.includes('drive.google.com')) return idParamMatch[1];

  // Raw Drive ID: typically 25–44 chars, no spaces or slashes, containing digits/mixed chars
  if (/^[a-zA-Z0-9_-]{18,64}$/.test(raw) && !raw.includes(' ') && /[0-9_-]/.test(raw)) {
    return raw;
  }

  return '';
}

/**
 * Builds the Google OAuth 2.0 authorization URL for launchWebAuthFlow.
 */
export function buildGoogleOAuthUrl({
  clientId,
  redirectUri,
  state,
  prompt = 'select_account',
  loginHint = ''
}) {
  const params = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    redirect_uri: redirectUri,
    response_type: 'token',
    scope: DRIVE_SCOPES,
    include_granted_scopes: 'true',
    state
  });
  if (prompt) params.set('prompt', prompt);
  if (loginHint) params.set('login_hint', loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/**
 * Parses OAuth 2.0 token response from the redirect URL fragment (#access_token=...).
 */
export function parseOAuthFragment(redirectUrl, expectedState = '') {
  if (!redirectUrl || typeof redirectUrl !== 'string') {
    throw new Error('URL de retorno OAuth vazia.');
  }
  const parsed = new URL(redirectUrl);
  const hash = (parsed.hash || '').replace(/^#/, '');
  const query = (parsed.search || '').replace(/^\?/, '');
  const params = new URLSearchParams(hash || query);

  const oauthError = params.get('error');
  if (oauthError) {
    const desc = params.get('error_description') || oauthError;
    throw new Error(`Autorização Google recusada: ${desc}`);
  }

  if (expectedState && params.get('state') !== expectedState) {
    throw new Error('Falha de validação OAuth (state divergente).');
  }

  const accessToken = params.get('access_token') || '';
  if (!accessToken) {
    throw new Error('Token de acesso não retornado pelo Google.');
  }

  const expiresIn = Math.max(60, Number(params.get('expires_in')) || 3600);
  return {
    accessToken,
    expiresIn,
    expiresAt: Date.now() + expiresIn * 1000
  };
}

/**
 * Parses Google Drive's HTTP 308 Range header (e.g. "bytes=0-4194303") into the next byte offset.
 */
export function parseDriveRangeHeader(rangeHeader) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const m = /bytes[=\s]+\d+-(\d+)/i.exec(rangeHeader.trim());
  if (!m) return null;
  const lastByte = Number(m[1]);
  return Number.isFinite(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

export async function readDriveAuthState() {
  if (!chrome?.storage?.local) return null;
  try {
    const res = await chrome.storage.local.get(DRIVE_AUTH_KEY);
    return res[DRIVE_AUTH_KEY] || null;
  } catch {
    return null;
  }
}

export async function saveDriveAuthState(state) {
  if (!chrome?.storage?.local) return;
  await chrome.storage.local.set({ [DRIVE_AUTH_KEY]: state });
}

export async function clearDriveAuthState() {
  if (!chrome?.storage?.local) return;
  await chrome.storage.local.remove(DRIVE_AUTH_KEY);
}

async function fetchGoogleUserEmail(accessToken) {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.email) return data.email;
    }
  } catch {
    // Fallback to Drive about endpoint
  }
  try {
    const res = await fetch(`${DRIVE_API_BASE}/about?fields=user(emailAddress,displayName)`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (res.ok) {
      const data = await res.json();
      return data?.user?.emailAddress || data?.user?.displayName || '';
    }
  } catch {
    // ignore
  }
  return '';
}

function generateNonce() {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Runs OAuth 2.0 via chrome.identity.launchWebAuthFlow and caches the token + user email.
 */
export async function authenticateGoogleDrive({
  clientId,
  interactive = true,
  loginHint = '',
  prompt = ''
} = {}) {
  const cleanClientId = String(clientId || '').trim();
  if (!cleanClientId) {
    throw new Error('Configure seu Google OAuth Client ID nas configurações do Google Drive primeiro.');
  }
  if (!chrome?.identity?.launchWebAuthFlow) {
    throw new Error('Permissão chrome.identity indisponível. Recarregue a extensão em chrome://extensions.');
  }

  const redirectUri = getExtensionRedirectUri();
  const state = generateNonce();
  const authUrl = buildGoogleOAuthUrl({
    clientId: cleanClientId,
    redirectUri,
    state,
    prompt: interactive ? (prompt || 'consent select_account') : 'none',
    loginHint
  });

  const redirectResponse = await new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url: authUrl, interactive }, (responseUrl) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message || 'Falha na autenticação Google.'));
        return;
      }
      if (!responseUrl) {
        reject(new Error('Autenticação cancelada pelo usuário.'));
        return;
      }
      resolve(responseUrl);
    });
  });

  const tokenData = parseOAuthFragment(redirectResponse, state);
  const email = (await fetchGoogleUserEmail(tokenData.accessToken)) || loginHint || '';

  const authState = {
    accessToken: tokenData.accessToken,
    expiresAt: tokenData.expiresAt,
    email,
    clientId: cleanClientId,
    connectedAt: Date.now()
  };
  await saveDriveAuthState(authState);
  return authState;
}

/**
 * Returns a valid non-expired Google Drive access token, silently refreshing when expired.
 */
export async function getValidDriveToken({
  clientId,
  interactive = false,
  forceRefresh = false
} = {}) {
  const cleanClientId = String(clientId || '').trim();
  const cached = await readDriveAuthState();

  const matchesClient = !cleanClientId || !cached?.clientId || cached.clientId === cleanClientId;
  const stillValid = cached?.accessToken && matchesClient && (cached.expiresAt || 0) > Date.now() + 90_000;

  if (!forceRefresh && stillValid) {
    return cached;
  }

  const targetClientId = cleanClientId || cached?.clientId || '';
  if (!targetClientId) {
    throw new Error('Google Drive não configurado. Informe o Client ID e conecte sua conta.');
  }

  // Try silent refresh first (works seamlessly without popping up any window when Google session is active)
  try {
    return await authenticateGoogleDrive({
      clientId: targetClientId,
      interactive: false,
      loginHint: cached?.email || ''
    });
  } catch (silentErr) {
    if (!interactive) {
      throw new Error(
        'Sessão do Google Drive expirou. Abra as configurações do OpenVDH e clique em "Conectar Google Drive" novamente.'
      );
    }
    return authenticateGoogleDrive({
      clientId: targetClientId,
      interactive: true,
      loginHint: cached?.email || '',
      prompt: 'select_account'
    });
  }
}

export async function disconnectGoogleDrive() {
  const cached = await readDriveAuthState();
  if (cached?.accessToken) {
    try {
      await fetch(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(cached.accessToken)}`,
        { method: 'POST' }
      );
    } catch {
      // Best-effort revocation
    }
  }
  await clearDriveAuthState();
  return { ok: true };
}

function escapeDriveQueryValue(str) {
  return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

const inFlightFolderLookups = new Map();

async function findOrCreateSingleFolder(accessToken, folderName, parentId = 'root') {
  const cleanName = String(folderName || '').trim();
  if (!cleanName) return parentId === 'root' ? '' : parentId;

  const dedupeKey = `${parentId || 'root'}\0${cleanName}`;
  const existingPromise = inFlightFolderLookups.get(dedupeKey);
  if (existingPromise) return existingPromise;

  const promise = (async () => {
    const parentClause = parentId ? ` and '${escapeDriveQueryValue(parentId)}' in parents` : '';
    const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQueryValue(cleanName)}' and trashed = false${parentClause}`;

    const searchRes = await fetch(
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1&spaces=drive`,
      {
        headers: { Authorization: `Bearer ${accessToken}` }
      }
    );

    if (searchRes.status === 401) {
      const err = new Error('Token do Google Drive expirado (401).');
      err.status = 401;
      throw err;
    }
    if (!searchRes.ok) {
      const err = new Error(`Erro ao consultar pasta no Google Drive (HTTP ${searchRes.status}).`);
      err.status = searchRes.status;
      throw err;
    }

    const searchData = await searchRes.json();
    if (Array.isArray(searchData.files) && searchData.files.length > 0) {
      return searchData.files[0].id;
    }

    // Folder doesn't exist yet -> create it
    const meta = {
      name: cleanName,
      mimeType: 'application/vnd.google-apps.folder'
    };
    if (parentId && parentId !== 'root') {
      meta.parents = [parentId];
    }

    const createRes = await fetch(`${DRIVE_API_BASE}/files?fields=id,name`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8'
      },
      body: JSON.stringify(meta)
    });

    if (createRes.status === 401) {
      const err = new Error('Token do Google Drive expirado (401).');
      err.status = 401;
      throw err;
    }
    if (!createRes.ok) {
      const err = new Error(`Erro ao criar pasta "${cleanName}" no Google Drive (HTTP ${createRes.status}).`);
      err.status = createRes.status;
      throw err;
    }
    const created = await createRes.json();
    return created.id;
  })().finally(() => {
    if (inFlightFolderLookups.get(dedupeKey) === promise) {
      inFlightFolderLookups.delete(dedupeKey);
    }
  });

  inFlightFolderLookups.set(dedupeKey, promise);
  return promise;
}

/**
 * Resolves (or creates) the destination Google Drive folder hierarchy:
 * - If baseFolderId is provided (or extractable from baseFolderName URL), starts inside that folder.
 * - Otherwise ensures baseFolderName (default "OpenVDH") inside My Drive root.
 * - Then ensures any nested subfolderPath segments (e.g. "Animes/Temp 1").
 */
export async function ensureDriveFolderPath({
  accessToken,
  baseFolderId = '',
  baseFolderName = 'OpenVDH',
  subfolderPath = ''
}) {
  const detectedId = extractDriveFolderId(baseFolderId) || extractDriveFolderId(baseFolderName);
  let currentParent = detectedId || 'root';

  if (!detectedId) {
    const baseSegments = String(baseFolderName || 'OpenVDH')
      .split(/[\\/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const seg of baseSegments) {
      currentParent = await findOrCreateSingleFolder(accessToken, seg, currentParent);
    }
  }

  const subSegments = String(subfolderPath || '')
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of subSegments) {
    currentParent = await findOrCreateSingleFolder(accessToken, seg, currentParent);
  }

  const folderId = currentParent === 'root' ? '' : currentParent;
  return {
    folderId,
    folderUrl: folderId ? `https://drive.google.com/drive/folders/${folderId}` : 'https://drive.google.com/drive/my-drive'
  };
}

function normalizeUploadedFile(fileData, leafName, totalBytes) {
  const safeLink =
    typeof fileData.webViewLink === 'string' && /^https?:\/\//i.test(fileData.webViewLink)
      ? fileData.webViewLink
      : `https://drive.google.com/file/d/${encodeURIComponent(fileData.id)}/view`;
  return {
    id: fileData.id,
    name: fileData.name || leafName,
    size: Number(fileData.size) || totalBytes,
    webViewLink: safeLink
  };
}

/**
 * Uploads any Blob or async disk-slice adapter directly to Google Drive using the Resumable
 * Upload API v3 in 4 MiB chunks (256 KiB aligned) with live progress, pause/resume, cancel,
 * HTTP 308 resume recovery, and automatic 401 token refresh.
 */
export async function uploadBlobToGoogleDrive({
  blob,
  filename,
  mimeType = '',
  accessToken,
  folderId = '',
  chunkSize = DRIVE_CHUNK_SIZE,
  uploadBaseUrl = DRIVE_UPLOAD_BASE,
  tokenRefreshTimeoutMs = 20_000,
  onProgress = () => {},
  signal = null,
  waitIfPaused = async () => {},
  onTokenExpired = null
}) {
  if (!blob) throw new Error('Arquivo inválido para envio ao Google Drive.');
  if (!accessToken) throw new Error('Token do Google Drive ausente.');

  const leafName = String(filename || 'video.mp4').split(/[\\/]/).pop() || 'video.mp4';
  const resolvedMime = mimeType || blob.type || inferDriveMimeType(leafName);
  const totalBytes = blob.size;
  const uploadBase = String(uploadBaseUrl || DRIVE_UPLOAD_BASE).replace(/\/+$/, '');
  let token = accessToken;

  // Align non-final chunks strictly to 256 KiB multiples
  const unit = 256 * 1024;
  const alignedChunkSize = Math.max(unit, Math.floor((Number(chunkSize) || DRIVE_CHUNK_SIZE) / unit) * unit);

  const refreshTokenWithTimeout = async () => {
    if (typeof onTokenExpired !== 'function') return '';
    const timeoutMs = Math.max(1, Number(tokenRefreshTimeoutMs) || 20_000);
    let timer = null;
    try {
      return await Promise.race([
        Promise.resolve(onTokenExpired()),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`Timeout ao renovar token do Google Drive (${timeoutMs} ms).`);
            err.noRetry = true;
            reject(err);
          }, timeoutMs);
        })
      ]);
    } catch (err) {
      if (err && typeof err === 'object') {
        err.noRetry = true;
        throw err;
      }
      const wrapped = new Error(String(err));
      wrapped.noRetry = true;
      throw wrapped;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const initSession = async (allowRefresh = true) => {
    const metadata = {
      name: leafName,
      mimeType: resolvedMime
    };
    if (folderId) {
      metadata.parents = [folderId];
    }

    const res = await fetch(
      `${uploadBase}/files?uploadType=resumable&fields=id,name,size,webViewLink`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': resolvedMime,
          'X-Upload-Content-Length': String(totalBytes)
        },
        body: JSON.stringify(metadata),
        signal: signal || undefined
      }
    );

    if (res.status === 401 && allowRefresh && typeof onTokenExpired === 'function') {
      const refreshed = await refreshTokenWithTimeout();
      if (refreshed) {
        token = refreshed;
        return initSession(false);
      }
    }

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error?.message) detail = j.error.message;
      } catch {
        // ignore
      }
      throw new Error(`Falha ao iniciar upload no Google Drive: ${detail}`);
    }

    const sessionUri = res.headers.get('Location') || res.headers.get('location');
    if (!sessionUri) {
      throw new Error('Google Drive não retornou URI de sessão resumível.');
    }
    return sessionUri;
  };

  const queryUploadedOffset = async (sessionUri, allowRefresh = true) => {
    try {
      const qRes = await fetch(sessionUri, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Range': `bytes */${totalBytes}`
        },
        signal: signal || undefined
      });
      if (qRes.status === 401 && allowRefresh && typeof onTokenExpired === 'function') {
        const refreshed = await refreshTokenWithTimeout();
        if (refreshed) {
          token = refreshed;
          return queryUploadedOffset(sessionUri, false);
        }
      }
      if (qRes.status === 308) {
        const parsed = parseDriveRangeHeader(qRes.headers.get('Range'));
        return parsed ?? 0;
      }
      if (qRes.status === 200 || qRes.status === 201) {
        return { completedData: await qRes.json() };
      }
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted || err?.noRetry) throw err;
    }
    return null;
  };

  try {
    if (signal?.aborted) throw new DOMException('Upload cancelado.', 'AbortError');
    const sessionUri = await initSession();

    // Edge case: 0-byte file (must not send Content-Range: bytes 0--1/0)
    if (totalBytes === 0) {
      const emptyRes = await fetch(sessionUri, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': resolvedMime,
          'Content-Length': '0'
        },
        body: new Uint8Array(0),
        signal: signal || undefined
      });
      if (!emptyRes.ok) throw new Error(`Falha no upload vazio (HTTP ${emptyRes.status}).`);
      const normalized = normalizeUploadedFile(await emptyRes.json(), leafName, 0);
      onProgress({ uploadedBytes: 0, totalBytes: 0, percent: 100, speedBps: 0, etaSeconds: 0 });
      return normalized;
    }

    let offset = 0;
    let retries = 0;
    let stalled308Count = 0;
    const maxRetries = 4;
    const startedAt = Date.now();

    onProgress({ uploadedBytes: 0, totalBytes, percent: 0, speedBps: 0, etaSeconds: null });

    while (offset < totalBytes) {
      if (signal?.aborted) throw new DOMException('Upload cancelado.', 'AbortError');
      await waitIfPaused();
      if (signal?.aborted) throw new DOMException('Upload cancelado.', 'AbortError');

      const end = Math.min(offset + alignedChunkSize, totalBytes);
      const slice = await Promise.resolve(blob.slice(offset, end));
      const contentRange = `bytes ${offset}-${end - 1}/${totalBytes}`;

      try {
        const res = await fetch(sessionUri, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': resolvedMime,
            'Content-Range': contentRange
          },
          body: slice,
          signal: signal || undefined
        });

        if (res.status === 200 || res.status === 201) {
          const normalized = normalizeUploadedFile(await res.json(), leafName, totalBytes);
          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          onProgress({
            uploadedBytes: totalBytes,
            totalBytes,
            percent: 100,
            speedBps: totalBytes / elapsedSec,
            etaSeconds: 0
          });
          return normalized;
        }

        if (res.status === 308) {
          const confirmedOffset = parseDriveRangeHeader(res.headers.get('Range'));
          const nextOffset = confirmedOffset !== null ? confirmedOffset : 0;
          if (nextOffset <= offset) {
            stalled308Count++;
            if (stalled308Count >= maxRetries) {
              const stallErr = new Error(`Upload para o Google Drive estagnado em ${nextOffset} bytes após ${maxRetries} respostas HTTP 308.`);
              stallErr.noRetry = true;
              throw stallErr;
            }
          } else {
            stalled308Count = 0;
            retries = 0;
          }
          offset = nextOffset;

          const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
          const speedBps = offset / elapsedSec;
          const percent = Math.min(99, Math.round((offset / totalBytes) * 100));
          const etaSeconds = speedBps > 0 ? Math.max(0, (totalBytes - offset) / speedBps) : null;
          onProgress({ uploadedBytes: offset, totalBytes, percent, speedBps, etaSeconds });
          continue;
        }

        if (res.status === 401 && typeof onTokenExpired === 'function' && retries < maxRetries) {
          retries++;
          const refreshed = await refreshTokenWithTimeout();
          if (refreshed) {
            token = refreshed;
            const synced = await queryUploadedOffset(sessionUri, false);
            if (synced && typeof synced === 'object' && synced.completedData) {
              const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
              onProgress({
                uploadedBytes: totalBytes,
                totalBytes,
                percent: 100,
                speedBps: totalBytes / elapsedSec,
                etaSeconds: 0
              });
              return normalizeUploadedFile(synced.completedData, leafName, totalBytes);
            }
            if (typeof synced === 'number') offset = synced;
            continue;
          }
        }

        if ((res.status >= 500 || res.status === 429 || res.status === 408) && retries < maxRetries) {
          retries++;
          await new Promise((r) => setTimeout(r, 700 * retries));
          const synced = await queryUploadedOffset(sessionUri);
          if (synced && typeof synced === 'object' && synced.completedData) {
            return normalizeUploadedFile(synced.completedData, leafName, totalBytes);
          }
          if (typeof synced === 'number') offset = synced;
          continue;
        }

        let errMsg = `HTTP ${res.status}`;
        try {
          const j = await res.json();
          if (j?.error?.message) errMsg = j.error.message;
        } catch {
          // ignore
        }
        const httpErr = new Error(`Falha ao enviar para o Google Drive: ${errMsg}`);
        httpErr.status = res.status;
        httpErr.noRetry = true;
        throw httpErr;
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw new DOMException('Upload cancelado.', 'AbortError');
        }
        if (err?.noRetry) {
          throw err;
        }
        if (retries < maxRetries) {
          retries++;
          await new Promise((r) => setTimeout(r, 700 * retries));
          const synced = await queryUploadedOffset(sessionUri);
          if (synced && typeof synced === 'object' && synced.completedData) {
            return normalizeUploadedFile(synced.completedData, leafName, totalBytes);
          }
          if (typeof synced === 'number') offset = synced;
          continue;
        }
        throw err;
      }
    }

    throw new Error('Upload para o Google Drive terminou sem confirmação final.');
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw new DOMException('Upload cancelado.', 'AbortError');
    }
    const scrubbed = new Error(scrubSensitiveTokens(err?.message || String(err)));
    if (err?.status) scrubbed.status = err.status;
    throw scrubbed;
  } finally {
    token = '';
  }
}
