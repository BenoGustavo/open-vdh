import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { vttToSrt } from '../shared/subtitle-utils.js';
import {
  parseYouTubeUrl,
  isYouTubeUrl,
  isYouTubePlaylistUrl,
  normalizeProbeCacheKey
} from '../shared/youtube-utils.js';
import {
  scrubSensitiveTokens,
  inferDriveMimeType,
  ensureDriveFolderPath,
  uploadBlobToGoogleDrive
} from '../shared/gdrive-client.js';

function makeDiskSliceAdapter(buffer, type = '') {
  return {
    size: buffer.byteLength,
    type,
    async slice(start, end) {
      await Promise.resolve();
      return buffer.subarray(start, end);
    }
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: err?.message || 'mock server error' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('subtitle-utils: Node ESM imports vttToSrt and strips YouTube inline tags', () => {
  const vtt = [
    'WEBVTT',
    'Kind: captions',
    '',
    '00:00:01.000 --> 00:00:04.200 align:start position:0%',
    'Hello <00:00:01.500><c>world</c> <00:00:02.100><c.colorE5E5E5>today</c>',
    '',
    '00:05.000 --> 00:07.500',
    '<c>Second</c> line'
  ].join('\n');

  const srt = vttToSrt(vtt);
  assert.equal(
    srt,
    [
      '1',
      '00:00:01,000 --> 00:00:04,200',
      'Hello world today',
      '',
      '2',
      '00:00:05,000 --> 00:00:07,500',
      'Second line',
      ''
    ].join('\n')
  );
});

test('youtube-utils: classifies videos, shorts, live, youtu.be, playlists, mixes, private lists, other and non-YouTube', () => {
  const cases = [
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: '',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://youtube.com/shorts/abcDEF12345?feature=share',
      expected: {
        isYouTube: true,
        kind: 'short',
        videoId: 'abcDEF12345',
        playlistId: '',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/shorts/abcDEF12345',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=abcDEF12345'
    },
    {
      url: 'https://www.youtube.com/live/dQw4w9WgXcQ?si=xyz',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: '',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://youtu.be/dQw4w9WgXcQ?list=PL1234567890abcdef',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: 'PL1234567890abcdef',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef'
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
      expected: {
        isYouTube: true,
        kind: 'playlist',
        videoId: '',
        playlistId: 'PL1234567890abcdef',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
        playlistUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef'
      },
      isPlaylist: true,
      cacheKey: 'https://www.youtube.com/playlist?list=PL1234567890abcdef'
    },
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL1234567890abcdef&index=3',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: 'PL1234567890abcdef',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef'
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: '',
        isMix: true,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://www.youtube.com/playlist?list=RDdQw4w9WgXcQ',
      expected: {
        isYouTube: true,
        kind: 'playlist',
        videoId: '',
        playlistId: '',
        isMix: true,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: '',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/playlist?list=RDdQw4w9WgXcQ'
    },
    {
      url: 'https://www.youtube.com/playlist?list=WL',
      expected: {
        isYouTube: true,
        kind: 'playlist',
        videoId: '',
        playlistId: '',
        isMix: false,
        isPrivateList: true,
        privateListKind: 'WL',
        canonicalUrl: '',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/playlist?list=WL'
    },
    {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=LL',
      expected: {
        isYouTube: true,
        kind: 'video',
        videoId: 'dQw4w9WgXcQ',
        playlistId: '',
        isMix: false,
        isPrivateList: true,
        privateListKind: 'LL',
        canonicalUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    },
    {
      url: 'https://www.youtube.com/',
      expected: {
        isYouTube: true,
        kind: 'other',
        videoId: '',
        playlistId: '',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: '',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://www.youtube.com/'
    },
    {
      url: 'https://vimeo.com/12345',
      expected: {
        isYouTube: false,
        kind: 'none',
        videoId: '',
        playlistId: '',
        isMix: false,
        isPrivateList: false,
        privateListKind: '',
        canonicalUrl: '',
        playlistUrl: ''
      },
      isPlaylist: false,
      cacheKey: 'https://vimeo.com/12345'
    }
  ];

  for (const tc of cases) {
    assert.deepEqual(parseYouTubeUrl(tc.url), tc.expected, tc.url);
    assert.equal(isYouTubeUrl(tc.url), tc.expected.isYouTube, `isYouTubeUrl(${tc.url})`);
    assert.equal(isYouTubePlaylistUrl(tc.url), tc.isPlaylist, `isYouTubePlaylistUrl(${tc.url})`);
    assert.equal(normalizeProbeCacheKey(tc.url), tc.cacheKey, `normalizeProbeCacheKey(${tc.url})`);
  }
});

test('gdrive-client: inferDriveMimeType and scrubSensitiveTokens', () => {
  assert.equal(inferDriveMimeType('video.MP4'), 'video/mp4');
  assert.equal(inferDriveMimeType('movie.mkv'), 'video/x-matroska');
  assert.equal(inferDriveMimeType('clip.webm'), 'video/webm');
  assert.equal(inferDriveMimeType('audio.m4a'), 'audio/mp4');
  assert.equal(inferDriveMimeType('song.mp3'), 'audio/mpeg');
  assert.equal(inferDriveMimeType('sub.srt'), 'application/x-subrip');
  assert.equal(inferDriveMimeType('sub.vtt'), 'text/vtt');
  assert.equal(inferDriveMimeType('pack.zip'), 'application/zip');
  assert.equal(inferDriveMimeType('file.bin'), 'application/octet-stream');

  assert.equal(
    scrubSensitiveTokens('failed with ya29.secret_tok-1.2 and Bearer tok12345!'),
    'failed with [REDACTED] and [REDACTED]'
  );
});

test('gdrive-client: multi-chunk disk-slice upload sends Auth everywhere, handles missing 308 Range, 503 and 401 refresh', async (t) => {
  const chunkSize = 256 * 1024;
  const totalBytes = 600 * 1024;
  const payload = Buffer.alloc(totalBytes);
  for (let i = 0; i < totalBytes; i++) payload[i] = i % 251;

  const received = Buffer.alloc(totalBytes);
  let committed = 0;
  let chunkPutCalls = 0;
  let refreshCalls = 0;
  const requestLog = [];
  let sessionUrl = '';

  const srv = await startMockServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    const cr = req.headers['content-range'] || '';
    requestLog.push({ method: req.method, url: req.url, auth, cr });

    if (req.method === 'POST' && req.url.startsWith('/files?uploadType=resumable')) {
      assert.equal(auth, 'Bearer ya29.initial');
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }

    if (req.method === 'PUT' && req.url === '/session/1') {
      assert.ok(auth === 'Bearer ya29.initial' || auth === 'Bearer ya29.refreshed', `unexpected auth: ${auth}`);

      if (cr.startsWith('bytes */')) {
        if (committed === 0) {
          res.writeHead(308);
        } else {
          res.writeHead(308, { Range: `bytes=0-${committed - 1}` });
        }
        res.end();
        return;
      }

      const body = await readBody(req);
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
      assert.ok(m, `bad Content-Range: ${cr}`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      assert.equal(body.byteLength, end - start + 1);
      chunkPutCalls++;

      // First chunk PUT: 308 with NO Range header -> client MUST reset offset=0 and resend chunk 1
      if (chunkPutCalls === 1) {
        res.writeHead(308);
        res.end();
        return;
      }

      // Second chunk PUT: retry of chunk 1 succeeds
      if (chunkPutCalls === 2) {
        assert.equal(start, 0);
        assert.equal(end, chunkSize - 1);
        body.copy(received, start);
        committed = end + 1;
        res.writeHead(308, { Range: `bytes=0-${committed - 1}` });
        res.end();
        return;
      }

      // Third chunk PUT: chunk 2 hits transient 503
      if (chunkPutCalls === 3) {
        assert.equal(start, chunkSize);
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'backend unavailable' } }));
        return;
      }

      // Fourth chunk PUT: chunk 2 retry succeeds
      if (chunkPutCalls === 4) {
        assert.equal(start, chunkSize);
        assert.equal(end, chunkSize * 2 - 1);
        body.copy(received, start);
        committed = end + 1;
        res.writeHead(308, { Range: `bytes=0-${committed - 1}` });
        res.end();
        return;
      }

      // Fifth chunk PUT: chunk 3 hits 401 -> triggers refresh + offset sync
      if (chunkPutCalls === 5) {
        assert.equal(start, chunkSize * 2);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'token expired' } }));
        return;
      }

      // Sixth chunk PUT: chunk 3 retry with refreshed token completes upload
      assert.equal(auth, 'Bearer ya29.refreshed');
      assert.equal(start, chunkSize * 2);
      assert.equal(end, totalBytes - 1);
      body.copy(received, start);
      committed = end + 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'drv_multi_1',
        name: 'sample.mp4',
        size: String(totalBytes),
        webViewLink: 'https://drive.google.com/file/d/drv_multi_1/view'
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  sessionUrl = `${srv.baseUrl}/session/1`;
  t.after(() => srv.close());

  const result = await uploadBlobToGoogleDrive({
    blob: makeDiskSliceAdapter(payload, 'video/mp4'),
    filename: 'dir/sample.mp4',
    accessToken: 'ya29.initial',
    chunkSize,
    uploadBaseUrl: srv.baseUrl,
    onTokenExpired: async () => {
      refreshCalls++;
      return 'ya29.refreshed';
    }
  });

  assert.deepEqual(result, {
    id: 'drv_multi_1',
    name: 'sample.mp4',
    size: totalBytes,
    webViewLink: 'https://drive.google.com/file/d/drv_multi_1/view'
  });
  assert.equal(refreshCalls, 1);
  assert.ok(Buffer.compare(received, payload) === 0, 'uploaded bytes must match source payload');

  const queryCalls = requestLog.filter((r) => r.cr === `bytes */${totalBytes}`);
  assert.equal(queryCalls.length, 2, 'must query offset after 503 and after 401');
  assert.equal(queryCalls[0].auth, 'Bearer ya29.initial');
  assert.equal(queryCalls[1].auth, 'Bearer ya29.refreshed');
});

