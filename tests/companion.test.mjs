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