test('gdrive-client: 0-byte upload sends Authorization and Content-Length: 0 without Content-Range', async (t) => {
  let putHeaders = null;
  let sessionUrl = '';
  const srv = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      assert.equal(req.headers.authorization, 'Bearer ya29.zero');
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }
    putHeaders = req.headers;
    const body = await readBody(req);
    assert.equal(body.byteLength, 0);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'drv_zero', name: 'empty.mp4', size: '0' }));
  });
  sessionUrl = `${srv.baseUrl}/session/zero`;
  t.after(() => srv.close());

  const result = await uploadBlobToGoogleDrive({
    blob: makeDiskSliceAdapter(Buffer.alloc(0), 'video/mp4'),
    filename: 'empty.mp4',
    accessToken: 'ya29.zero',
    uploadBaseUrl: srv.baseUrl
  });

  assert.equal(putHeaders.authorization, 'Bearer ya29.zero');
  assert.equal(putHeaders['content-length'], '0');
  assert.equal(putHeaders['content-range'], undefined);
  assert.deepEqual(result, {
    id: 'drv_zero',
    name: 'empty.mp4',
    size: 0,
    webViewLink: 'https://drive.google.com/file/d/drv_zero/view'
  });
});

test('gdrive-client: exact chunk-size multiple (512 KiB) completes in 2 chunks', async (t) => {
  const chunkSize = 256 * 1024;
  const totalBytes = 512 * 1024;
  const payload = Buffer.alloc(totalBytes, 0x42);
  const ranges = [];
  let sessionUrl = '';

  const srv = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }
    ranges.push(req.headers['content-range']);
    await readBody(req);
    if (ranges.length === 1) {
      res.writeHead(308, { Range: `bytes=0-${chunkSize - 1}` });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'drv_exact', name: 'exact.mp4', size: String(totalBytes) }));
  });
  sessionUrl = `${srv.baseUrl}/session/exact`;
  t.after(() => srv.close());

  const result = await uploadBlobToGoogleDrive({
    blob: makeDiskSliceAdapter(payload, 'video/mp4'),
    filename: 'exact.mp4',
    accessToken: 'ya29.exact',
    chunkSize,
    uploadBaseUrl: srv.baseUrl
  });

  assert.deepEqual(ranges, [
    'bytes 0-262143/524288',
    'bytes 262144-524287/524288'
  ]);
  assert.equal(result.id, 'drv_exact');
  assert.equal(result.size, totalBytes);
});

test('gdrive-client: stagnant HTTP 308 throws cleanly after 4 stalled responses', async (t) => {
  let putCalls = 0;
  let sessionUrl = '';
  const srv = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }
    putCalls++;
    await readBody(req);
    res.writeHead(308, { Range: 'bytes=0-100' });
    res.end();
  });
  sessionUrl = `${srv.baseUrl}/session/stall`;
  t.after(() => srv.close());

  await assert.rejects(
    uploadBlobToGoogleDrive({
      blob: makeDiskSliceAdapter(Buffer.alloc(300 * 1024), 'video/mp4'),
      filename: 'stall.mp4',
      accessToken: 'ya29.stall',
      chunkSize: 256 * 1024,
      uploadBaseUrl: srv.baseUrl
    }),
    /308/
  );
  // Attempt 1 advances 0 -> 101; attempts 2, 3, 4, 5 are 4 consecutive stalled 308s.
  assert.equal(putCalls, 5);
});

test('gdrive-client: repeated HTTP 401 on initSession stops after 1 refresh retry and scrubs tokens', async (t) => {
  let postCalls = 0;
  let refreshCalls = 0;
  const srv = await startMockServer(async (req, res) => {
    postCalls++;
    await readBody(req);
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'bad token ya29.leaked and Bearer secret123' } }));
  });
  t.after(() => srv.close());

  await assert.rejects(
    uploadBlobToGoogleDrive({
      blob: makeDiskSliceAdapter(Buffer.alloc(10), 'video/mp4'),
      filename: 'unauth.mp4',
      accessToken: 'ya29.initial',
      uploadBaseUrl: srv.baseUrl,
      onTokenExpired: async () => {
        refreshCalls++;
        return 'ya29.still_bad';
      }
    }),
    (err) => {
      assert.equal(err.message.includes('ya29.leaked'), false);
      assert.equal(err.message.includes('Bearer secret123'), false);
      assert.equal(err.message.includes('[REDACTED]'), true);
      return true;
    }
  );
  assert.equal(postCalls, 2);
  assert.equal(refreshCalls, 1);
});

test('gdrive-client: onTokenExpired timeout rejects cleanly', async (t) => {
  let sessionUrl = '';
  const srv = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }
    await readBody(req);
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired' } }));
  });
  sessionUrl = `${srv.baseUrl}/session/timeout`;
  t.after(() => srv.close());

  const startedAt = Date.now();
  await assert.rejects(
    uploadBlobToGoogleDrive({
      blob: makeDiskSliceAdapter(Buffer.alloc(1024), 'video/mp4'),
      filename: 'timeout.mp4',
      accessToken: 'ya29.old',
      uploadBaseUrl: srv.baseUrl,
      tokenRefreshTimeoutMs: 120,
      onTokenExpired: () => new Promise(() => {})
    }),
    /timeout/i
  );
  assert.ok(Date.now() - startedAt < 2000, 'should fail promptly on token refresh timeout');
});

test('gdrive-client: permanent 403 and non-timeout refresh errors fail immediately on attempt 1', async (t) => {
  let putCalls = 0;
  let refreshCalls = 0;
  let mode = '403';
  let sessionUrl = '';
  const srv = await startMockServer(async (req, res) => {
    if (req.method === 'POST') {
      await readBody(req);
      res.writeHead(200, { Location: sessionUrl });
      res.end();
      return;
    }
    putCalls++;
    await readBody(req);
    if (mode === '403') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'insufficient permissions' } }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'expired' } }));
  });
  sessionUrl = `${srv.baseUrl}/session/perm`;
  t.after(() => srv.close());

  await assert.rejects(
    uploadBlobToGoogleDrive({
      blob: makeDiskSliceAdapter(Buffer.alloc(1024), 'video/mp4'),
      filename: 'forbidden.mp4',
      accessToken: 'ya29.tok',
      uploadBaseUrl: srv.baseUrl
    }),
    (err) => err.status === 403 && /insufficient permissions/.test(err.message)
  );
  assert.equal(putCalls, 1, '403 must not retry');

  putCalls = 0;
  mode = '401';
  await assert.rejects(
    uploadBlobToGoogleDrive({
      blob: makeDiskSliceAdapter(Buffer.alloc(1024), 'video/mp4'),
      filename: 'refresh-fail.mp4',
      accessToken: 'ya29.tok',
      uploadBaseUrl: srv.baseUrl,
      onTokenExpired: async () => {
        refreshCalls++;
        throw new Error('oauth revoked ya29.secret');
      }
    }),
    (err) => err.message.includes('oauth revoked [REDACTED]') && !err.message.includes('ya29.secret')
  );
  assert.equal(putCalls, 1, 'failed token refresh must not retry chunk PUT');
  assert.equal(refreshCalls, 1, 'failed token refresh must only be called once');
});

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isMainModule,
  findBinary,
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
} from '../companion/ytdlp.mjs';
import {
  MAX_INBOUND_BYTES,
  MAX_OUTBOUND_BYTES,
  encodeNativeMessage,
  createNativeReader,
  createNativeWriter,
  deliverLocalFile,
  startNativeHost
} from '../companion/host.mjs';
import {
  HOST_NAME,
  validateExtensionId,
  getBrowserHostTargets,
  mergeHostManifest,
  renderLauncherContent
} from '../companion/setup.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_MJS_PATH = path.resolve(TEST_DIR, '..', 'companion', 'host.mjs');

function writeNativeFrame(stream, obj) {
  const buf = encodeNativeMessage(obj);
  stream.write(buf);
}

function attachFrameCollector(stream) {
  const messages = [];
  const errors = [];
  const reader = createNativeReader(
    stream,
    (msg) => messages.push(msg),
    (err) => errors.push(err)
  );
  async function waitFor(predicate, timeoutMs = 8000, label = 'frame') {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${label}. Got ${messages.length} messages: ${JSON.stringify(messages.slice(-8))}`);
  }
  return { messages, errors, reader, waitFor };
}

async function createHostHarness(t, { stubCode, downloadsDir, uploadBaseUrl = '', idleTimeoutMs = 30_000, hasFfmpeg = true, oversizedProbe = false, tokenRefreshTimeoutMs = 5000 } = {}) {
  const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'openvdh-test-'));
  const dlDir = downloadsDir || path.join(sandbox, 'Downloads');
  await fsp.mkdir(dlDir, { recursive: true });
  const stubPath = path.join(sandbox, 'ytdlp-stub.mjs');
  const runnerPath = path.join(sandbox, 'host-runner.mjs');

  await fsp.writeFile(stubPath, stubCode, 'utf8');
  await fsp.writeFile(
    runnerPath,
    `
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
const { startNativeHost } = await import(${JSON.stringify(pathToFileURL(HOST_MJS_PATH).href)});
const stubPath = ${JSON.stringify(stubPath)};
const dlDir = ${JSON.stringify(dlDir)};
const uploadBaseUrl = ${JSON.stringify(uploadBaseUrl || undefined)};
const hasFfmpeg = ${JSON.stringify(hasFfmpeg)};
const oversizedProbe = ${JSON.stringify(oversizedProbe)};
startNativeHost({
  stdin: process.stdin,
  stdout: process.stdout,
  downloadsDir: dlDir,
  idleTimeoutMs: ${JSON.stringify(idleTimeoutMs)},
  tokenRefreshTimeoutMs: ${JSON.stringify(tokenRefreshTimeoutMs)},
  ...(uploadBaseUrl ? { uploadBaseUrl } : {}),
  detectBinariesImpl: async () => ({
    platform: process.platform,
    nodePath: process.execPath,
    nodeVersion: process.version,
    downloadsDir: dlDir,
    ytdlp: { installed: true, path: stubPath, version: '2026.01.01', supportsJsRuntimes: true },
    ffmpeg: hasFfmpeg
      ? { installed: true, path: process.execPath, version: '7.1' }
      : { installed: false, path: null, version: '' }
  }),
  spawnImpl: (_cmd, args, opts) => {
    const childArgs = oversizedProbe ? [stubPath, '__OVERSIZED__', ...args] : [stubPath, ...args];
    return spawn(process.execPath, childArgs, { ...opts, shell: false });
  }
});
`,
    'utf8'
  );

  const proc = spawn(process.execPath, [runnerPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const collector = attachFrameCollector(proc.stdout);

  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => { proc.kill('SIGKILL'); resolve(); }, 4000);
        proc.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
    collector.reader.detach();
    await fsp.rm(sandbox, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  });

  return {
    proc,
    dlDir,
    sandbox,
    collector,
    getStderr: () => stderr,
    send: (msg) => writeNativeFrame(proc.stdin, msg),
    waitExit: () => new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve({ code: proc.exitCode, signal: proc.signalCode });
        return;
      }
      proc.once('close', (code, signal) => resolve({ code, signal }));
    })
  };
}

// ---------------------------------------------------------------------------
// ytdlp.mjs tests
// ---------------------------------------------------------------------------

test('ytdlp: isMainModule handles missing argv[1], self, and non-self', () => {
  assert.equal(isMainModule(import.meta.url), process.argv[1]?.endsWith('companion.test.mjs') ?? false);
  assert.equal(isMainModule('file:///nonexistent/other.mjs'), false);
  const saved = process.argv[1];
  try {
    process.argv[1] = '';
    assert.equal(isMainModule(import.meta.url), false);
  } finally {
    process.argv[1] = saved;
  }
});

test('ytdlp: findBinary enforces win32 .exe-only and filtered WinGet depth-3 scan', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'openvdh-bin-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const pathDir = path.join(root, 'pathbin');
  const pkgMatch = path.join(root, 'Microsoft', 'WinGet', 'Packages', 'Gyan.FFmpeg_abc123', 'ffmpeg-9.1-full_build', 'bin');
  const pkgOther = path.join(root, 'Microsoft', 'WinGet', 'Packages', 'Unrelated.Tool_xyz', 'bin');
  const wingetLinks = path.join(root, 'Microsoft', 'WinGet', 'Links');
  await fsp.mkdir(pathDir, { recursive: true });
  await fsp.mkdir(pkgMatch, { recursive: true });
  await fsp.mkdir(pkgOther, { recursive: true });
  await fsp.mkdir(wingetLinks, { recursive: true });

  // Place .cmd decoy in PATH — MUST be ignored on win32
  await fsp.writeFile(path.join(pathDir, 'yt-dlp.cmd'), '@echo off\r\n');
  await fsp.writeFile(path.join(pathDir, 'yt-dlp.bat'), '@echo off\r\n');
  await fsp.writeFile(path.join(wingetLinks, 'yt-dlp.exe'), 'exe');
  await fsp.writeFile(path.join(pkgMatch, 'ffmpeg.exe'), 'exe');
  await fsp.writeFile(path.join(pkgOther, 'ffprobe.exe'), 'exe');

  const envWin = { PATH: pathDir, LOCALAPPDATA: root, USERPROFILE: root };
  assert.equal(findBinary('yt-dlp', { platform: 'win32', env: envWin, homeDir: root }), path.join(wingetLinks, 'yt-dlp.exe'));
  assert.equal(findBinary('ffmpeg', { platform: 'win32', env: envWin, homeDir: root }), path.join(pkgMatch, 'ffmpeg.exe'));
  assert.equal(findBinary('ffprobe', { platform: 'win32', env: envWin, homeDir: root }), null, 'unrelated WinGet package must not be scanned');

  const bins = await detectBinaries({
    refresh: true,
    platform: 'win32',
    env: envWin,
    homeDir: root,
    execRunner: (_bin, args) => {
      if (args[0] === '--version') return '2026.02.10\n';
      if (args[0] === '--help') return '  --js-runtimes RUNTIME  Enable JS runtime\n';
      if (args[0] === '-version') return 'ffmpeg version 9.1-full_build Copyright\n';
      return '';
    }
  });
  assert.equal(bins.ytdlp.installed, true);
  assert.equal(bins.ytdlp.version, '2026.02.10');
  assert.equal(bins.ytdlp.supportsJsRuntimes, true);
  assert.equal(bins.ffmpeg.installed, true);
  assert.equal(bins.ffmpeg.version, '9.1-full_build');

  const childEnv = buildChildEnv(bins, { PATH: '/existing' });
  assert.ok(childEnv.PATH.includes(path.dirname(process.execPath)));
  assert.ok(childEnv.PATH.includes(pkgMatch));
  assert.ok(childEnv.PATH.includes(wingetLinks));
  assert.ok(childEnv.PATH.includes('/existing'));
});

test('ytdlp: security validators reject unsafe URLs, langs, formatIds, folderIds, paths and sanitize names', () => {
  assert.equal(ALLOWED_PRESETS.has('video_1080'), true);
  assert.equal(ALLOWED_PRESETS.has('audio_mp3'), true);
  assert.equal(ALLOWED_PRESETS.has('subtitle'), true);
  assert.equal(ALLOWED_PRESETS.has('exec_shell'), false);

  assert.equal(validateHttpUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.throws(() => validateHttpUrl('file:///etc/passwd'));
  assert.throws(() => validateHttpUrl('javascript:alert(1)'));
  assert.throws(() => validateHttpUrl('https://example.com/a\r\n--exec evil'));
  assert.throws(() => validateHttpUrl('https://example.com/a\0b'));

  assert.equal(validateSubtitleLang('pt-BR'), 'pt-BR');
  assert.equal(validateSubtitleLang('en'), 'en');
  assert.throws(() => validateSubtitleLang('all'));
  assert.throws(() => validateSubtitleLang('en,pt'));
  assert.throws(() => validateSubtitleLang('--exec'));

  assert.throws(() => validateFormatId('137+140'));
  assert.throws(() => validateFormatId('-bad'));
  assert.equal(validateFormatId('137.mp4_hd-1'), '137.mp4_hd-1');

  assert.equal(validateDriveFolderId(''), '');
  assert.equal(validateDriveFolderId('1AbC_dEf-123456'), '1AbC_dEf-123456');
  assert.throws(() => validateDriveFolderId('bad/folder'));

  assert.equal(sanitizeSubfolderName(''), '');
  assert.equal(sanitizeSubfolderName('Cursos/Node 2026'), path.join('Cursos', 'Node 2026'));
  assert.throws(() => sanitizeSubfolderName('../escape'));
  assert.throws(() => sanitizeSubfolderName('foo/../../bar'));
  assert.throws(() => sanitizeSubfolderName('C:\\Windows\\System32'));
  assert.throws(() => sanitizeSubfolderName('/etc'));

  assert.notEqual(sanitizeFilenameLeaf('CON').toUpperCase(), 'CON');
  assert.notEqual(sanitizeFilenameLeaf('NUL').toUpperCase(), 'NUL');
  assert.notEqual(sanitizeFilenameLeaf('COM1.mp4').toUpperCase(), 'COM1.MP4');
  const emojiTitle = '🔥'.repeat(180);
  const cleanEmoji = sanitizeFilenameLeaf(emojiTitle, 100);
  assert.ok(cleanEmoji.length <= 100);
  assert.equal(cleanEmoji.includes('\uFFFD'), false);
  // Ensure no lone UTF-16 surrogates
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cleanEmoji), false);

  const base = path.resolve(os.tmpdir(), 'openvdh-safe-base');
  assert.throws(() => assertSafeDestinationPath(base, path.join(base, '..', 'escape.mp4')));
  assert.equal(assertSafeDestinationPath(base, path.join(base, 'ok.mp4')), path.resolve(base, 'ok.mp4'));
});

test('ytdlp: normalizeProbeJson handles Shorts 1080x1920, ultrawide, live_chat strip, auto cap, isLive, and ffmpeg gating', () => {
  const autoCaps = {};
  for (let i = 0; i < 25; i++) {
    const code = `a${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`;
    autoCaps[code] = [{ ext: 'vtt', name: `Auto ${i}` }];
  }
  autoCaps['pt-BR'] = [{ ext: 'vtt', name: 'Portuguese (Brazil)' }];
  autoCaps.live_chat = [{ ext: 'json', name: 'Live Chat' }];

  const rawShort = {
    title: 'Vertical Short',
    uploader: 'Creator',
    duration: 45,
    thumbnail: 'https://i.ytimg.com/vi/abc/hqdefault.jpg',
    is_live: false,
    live_status: 'not_live',
    webpage_url: 'https://www.youtube.com/shorts/abcDEF12345',
    extractor_key: 'Youtube',
    formats: [
      { format_id: '299', ext: 'mp4', width: 1080, height: 1920, fps: 60, vcodec: 'avc1.64002a', acodec: 'none', filesize: 10_000_000 },
      { format_id: '313', ext: 'webm', width: 2560, height: 1080, fps: 30, vcodec: 'vp9', acodec: 'none', filesize: 20_000_000 },
      { format_id: '22', ext: 'mp4', width: 1280, height: 720, fps: 30, vcodec: 'avc1.64001f', acodec: 'mp4a.40.2', filesize: 5_000_000 },
      { format_id: '140', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 1_000_000 }
    ],
    subtitles: {
      en: [{ ext: 'vtt', name: 'English' }],
      live_chat: [{ ext: 'json', name: 'Live Chat' }]
    },
    automatic_captions: autoCaps
  };

  const withFf = normalizeProbeJson(rawShort, { hasFfmpeg: true });
  assert.equal(withFf.presets.some((p) => p.id === 'video_1080' && p.height === 1080 && p.fps === 60 && p.available === true), true);
  assert.equal(withFf.presets.some((p) => p.id === 'video_1440' && p.height === 1440 && p.requiresFfmpeg === true && p.available === true), true);
  assert.equal(withFf.presets.some((p) => p.id === 'video_720' && p.requiresFfmpeg === false && p.available === true), true);
  assert.equal(withFf.presets.some((p) => p.id === 'audio_m4a' && p.available === true && p.requiresFfmpeg === false), true);
  assert.equal(withFf.presets.some((p) => p.id === 'audio_mp3' && p.available === true && p.requiresFfmpeg === true), true);
  assert.equal(withFf.subtitles.some((s) => s.lang === 'live_chat'), false);
  assert.equal(withFf.subtitles.filter((s) => s.isAuto).length <= 15, true);
  assert.equal(withFf.subtitles.some((s) => s.lang === 'en' && !s.isAuto), true);
  assert.equal(withFf.subtitles.some((s) => s.lang === 'pt-BR' && s.isAuto), true);

  const withoutFf = normalizeProbeJson(rawShort, { hasFfmpeg: false });
  assert.equal(withoutFf.presets.find((p) => p.id === 'video_1080').available, false);
  assert.equal(withoutFf.presets.find((p) => p.id === 'video_720').available, true);
  assert.equal(withoutFf.presets.find((p) => p.id === 'audio_m4a').available, true);
  assert.equal(withoutFf.presets.find((p) => p.id === 'audio_mp3').available, false);

  const live = normalizeProbeJson({ ...rawShort, is_live: true, live_status: 'is_live' }, { hasFfmpeg: true });
  assert.equal(live.isLive, true);
});

test('ytdlp: normalizePlaylistJson filters Private/Deleted, truncates strings, and flags truncated', () => {
  const pl = normalizePlaylistJson({
    title: 'T'.repeat(240),
    uploader: 'U'.repeat(120),
    entries: [
      { id: 'aaaaaaaaaaa', title: 'First Video', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', duration: 60 },
      { id: 'bbbbbbbbbbb', title: '[Private video]', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' },
      { id: 'ccccccccccc', title: '[Deleted video]', url: 'https://www.youtube.com/watch?v=ccccccccccc' },
      { id: 'ddddddddddd', title: 'Second Video', duration: 120 },
      { id: 'eeeeeeeeeee', title: 'Third Video', duration: 180 }
    ]
  }, 2);

  assert.equal(pl.title.length, 180);
  assert.equal(pl.uploader.length, 80);
  assert.equal(pl.truncated, true);
  assert.equal(pl.entries.length, 2);
  assert.equal(pl.entries[0].url, 'https://www.youtube.com/watch?v=aaaaaaaaaaa');
  assert.equal(pl.entries[1].url, 'https://www.youtube.com/watch?v=ddddddddddd');
});

test('ytdlp: arg builders include required safety flags, -S res:H, ffmpeg-location, and js-runtimes', () => {
  const bins = {
    nodePath: process.execPath,
    ytdlp: { installed: true, path: '/bin/yt-dlp', version: '2026', supportsJsRuntimes: true },
    ffmpeg: { installed: true, path: '/opt/ffmpeg/ffmpeg', version: '7.1' }
  };
  const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

  const probeArgs = buildProbeArgs(url, bins);
  assert.ok(probeArgs.includes('--ignore-config'));
  assert.ok(probeArgs.includes('--no-playlist'));
  assert.ok(probeArgs.includes('--js-runtimes'));
  assert.equal(probeArgs[probeArgs.indexOf('--') + 1], url);

  const plArgs = buildPlaylistProbeArgs('https://www.youtube.com/playlist?list=PL123456', 250, bins);
  assert.ok(plArgs.includes('--yes-playlist'));
  assert.equal(plArgs[plArgs.indexOf('--playlist-end') + 1], '251');

  const dlArgs = buildDownloadArgs({ url, preset: 'video_1080', outDir: '/tmp/job', binaries: bins });
  for (const flag of ['--no-simulate', '--progress', '--no-colors', '--ignore-config', '--no-playlist', '--ffmpeg-location', '--js-runtimes']) {
    assert.ok(dlArgs.includes(flag), `missing ${flag}`);
  }
  assert.equal(dlArgs[dlArgs.indexOf('--match-filter') + 1], '!is_live & live_status!=?is_upcoming');
  assert.ok(dlArgs[dlArgs.indexOf('-S') + 1].includes('res:1080'));
  assert.equal(dlArgs[dlArgs.indexOf('--') + 1], url);

  // Fallback 'best' preset when non-YouTube extractor omits vcodec or is < 320p
  const unknownCodecNorm = normalizeProbeJson({
    title: 'Clip X',
    formats: [{ format_id: 'hls-0', ext: 'mp4', width: 240, height: 180 }]
  }, { hasFfmpeg: false });
  assert.equal(unknownCodecNorm.presets.length, 1);
  assert.equal(unknownCodecNorm.presets[0].id, 'best');
  assert.equal(unknownCodecNorm.presets[0].available, true);

  assert.throws(() => buildDownloadArgs({
    url,
    preset: 'audio_mp3',
    outDir: '/tmp/job',
    binaries: { ...bins, ffmpeg: { installed: false, path: null, version: '' } }
  }));

  const subArgs = buildSubtitleArgs({ url, subtitleLang: 'pt-BR', subtitleAuto: true, outDir: '/tmp/job', binaries: bins });
  assert.ok(subArgs.includes('--skip-download'));
  assert.ok(subArgs.includes('--write-auto-subs'));
  assert.ok(subArgs.includes('--sub-langs=pt-BR'));
});

test('ytdlp: parseProgressLine handles dual-stream monotonic, audio-only 0-95%, NA without NaN, PP and FILE', () => {
  const dual = createProgressTracker();
  const p1 = parseProgressLine('OVDH_PROG|avc1.640028|none|500|1000|200|2.5|downloading', dual);
  assert.equal(p1.type, 'progress');
  assert.equal(p1.patch.percent, 43);
  assert.equal(p1.patch.phase, 'video');

  const p2 = parseProgressLine('OVDH_PROG|avc1.640028|none|1000|1000|NA|NA|finished', dual);
  assert.equal(p2.patch.percent, 85);
  assert.equal(p2.patch.speedBps, null);
  assert.equal(p2.patch.etaSeconds, null);

  const p3 = parseProgressLine('OVDH_PROG|none|mp4a.40.2|50|100|100|0.5|downloading', dual);
  assert.equal(p3.patch.phase, 'audio');
  assert.equal(p3.patch.percent, 90);

  const pp = parseProgressLine('OVDH_PP|Merger|started', dual);
  assert.equal(pp.type, 'postprocess');
  assert.equal(pp.patch.status, 'muxing');
  assert.ok(pp.patch.percent >= 96 && pp.patch.percent <= 99);

  const file = parseProgressLine('OVDH_FILE|/tmp/openvdh-123/media.mp4', dual);
  assert.deepEqual(file, { type: 'filepath', filepath: '/tmp/openvdh-123/media.mp4' });

  const audioOnly = createProgressTracker();
  const a1 = parseProgressLine('OVDH_PROG|none|mp4a.40.2|500|1000|100|5|downloading', audioOnly);
  assert.equal(a1.patch.phase, 'audio');
  assert.equal(a1.patch.percent, 48);

  assert.equal(mapYtdlpError('ERROR: DRM ya29.secret_tok').includes('ya29.'), false);
  assert.match(mapYtdlpError('ERROR: This video is DRM protected'), /DRM/i);
  assert.match(mapYtdlpError('does not pass filter'), /ao vivo/i);
});

// ---------------------------------------------------------------------------
// host.mjs unit tests
// ---------------------------------------------------------------------------

test('host: native framing handles fragmentation, UTF-8 accents, multi-frame chunks, invalid lengths and 950 KiB cap', async () => {
  const accented = { type: 'response', reqId: 'r1', title: 'Vídeo em Português — ação!' };
  const frame1 = encodeNativeMessage(accented);
  const frame2 = encodeNativeMessage({ type: 'keepalive' });
  const combined = Buffer.concat([frame1, frame2]);

  const input = new PassThrough();
  const got = [];
  const errs = [];
  const reader = createNativeReader(input, (m) => got.push(m), (e) => errs.push(e));
  input.write(combined.subarray(0, 2));
  input.write(combined.subarray(2, 11));
  input.write(combined.subarray(11));
  reader.detach();
  assert.deepEqual(got, [accented, { type: 'keepalive' }]);
  assert.equal(errs.length, 0);

  // Oversized outbound message
  assert.throws(
    () => encodeNativeMessage({ data: 'x'.repeat(MAX_OUTBOUND_BYTES + 10) }),
    (err) => err.code === 'ERR_NATIVE_MSG_TOO_LARGE'
  );

  // Invalid inbound header (> 1 MiB)
  const badInput = new PassThrough();
  const badErrs = [];
  const badReader = createNativeReader(badInput, () => {}, (e) => badErrs.push(e));
  const badHdr = Buffer.alloc(4);
  badHdr.writeUInt32LE(MAX_INBOUND_BYTES + 1, 0);
  badInput.write(badHdr);
  badReader.detach();
  assert.equal(badErrs.length, 1);

  // Serialized writer
  const out = new PassThrough();
  const outCollector = attachFrameCollector(out);
  const writer = createNativeWriter(out);
  await Promise.all([writer.write({ n: 1 }), writer.write({ n: 2 })]);
  await writer.flush();
  outCollector.reader.detach();
  assert.deepEqual(outCollector.messages, [{ n: 1 }, { n: 2 }]);
});

test('host: deliverLocalFile handles (2) collisions and EXDEV copyFile+unlink fallback', async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'openvdh-dlv-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const src1 = path.join(root, 'src1.mp4');
  const src2 = path.join(root, 'src2.mp4');
  const dlDir = path.join(root, 'Downloads');
  await fsp.writeFile(src1, 'first');
  await fsp.writeFile(src2, 'second');

  const p1 = await deliverLocalFile({ srcPath: src1, downloadsDir: dlDir, subfolder: 'Sub', filenameLeaf: 'Video', ext: '.mp4' });
  assert.equal(path.basename(p1), 'Video.mp4');

  const p2 = await deliverLocalFile({
    srcPath: src2,
    downloadsDir: dlDir,
    subfolder: 'Sub',
    filenameLeaf: 'Video',
    ext: '.mp4',
    renameFn: async () => {
      const err = new Error('cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    }
  });
  assert.equal(path.basename(p2), 'Video (2).mp4');
  assert.equal(await fsp.readFile(p2, 'utf8'), 'second');
  await assert.rejects(fsp.access(src2), 'source must be unlinked after EXDEV copy');

  // Concurrent same-title deliveries never overwrite each other (atomic link + unlink)
  const srcA = path.join(root, 'srcA.mp4');
  const srcB = path.join(root, 'srcB.mp4');
  await fsp.writeFile(srcA, 'payloadA');
  await fsp.writeFile(srcB, 'payloadB');
  const [pA, pB] = await Promise.all([
    deliverLocalFile({ srcPath: srcA, downloadsDir: dlDir, subfolder: 'Race', filenameLeaf: 'Same', ext: '.mp4' }),
    deliverLocalFile({ srcPath: srcB, downloadsDir: dlDir, subfolder: 'Race', filenameLeaf: 'Same', ext: '.mp4' })
  ]);
  assert.notEqual(pA, pB);
  const contents = [await fsp.readFile(pA, 'utf8'), await fsp.readFile(pB, 'utf8')].sort();
  assert.deepEqual(contents, ['payloadA', 'payloadB']);
});

// ---------------------------------------------------------------------------
// host.mjs real stdio subprocess integration tests
// ---------------------------------------------------------------------------

const STUB_YTDLP_CODE = `
import fs from 'node:fs';
import path from 'node:path';

const rawArgs = process.argv.slice(2);
const oversized = rawArgs[0] === '__OVERSIZED__';
const args = oversized ? rawArgs.slice(1) : rawArgs;
const url = args[args.length - 1] || '';

function argVal(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : '';
}

if (args.includes('--dump-single-json')) {
  const subtitles = oversized
    ? Object.fromEntries(
        Array.from({ length: 6000 }, (_, i) => [
          'en-' + i.toString(36).padStart(4, '0'),
          [{ ext: 'vtt', name: 'N'.repeat(200) }]
        ])
      )
    : { en: [{ ext: 'vtt', name: 'English' }] };
  const payload = {
    title: 'Stub Video',
    uploader: 'Stub Channel',
    duration: 90,
    is_live: false,
    live_status: 'not_live',
    webpage_url: url,
    extractor_key: 'Youtube',
    formats: [
      { format_id: '22', ext: 'mp4', width: 1280, height: 720, fps: 30, vcodec: 'avc1.64001f', acodec: 'mp4a.40.2', filesize: 1024 }
    ],
    subtitles,
    automatic_captions: {}
  };
  process.stdout.write(JSON.stringify(payload), () => process.exit(0));
} else {

const outTemplate = argVal('-o');
const outDir = path.dirname(outTemplate);

if (url.includes('sleep-forever')) {
  process.stderr.write('OVDH_PROG|avc1|none|10|100|10|9|downloading\\n');
  setInterval(() => {}, 1000);
} else if (url.includes('missing-sub')) {
  process.exit(0);
} else if (url.includes('sub-ok')) {
  const p = path.join(outDir, 'sub.pt-BR.vtt');
  fs.writeFileSync(p, 'WEBVTT\\n\\n00:00:01.000 --> 00:00:03.000\\nOlá <c>mundo</c>\\n', 'utf8');
  process.exit(0);
} else if (url.includes('live-skip')) {
  process.stdout.write('[download] Video does not pass filter (!is_live & live_status!=is_upcoming), skipping ..\\n');
  process.exit(0);
} else if (url.includes('fail-err')) {
  process.stderr.write('ERROR: Video unavailable\\n');
  process.exit(1);
} else if (url.includes('ext-mp4')) {
  const mediaPath = path.join(outDir, 'media.mp4');
  fs.writeFileSync(mediaPath, Buffer.alloc(1024, 0x44));
  process.stdout.write('OVDH_FILE|' + mediaPath + '\\n');
  setTimeout(() => process.exit(0), 20);
} else {
  const mediaPath = path.join(outDir, 'media.mkv');
  fs.writeFileSync(mediaPath, Buffer.alloc(4096, 0x33));
  process.stderr.write('OVDH_PROG|avc1|none|500|1000|1000|1|downloading\\n');
  process.stderr.write('OVDH_PROG|avc1|none|1000|1000|1000|0|finished\\n');
  process.stderr.write('OVDH_PROG|none|mp4a|100|100|500|0|finished\\n');
  process.stderr.write('OVDH_PP|Merger|started\\n');
  process.stdout.write('OVDH_FILE|' + mediaPath + '\\n');
  setTimeout(() => process.exit(0), url.includes('slow-dl') ? 250 : 20);
}
}
`;

test('host subprocess: ping, probe, oversized response cap, video/subtitle/missing-sub downloads', async (t) => {
  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE });

  h.send({ action: 'ping', reqId: 'ping1' });
  const ping = await h.collector.waitFor((m) => m.reqId === 'ping1', 5000, 'ping1');
  assert.equal(ping.ok, true);
  assert.equal(ping.version, '3.1.1');
  assert.equal(ping.ytdlp.installed, true);
  assert.equal(ping.ffmpeg.installed, true);

  h.send({ action: 'probe', reqId: 'probe1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  const probe = await h.collector.waitFor((m) => m.reqId === 'probe1', 5000, 'probe1');
  assert.equal(probe.ok, true);
  assert.equal(probe.data.title, 'Stub Video');

  // Video download (OVDH_PROG from stderr, OVDH_FILE from stdout, real .mkv ext)
  h.send({
    action: 'download',
    reqId: 'dl1',
    jobId: 'job-mkv',
    url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    preset: 'video_720',
    filename: 'My Video',
    subfolder: '',
    destination: 'local'
  });
  const ack1 = await h.collector.waitFor((m) => m.reqId === 'dl1');
  assert.equal(ack1.ok, true);
  const done1 = await h.collector.waitFor((m) => m.jobId === 'job-mkv' && m.patch?.status === 'completed');
  assert.ok(done1.patch.localPath.endsWith('.mkv'), `expected .mkv extension, got ${done1.patch.localPath}`);
  assert.equal(fs.existsSync(done1.patch.localPath), true);

  // Preserve dots inside titles (do not strip after first/last non-media dot)
  h.send({
    action: 'download',
    reqId: 'dl-dots',
    jobId: 'job-dots',
    url: 'https://www.youtube.com/watch?v=ext-mp4-dots',
    preset: 'video_720',
    filename: 'Mr. Beast — Node.js v3.1 Tutorial',
    subfolder: '',
    destination: 'local'
  });
  const ackDots = await h.collector.waitFor((m) => m.reqId === 'dl-dots');
  assert.equal(ackDots.ok, true);
  const doneDots = await h.collector.waitFor((m) => m.jobId === 'job-dots' && m.patch?.status === 'completed');
  assert.equal(path.basename(doneDots.patch.localPath), 'Mr. Beast — Node.js v3.1 Tutorial.mp4');
  assert.equal(fs.existsSync(doneDots.patch.localPath), true);

  // Subtitle .vtt -> .srt
  h.send({
    action: 'download',
    reqId: 'dl-sub',
    jobId: 'job-sub',
    url: 'https://www.youtube.com/watch?v=sub-ok-1234',
    preset: 'subtitle',
    subtitleLang: 'pt-BR',
    subtitleAuto: false,
    filename: 'Legenda',
    subfolder: '',
    destination: 'local'
  });
  const subDone = await h.collector.waitFor((m) => m.jobId === 'job-sub' && m.patch?.status === 'completed');
  assert.ok(subDone.patch.localPath.endsWith('.srt'));
  const srtText = await fsp.readFile(subDone.patch.localPath, 'utf8');
  assert.match(srtText, /00:00:01,000 --> 00:00:03,000/);
  assert.match(srtText, /Olá mundo/);
  assert.equal(srtText.includes('<c>'), false);

  // Missing subtitle exit 0 -> error
  h.send({
    action: 'download',
    reqId: 'dl-msub',
    jobId: 'job-msub',
    url: 'https://www.youtube.com/watch?v=missing-sub',
    preset: 'subtitle',
    subtitleLang: 'en',
    subtitleAuto: false,
    filename: 'Missing',
    subfolder: '',
    destination: 'local'
  });
  const msubErr = await h.collector.waitFor((m) => m.jobId === 'job-msub' && m.patch?.status === 'error');
  assert.match(msubErr.patch.error, /legenda/i);

  // Oversized response test
  const hBig = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE, oversizedProbe: true });
  hBig.send({ action: 'probe', reqId: 'big1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  const bigRes = await hBig.collector.waitFor((m) => m.reqId === 'big1', 5000, 'big1');
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /limite|950/i);
});

test('host subprocess: destination=both preserves local file when Drive fails', async (t) => {
  const srv = await startMockServer(async (_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'drive down ya29.secret_x' } }));
  });
  t.after(() => srv.close());

  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE, uploadBaseUrl: srv.baseUrl });
  h.send({
    action: 'download',
    reqId: 'both1',
    jobId: 'job-both',
    url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    preset: 'video_720',
    filename: 'KeepLocal',
    subfolder: '',
    destination: 'both',
    drive: { accessToken: 'ya29.secret_x', folderId: 'folder123' }
  });
  const errEvt = await h.collector.waitFor((m) => m.jobId === 'job-both' && m.patch?.status === 'error');
  assert.ok(errEvt.patch.localPath && fs.existsSync(errEvt.patch.localPath), 'local file MUST be preserved when Drive upload fails');
  assert.equal(errEvt.patch.error.includes('ya29.secret_x'), false);
});

test('host subprocess: batch_download runs sequentially, skips live, updates shared token, and fails on 0 ok', async (t) => {
  let sessionCount = 0;
  const authSeen = [];
  const srv = await startMockServer(async (req, res) => {
    authSeen.push(req.headers.authorization || '');
    if (req.method === 'POST') {
      sessionCount++;
      await readBody(req);
      if (sessionCount === 1 && req.headers.authorization === 'Bearer ya29.old') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'expired' } }));
        return;
      }
      res.writeHead(200, { Location: `${srv.baseUrl}/up/${sessionCount}` });
      res.end();
      return;
    }
    await readBody(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: `drv_${sessionCount}`, name: 'file.mkv', size: '4096' }));
  });
  t.after(() => srv.close());

  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE, uploadBaseUrl: srv.baseUrl });
  h.send({
    action: 'batch_download',
    reqId: 'batch1',
    jobId: 'job-batch1',
    preset: 'video_720',
    subfolder: 'My Playlist',
    destination: 'both',
    drive: { accessToken: 'ya29.old', folderId: 'pl_folder' },
    items: [
      { id: 'i1', url: 'https://www.youtube.com/watch?v=live-skip-1', title: 'Live Item' },
      { id: 'i2', url: 'https://www.youtube.com/watch?v=item-two-22', title: 'Video Two' },
      { id: 'i3', url: 'https://www.youtube.com/watch?v=item-three3', title: 'Video Three' }
    ]
  });

  const refreshReq = await h.collector.waitFor((m) => m.type === 'drive_refresh_token' && m.jobId === 'job-batch1');
  assert.equal(refreshReq.type, 'drive_refresh_token');
  h.send({ action: 'drive_token_reply', jobId: 'job-batch1', ok: true, accessToken: 'ya29.new', folderId: 'pl_folder' });

  const done = await h.collector.waitFor((m) => m.jobId === 'job-batch1' && m.patch?.status === 'completed');
  assert.equal(done.patch.okCount, 2);
  assert.equal(done.patch.failed, 1);

  const liveSkipPatch = h.collector.messages.find((m) => m.jobId === 'job-batch1' && m.patch?.itemStatePatch?.i1?.label === 'Ao vivo (pulado)');
  assert.ok(liveSkipPatch, 'live item must emit Ao vivo (pulado) delta patch');

  const plFiles = await fsp.readdir(path.join(h.dlDir, 'My Playlist'));
  assert.deepEqual(plFiles.sort(), ['02 - Video Two.mkv', '03 - Video Three.mkv']);

  // Verify item 3 reused refreshed token (only 1 refresh requested!)
  const refreshCount = h.collector.messages.filter((m) => m.type === 'drive_refresh_token').length;
  assert.equal(refreshCount, 1);
  assert.equal(authSeen.filter((a) => a === 'Bearer ya29.new').length >= 3, true);

  // Batch with 0 ok fails cleanly
  h.send({
    action: 'batch_download',
    reqId: 'batch0',
    jobId: 'job-batch0',
    preset: 'video_720',
    subfolder: 'Empty',
    destination: 'local',
    items: [
      { id: 'x1', url: 'https://www.youtube.com/watch?v=fail-err-11', title: 'Bad 1' },
      { id: 'x2', url: 'https://www.youtube.com/watch?v=live-skip-2', title: 'Live 2' }
    ]
  });
  const zeroErr = await h.collector.waitFor((m) => m.jobId === 'job-batch0' && m.patch?.status === 'error');
  assert.equal(zeroErr.patch.okCount, 0);
});

test('host subprocess: 4th concurrent download rejected without leaking activeJobs', async (t) => {
  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE });
  for (let i = 1; i <= 3; i++) {
    h.send({
      action: 'download',
      reqId: `c${i}`,
      jobId: `jc${i}`,
      url: `https://www.youtube.com/watch?v=sleep-forever-${i}`,
      preset: 'video_720',
      filename: `S${i}`,
      subfolder: '',
      destination: 'local'
    });
    const ack = await h.collector.waitFor((m) => m.reqId === `c${i}`);
    assert.equal(ack.ok, true);
  }

  h.send({
    action: 'download',
    reqId: 'c4',
    jobId: 'jc4',
    url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    preset: 'video_720',
    filename: 'S4',
    subfolder: '',
    destination: 'local'
  });
  const ack4 = await h.collector.waitFor((m) => m.reqId === 'c4');
  assert.equal(ack4.ok, false);

  for (let i = 1; i <= 3; i++) h.send({ action: 'cancel', jobId: `jc${i}` });
  for (let i = 1; i <= 3; i++) {
    await h.collector.waitFor((m) => m.jobId === `jc${i}` && m.patch?.status === 'cancelled');
  }

  // Slot is freed and jc4 did NOT leak activeJobs
  h.send({
    action: 'download',
    reqId: 'c5',
    jobId: 'jc5',
    url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    preset: 'video_720',
    filename: 'S5',
    subfolder: '',
    destination: 'local'
  });
  const ack5 = await h.collector.waitFor((m) => m.reqId === 'c5');
  assert.equal(ack5.ok, true);
  await h.collector.waitFor((m) => m.jobId === 'jc5' && m.patch?.status === 'completed');
});

test('host subprocess: burst frames prevent TOCTOU >3 cap bypass and duplicate jobId overwrite', async (t) => {
  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE });
  const burstFrames = [
    { action: 'download', reqId: 'b1', jobId: 'jb1', url: 'https://www.youtube.com/watch?v=sleep-forever-b1', preset: 'video_720', filename: 'B1', subfolder: '', destination: 'local' },
    { action: 'download', reqId: 'b1-dup', jobId: 'jb1', url: 'https://www.youtube.com/watch?v=sleep-forever-b1d', preset: 'video_720', filename: 'B1D', subfolder: '', destination: 'local' },
    { action: 'download', reqId: 'b2', jobId: 'jb2', url: 'https://www.youtube.com/watch?v=sleep-forever-b2', preset: 'video_720', filename: 'B2', subfolder: '', destination: 'local' },
    { action: 'batch_download', reqId: 'b3', jobId: 'jb3', preset: 'video_720', subfolder: 'Burst', destination: 'local', items: [{ id: 'bi1', url: 'https://www.youtube.com/watch?v=sleep-forever-b3', title: 'B3' }] },
    { action: 'download', reqId: 'b4', jobId: 'jb4', url: 'https://www.youtube.com/watch?v=sleep-forever-b4', preset: 'video_720', filename: 'B4', subfolder: '', destination: 'local' },
    { action: 'batch_download', reqId: 'b4-dup', jobId: 'jb3', preset: 'video_720', subfolder: 'Burst', destination: 'local', items: [{ id: 'bi2', url: 'https://www.youtube.com/watch?v=sleep-forever-b4d', title: 'B4D' }] }
  ];
  h.proc.stdin.write(Buffer.concat(burstFrames.map((m) => encodeNativeMessage(m))));

  const acks = {};
  for (const frame of burstFrames) {
    acks[frame.reqId] = await h.collector.waitFor((m) => m.reqId === frame.reqId);
  }

  assert.equal(acks.b1.ok, true);
  assert.equal(acks['b1-dup'].ok, false, 'duplicate download jobId in same burst must be rejected');
  assert.match(acks['b1-dup'].error, /execu[çc][aã]o/i);
  assert.equal(acks.b2.ok, true);
  assert.equal(acks.b3.ok, true);
  assert.equal(acks.b4.ok, false, '4th concurrent job in same burst must be rejected');
  assert.match(acks.b4.error, /limite/i);
  assert.equal(acks['b4-dup'].ok, false, 'duplicate batch jobId in same burst must be rejected');

  for (const id of ['jb1', 'jb2', 'jb3']) h.send({ action: 'cancel', jobId: id });
  for (const id of ['jb1', 'jb2', 'jb3']) {
    await h.collector.waitFor((m) => m.jobId === id && m.patch?.status === 'cancelled');
  }

  // Verify no leaked slots after burst cancellation
  h.send({ action: 'download', reqId: 'b-after', jobId: 'jb-after', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', preset: 'video_720', filename: 'BAfter', subfolder: '', destination: 'local' });
  const ackAfter = await h.collector.waitFor((m) => m.reqId === 'b-after');
  assert.equal(ackAfter.ok, true);
  await h.collector.waitFor((m) => m.jobId === 'jb-after' && m.patch?.status === 'completed');
});

test('host subprocess: cancel kills child and cleans temp dir; abrupt stdin.end() tears down and exits 0', async (t) => {
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('openvdh-')));
  const h = await createHostHarness(t, { stubCode: STUB_YTDLP_CODE });

  h.send({
    action: 'download',
    reqId: 'k1',
    jobId: 'jk1',
    url: 'https://www.youtube.com/watch?v=sleep-forever-k1',
    preset: 'video_720',
    filename: 'CancelMe',
    subfolder: '',
    destination: 'local'
  });
  await h.collector.waitFor((m) => m.jobId === 'jk1' && m.patch?.status === 'downloading');
  h.send({ action: 'cancel', jobId: 'jk1' });
  await h.collector.waitFor((m) => m.jobId === 'jk1' && m.patch?.status === 'cancelled');

  // Start another sleeping job then abruptly close stdin
  h.send({
    action: 'download',
    reqId: 'e1',
    jobId: 'je1',
    url: 'https://www.youtube.com/watch?v=sleep-forever-e1',
    preset: 'video_720',
    filename: 'EofMe',
    subfolder: '',
    destination: 'local'
  });
  await h.collector.waitFor((m) => m.jobId === 'je1' && m.patch?.status === 'downloading');
  h.proc.stdin.end();
  const exit = await h.waitExit();
  assert.equal(exit.code, 0);

  // Allow tiny OS settle then verify zero leaked openvdh-* temp dirs (excluding test harness dir itself)
  const afterTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('openvdh-') && !n.startsWith('openvdh-test-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], `leaked temp dirs: ${afterTmp.join(', ')}`);
});

// ---------------------------------------------------------------------------
// setup.mjs tests
// ---------------------------------------------------------------------------

test('setup: validateExtensionId, OS targets, manifest merge, and launcher escaping', () => {
  assert.equal(HOST_NAME, 'com.openvdh.companion');
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  assert.equal(validateExtensionId(idA), idA);
  assert.throws(() => validateExtensionId('INVALID'));
  assert.throws(() => validateExtensionId('z'.repeat(32)));

  const winTargets = getBrowserHostTargets('win32', 'C:\\Users\\Alice');
  assert.equal(winTargets.length, 4);
  assert.equal(winTargets.every((t) => t.key.startsWith('HKCU\\')), true);

  const macTargets = getBrowserHostTargets('darwin', '/Users/alice');
  assert.equal(macTargets.length, 4);
  assert.equal(macTargets.some((t) => t.path.includes('Microsoft Edge')), true);

  const linTargets = getBrowserHostTargets('linux', '/home/alice', {});
  assert.equal(linTargets.length, 4);
  assert.equal(linTargets.every((t) => t.path.startsWith('/home/alice/.config/')), true);
  const linXdgTargets = getBrowserHostTargets('linux', '/home/alice', { XDG_CONFIG_HOME: '/custom/cfg' });
  assert.equal(linXdgTargets.every((t) => t.path.startsWith('/custom/cfg/')), true);

  const m1 = mergeHostManifest(null, idA, '/path/companion-host.sh');
  assert.deepEqual(m1.allowed_origins, [`chrome-extension://${idA}/`]);
  const m2 = mergeHostManifest(m1, idB, '/path/companion-host.sh');
  assert.deepEqual(m2.allowed_origins, [`chrome-extension://${idA}/`, `chrome-extension://${idB}/`]);
  const m3 = mergeHostManifest(m2, idB, '/path/companion-host.sh');
  assert.equal(m3.allowed_origins.length, 2, 'allowed_origins must be deduplicated');
  const m4 = mergeHostManifest(m2, idB, '/path/companion-host.sh', { replace: true });
  assert.deepEqual(m4.allowed_origins, [`chrome-extension://${idB}/`]);

  const winCmd = renderLauncherContent('win32', 'C:\\100% Node\\node.exe', 'C:\\repo\\host.mjs');
  assert.equal(winCmd.filename, 'companion-host.cmd');
  assert.equal(winCmd.content.startsWith('\uFEFF'), false, '.cmd must NOT have UTF-8 BOM');
  assert.match(winCmd.content, /setlocal DisableDelayedExpansion/);
  assert.match(winCmd.content, /chcp 65001 >nul 2>&1/);
  assert.ok(winCmd.content.includes('C:\\100%% Node\\node.exe'));

  const posixSh = renderLauncherContent('linux', "/opt/it's $HOME/node", "/opt/repo's dir/host.mjs");
  assert.equal(posixSh.filename, 'companion-host.sh');
  assert.equal(posixSh.mode, 0o755);
  assert.equal(posixSh.content.includes('\r'), false, '.sh must use LF only');
  assert.ok(posixSh.content.includes("'/opt/it'\\''s $HOME/node'"));
  assert.ok(posixSh.content.includes("'/opt/repo'\\''s dir/host.mjs'"));
});

// ---------------------------------------------------------------------------
// companion-bridge.js tests
// ---------------------------------------------------------------------------

import {
  COMPANION_HOST_NAME,
  buildProbeCacheKey,
  mergeCompanionJobPatch,
  createCompanionClient
} from '../shared/companion-bridge.js';

function createMockNativePort(onPost) {
  const msgListeners = new Set();
  const discListeners = new Set();
  const posted = [];
  let disconnected = false;
  const port = {
    posted,
    get disconnected() { return disconnected; },
    onMessage: {
      addListener(fn) { msgListeners.add(fn); },
      removeListener(fn) { msgListeners.delete(fn); }
    },
    onDisconnect: {
      addListener(fn) { discListeners.add(fn); },
      removeListener(fn) { discListeners.delete(fn); }
    },
    postMessage(msg) {
      if (disconnected) throw new Error('Attempting to use a disconnected port object');
      posted.push(msg);
      if (onPost) onPost(msg, port);
    },
    disconnect() {
      disconnected = true;
    },
    emitMessage(msg) {
      for (const fn of msgListeners) fn(msg);
    },
    emitDisconnect(reason) {
      disconnected = true;
      for (const fn of discListeners) fn(reason);
    }
  };
  return port;
}

test('companion-bridge: buildProbeCacheKey separates probe vs playlist and mergeCompanionJobPatch deep-merges', () => {
  assert.equal(COMPANION_HOST_NAME, 'com.openvdh.companion');
  const url = 'https://www.youtube.com/watch?v=abcDEF12345&list=PL1234567890abcdef&index=2';
  const probeKey = buildProbeCacheKey('probe', url);
  const playlistKey = buildProbeCacheKey('playlist', url, 250);
  assert.equal(probeKey, 'probe:https://www.youtube.com/watch?v=abcDEF12345');
  assert.equal(playlistKey, 'playlist:https://www.youtube.com/playlist?list=PL1234567890abcdef:250');
  assert.notEqual(probeKey, playlistKey);

  const prev = {
    jobId: 'cmpb_1',
    itemStates: {
      a: { state: 'done', label: 'Concluído' },
      b: { state: 'active', label: 'Baixando...' }
    }
  };
  const merged = mergeCompanionJobPatch(prev, {
    percent: 66,
    itemStatePatch: {
      b: { label: 'Enviando ao Drive...' },
      c: { state: 'err', label: 'Erro' }
    }
  });
  assert.equal('itemStatePatch' in merged, false, 'itemStatePatch must be stripped');
  assert.equal(merged.percent, 66);
  assert.deepEqual(merged.itemStates, {
    a: { state: 'done', label: 'Concluído' },
    b: { state: 'active', label: 'Enviando ao Drive...' },
    c: { state: 'err', label: 'Erro' }
  });
  assert.equal(prev.itemStates.b.label, 'Baixando...', 'must not mutate prevJob');
});

test('companion-bridge: ping, keepalive ignored, concurrent RPC multiplexing, and failed ack does not leak activeJobIds', async () => {
  let connectCount = 0;
  let activePort = null;
  const progressEvents = [];
  const client = createCompanionClient({
    idleTimeoutMs: 40,
    onJobProgress: (jobId, patch) => progressEvents.push({ jobId, patch }),
    connectNative: () => {
      connectCount++;
      activePort = createMockNativePort();
      return activePort;
    }
  });

  // Start ping, probe, and startDownload concurrently; respond out of order with keepalive interleaved
  const pPing = client.ping();
  const pProbe = client.probe('https://www.youtube.com/watch?v=aaaaaaaaaaa');
  const pDlFail = client.startDownload({ jobId: 'jf', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', preset: 'best', filename: 'F' });

  assert.equal(connectCount, 1);
  assert.equal(activePort.posted.length, 3);
  const [mPing, mProbe, mDlFail] = activePort.posted;

  activePort.emitMessage({ type: 'keepalive' });
  activePort.emitMessage({ type: 'response', reqId: mDlFail.reqId, ok: false, error: 'limite atingido' });
  activePort.emitMessage({ type: 'response', reqId: mProbe.reqId, ok: true, data: { title: 'Video A' } });
  activePort.emitMessage({ type: 'keepalive' });
  activePort.emitMessage({ type: 'response', reqId: mPing.reqId, ok: true, version: '3.1.0' });

  const [rPing, rProbe, rDlFail] = await Promise.all([pPing, pProbe, pDlFail]);
  assert.equal(rPing.ok, true);
  assert.equal(rPing.installed, true);
  assert.equal(rPing.version, '3.1.0');
  assert.equal(rProbe.ok, true);
  assert.deepEqual(rProbe.data, { title: 'Video A' });
  assert.equal(rDlFail.ok, false);
  assert.match(rDlFail.error, /limite/);
  assert.equal(client.hasActiveActivity(), false, 'failed startDownload ack must not leave jobId active');

  // Auto-disconnect after idleTimeoutMs: 40
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(activePort.disconnected, true, 'port must auto-disconnect after idle timeout');

  // Reconnect cleanly on next call and verify active job prevents idle disconnect until terminal status
  const pDlOk = client.startDownload({ jobId: 'j1', url: 'https://www.youtube.com/watch?v=ccccccccccc', preset: 'best', filename: 'OK' });
  assert.equal(connectCount, 2, 'must reconnect transparently');
  const mDlOk = activePort.posted[0];
  activePort.emitMessage({ type: 'response', reqId: mDlOk.reqId, ok: true });
  const rDlOk = await pDlOk;
  assert.equal(rDlOk.ok, true);
  assert.equal(client.hasActiveActivity(), true);

  await new Promise((r) => setTimeout(r, 70));
  assert.equal(activePort.disconnected, false, 'active job must block idle disconnect');

  activePort.emitMessage({ type: 'job_progress', jobId: 'j1', patch: { status: 'completed', percent: 100 } });
  assert.equal(progressEvents.length, 1);
  assert.equal(client.hasActiveActivity(), false);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(activePort.disconnected, true, 'port must disconnect once job completes and idles');
});

test('companion-bridge: abrupt onDisconnect resolves pending RPCs, clears activeJobIds, and notifies callback', async () => {
  const ports = [];
  const disconnects = [];
  const refreshCalls = [];
  const client = createCompanionClient({
    idleTimeoutMs: 5000,
    onDriveRefreshToken: (jobId, subfolder) => refreshCalls.push({ jobId, subfolder }),
    onDisconnect: (reason) => disconnects.push(reason),
    connectNative: () => {
      const p = createMockNativePort();
      ports.push(p);
      return p;
    }
  });

  const pDl = client.startDownload({ jobId: 'ja', url: 'https://www.youtube.com/watch?v=ddddddddddd', preset: 'best', filename: 'A' });
  ports[0].emitMessage({ type: 'response', reqId: ports[0].posted[0].reqId, ok: true });
  assert.equal((await pDl).ok, true);
  assert.equal(client.hasActiveActivity(), true);

  ports[0].emitMessage({ type: 'drive_refresh_token', jobId: 'ja', subfolder: 'Curso' });
  assert.deepEqual(refreshCalls, [{ jobId: 'ja', subfolder: 'Curso' }]);
  assert.equal(client.sendDriveTokenReply({ jobId: 'ja', ok: true, accessToken: 'tok', folderId: 'fld' }), true);
  assert.deepEqual(ports[0].posted[1], { action: 'drive_token_reply', jobId: 'ja', ok: true, accessToken: 'tok', folderId: 'fld' });

  const pPending = client.probe('https://www.youtube.com/watch?v=eeeeeeeeeee');
  ports[0].emitDisconnect({ message: 'Native host has exited.' });

  const rPending = await pPending;
  assert.equal(rPending.ok, false);
  assert.match(rPending.error, /exited/i);
  assert.equal(client.hasActiveActivity(), false);
  assert.deepEqual(disconnects, ['Native host has exited.']);
  assert.equal(client.cancelJob('ja'), false, 'cancelJob must return false when disconnected');
});

test('companion-bridge: same-turn response(ok) + terminal job_progress does not leak activeJobIds or block idle disconnect', async () => {
  let activePort = null;
  const progressEvents = [];
  const client = createCompanionClient({
    idleTimeoutMs: 40,
    onJobProgress: (jobId, patch) => progressEvents.push({ jobId, patch }),
    connectNative: () => {
      activePort = createMockNativePort();
      return activePort;
    }
  });

  const pDl = client.startDownload({
    jobId: 'j_same_turn',
    url: 'https://www.youtube.com/watch?v=fffffffffff',
    preset: 'best',
    filename: 'SameTurn'
  });
  const reqId = activePort.posted[0].reqId;

  activePort.emitMessage({ type: 'response', reqId, ok: true });
  activePort.emitMessage({ type: 'job_progress', jobId: 'j_same_turn', patch: { status: 'completed', percent: 100 } });

  const ack = await pDl;
  assert.equal(ack.ok, true);
  assert.equal(progressEvents.length, 1);
  assert.equal(client.hasActiveActivity(), false, 'jobId must not leak in activeJobIds across same-turn ack + terminal progress');

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(activePort.disconnected, true, 'idleTimeoutMs must still auto-disconnect after same-turn completion');
});

test('host: ping passes { refresh: true } to detectBinariesImpl so newly installed tools are detected immediately', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const collector = attachFrameCollector(stdout);
  const refreshArgs = [];
  let ytdlpReady = false;

  const host = startNativeHost({
    stdin,
    stdout,
    idleTimeoutMs: 60_000,
    downloadsDir: os.tmpdir(),
    exitFn: () => {},
    detectBinariesImpl: (opts) => {
      refreshArgs.push(Boolean(opts?.refresh));
      return {
        platform: process.platform,
        nodePath: process.execPath,
        nodeVersion: process.version,
        downloadsDir: os.tmpdir(),
        ytdlp: { installed: ytdlpReady, path: ytdlpReady ? '/usr/bin/yt-dlp' : null, version: ytdlpReady ? '2026.12' : '', supportsJsRuntimes: false },
        ffmpeg: { installed: ytdlpReady, path: ytdlpReady ? '/usr/bin/ffmpeg' : null, version: ytdlpReady ? '7.1' : '' }
      };
    }
  });

  writeNativeFrame(stdin, { action: 'ping', reqId: 'p1' });
  const r1 = await collector.waitFor((m) => m.reqId === 'p1');
  assert.equal(r1.ytdlp.installed, false);

  ytdlpReady = true;
  writeNativeFrame(stdin, { action: 'ping', reqId: 'p2' });
  const r2 = await collector.waitFor((m) => m.reqId === 'p2');
  assert.equal(r2.ytdlp.installed, true);
  assert.equal(r2.ffmpeg.installed, true);
  assert.deepEqual(refreshArgs, [true, true]);

  collector.reader.detach();
  await host.shutdown('test');
});

test('gdrive-client: concurrent ensureDriveFolderPath deduplicates creation and attaches status 401 on create failure', async () => {
  const origFetch = globalThis.fetch;
  let searchCalls = 0;
  let createCalls = 0;
  let forceCreate401 = false;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/drive/v3/files?q=')) {
      searchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (u.includes('/drive/v3/files?fields=id,name') && opts.method === 'POST') {
      createCalls++;
      if (forceCreate401) {
        return new Response('unauthorized', { status: 401 });
      }
      return new Response(JSON.stringify({ id: 'fld_dedup_1', name: 'OpenVDH' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const [a, b] = await Promise.all([
      ensureDriveFolderPath({ accessToken: 'tok1', baseFolderName: 'OpenVDH_Race' }),
      ensureDriveFolderPath({ accessToken: 'tok1', baseFolderName: 'OpenVDH_Race' })
    ]);
    assert.equal(a.folderId, 'fld_dedup_1');
    assert.equal(b.folderId, 'fld_dedup_1');
    assert.equal(searchCalls, 1, 'concurrent lookups share one search request');
    assert.equal(createCalls, 1, 'concurrent lookups create only one Drive folder');

    forceCreate401 = true;
    await assert.rejects(
      ensureDriveFolderPath({ accessToken: 'tok_expired', baseFolderName: 'OpenVDH_401' }),
      (err) => err?.status === 401
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('host: shutdown kills in-flight probe subprocesses cleanly', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let probeKilled = false;
  let probeChild = null;

  const host = startNativeHost({
    stdin,
    stdout,
    idleTimeoutMs: 60_000,
    downloadsDir: os.tmpdir(),
    exitFn: () => {},
    detectBinariesImpl: () => ({
      platform: process.platform,
      nodePath: process.execPath,
      nodeVersion: process.version,
      downloadsDir: os.tmpdir(),
      ytdlp: { installed: true, path: process.execPath, version: '2026.12', supportsJsRuntimes: false },
      ffmpeg: { installed: false, path: null, version: '' }
    }),
    spawnImpl: () => {
      probeChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      probeChild.once('close', () => { probeKilled = true; });
      return probeChild;
    }
  });

  writeNativeFrame(stdin, { action: 'probe', reqId: 'probe_hang', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(probeChild, 'probe child process should have spawned');

  await host.shutdown('test');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(probeKilled, true, 'shutdown must kill active probe child processes');
});

test('ytdlp: detectBinaries is async and duration null/empty stays null instead of 0', async () => {
  const probe = normalizeProbeJson({ title: 'Live', is_live: true, duration: null, formats: [] });
  assert.equal(probe.duration, null, 'normalizeProbeJson preserves duration: null');

  const pl = normalizePlaylistJson({
    title: 'Mix',
    entries: [
      { id: 'dQw4w9WgXcQ', title: 'Unknown Dur', duration: null },
      { id: 'abcDEF12345', title: 'Empty Dur', duration: '' },
      { id: 'xyzXYZ67890', title: 'Zero Dur', duration: 0 }
    ]
  });
  assert.equal(pl.entries[0].duration, null);
  assert.equal(pl.entries[1].duration, null);
  assert.equal(pl.entries[2].duration, 0);

  const pending = detectBinaries({
    platform: 'linux',
    env: { PATH: '' },
    homeDir: os.tmpdir(),
    execRunner: async () => ''
  });
  assert.equal(typeof pending?.then, 'function', 'detectBinaries returns a Promise');
  const bins = await pending;
  assert.equal(bins.ytdlp.installed, false);
});
