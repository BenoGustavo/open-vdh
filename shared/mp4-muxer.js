// shared/mp4-muxer.js
// Pure-JS ISO BMFF (MP4 / fMP4) parser, track extractor, elementary MP4 writer,
// and dual-track Video + Audio lossless MP4 muxer (zero external dependencies).

// ---------- Binary Helpers ----------

export function concatU8(parts) {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function readU16(u8, off) {
  return (u8[off] << 8) | u8[off + 1];
}

function readU32(u8, off) {
  return (
    ((u8[off] << 24) >>> 0) +
    ((u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3])
  );
}

function readI32(u8, off) {
  return (u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3];
}

function readU64(u8, off) {
  const hi = readU32(u8, off);
  const lo = readU32(u8, off + 4);
  return hi * 4294967296 + lo;
}

function writeU16(u8, off, val) {
  u8[off] = (val >>> 8) & 0xff;
  u8[off + 1] = val & 0xff;
}

function writeU32(u8, off, val) {
  u8[off] = (val >>> 24) & 0xff;
  u8[off + 1] = (val >>> 16) & 0xff;
  u8[off + 2] = (val >>> 8) & 0xff;
  u8[off + 3] = val & 0xff;
}

function writeU64(u8, off, val) {
  const hi = Math.floor(val / 4294967296);
  const lo = val >>> 0;
  writeU32(u8, off, hi);
  writeU32(u8, off + 4, lo);
}

function asciiStr(u8, off, len) {
  let s = '';
  for (let i = 0; i < len; i++) {
    s += String.fromCharCode(u8[off + i]);
  }
  return s;
}

function strBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

export function makeBox(type, ...parts) {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const totalLen = 8 + payloadLen;
  const out = new Uint8Array(totalLen);
  writeU32(out, 0, totalLen);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function makeFullBox(type, version, flags, ...parts) {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeBox(type, vf, ...parts);
}

// ---------- ISO BMFF Box Reader ----------

/**
 * Reads top-level ISO BMFF boxes within [start, end).
 */
export function readBoxes(u8, start = 0, end = u8.byteLength) {
  const boxes = [];
  let offset = start;

  while (offset + 8 <= end) {
    let size = readU32(u8, offset);
    const type = asciiStr(u8, offset + 4, 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      size = readU64(u8, offset + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) {
      break;
    }

    boxes.push({
      type,
      offset,
      headerSize,
      size,
      dataStart: offset + headerSize,
      dataEnd: offset + size
    });

    offset += size;
  }

  return boxes;
}

function findBox(boxes, type) {
  return boxes.find((b) => b.type === type) || null;
}

function findAllBoxes(boxes, type) {
  return boxes.filter((b) => b.type === type);
}

// ---------- Track Metadata Parsers ----------

function parseTkhd(u8, box) {
  const version = u8[box.dataStart];
  let trackId, width, height;
  if (version === 1) {
    trackId = readU32(u8, box.dataStart + 20);
    width = readU32(u8, box.dataStart + 88) >>> 16;
    height = readU32(u8, box.dataStart + 92) >>> 16;
  } else {
    trackId = readU32(u8, box.dataStart + 12);
    width = readU32(u8, box.dataStart + 76) >>> 16;
    height = readU32(u8, box.dataStart + 80) >>> 16;
  }
  return { trackId, width, height };
}

function parseMdhd(u8, box) {
  const version = u8[box.dataStart];
  let timescale, duration;
  if (version === 1) {
    timescale = readU32(u8, box.dataStart + 20);
    duration = readU64(u8, box.dataStart + 24);
  } else {
    timescale = readU32(u8, box.dataStart + 12);
    duration = readU32(u8, box.dataStart + 16);
  }
  return { timescale: timescale || 90000, duration };
}

function parseHdlr(u8, box) {
  const handlerType = asciiStr(u8, box.dataStart + 8, 4);
  return { handlerType };
}

function parseTrex(u8, box) {
  const off = box.dataStart + 4; // skip version+flags
  return {
    trackId: readU32(u8, off),
    defaultSampleDescriptionIndex: readU32(u8, off + 4),
    defaultSampleDuration: readU32(u8, off + 8),
    defaultSampleSize: readU32(u8, off + 12),
    defaultSampleFlags: readU32(u8, off + 16)
  };
}

/**
 * Extracts samples from a classic non-fragmented MP4 stbl box.
 */
function extractClassicStblSamples(u8, stblBox) {
  const stblChildren = readBoxes(u8, stblBox.dataStart, stblBox.dataEnd);
  const sttsBox = findBox(stblChildren, 'stts');
  const cttsBox = findBox(stblChildren, 'ctts');
  const stssBox = findBox(stblChildren, 'stss');
  const stscBox = findBox(stblChildren, 'stsc');
  const stszBox = findBox(stblChildren, 'stsz');
  const stcoBox = findBox(stblChildren, 'stco');
  const co64Box = findBox(stblChildren, 'co64');

  if (!stszBox || !stscBox || (!stcoBox && !co64Box)) {
    return [];
  }

  // 1. Sample sizes (stsz)
  if (stszBox.dataStart + 12 > stszBox.dataEnd) return [];
  const sampleSizeUniform = readU32(u8, stszBox.dataStart + 4);
  const rawSampleCount = readU32(u8, stszBox.dataStart + 8);
  if (rawSampleCount === 0) return [];

  const maxSamples =
    sampleSizeUniform === 0
      ? Math.floor((stszBox.dataEnd - (stszBox.dataStart + 12)) / 4)
      : Math.floor(u8.byteLength / sampleSizeUniform);
  if (rawSampleCount > maxSamples) return [];
  const sampleCount = rawSampleCount;

  const sizes = new Uint32Array(sampleCount);
  if (sampleSizeUniform !== 0) {
    sizes.fill(sampleSizeUniform);
  } else {
    for (let i = 0; i < sampleCount; i++) {
      sizes[i] = readU32(u8, stszBox.dataStart + 12 + i * 4);
    }
  }

  // 2. Sample durations (stts)
  const durations = new Uint32Array(sampleCount);
  if (sttsBox && sttsBox.dataStart + 8 <= sttsBox.dataEnd) {
    const maxEntries = Math.floor((sttsBox.dataEnd - (sttsBox.dataStart + 8)) / 8);
    const entryCount = Math.min(readU32(u8, sttsBox.dataStart + 4), maxEntries);
    let idx = 0;
    for (let i = 0; i < entryCount && idx < sampleCount; i++) {
      const count = readU32(u8, sttsBox.dataStart + 8 + i * 8);
      const delta = readU32(u8, sttsBox.dataStart + 12 + i * 8);
      for (let c = 0; c < count && idx < sampleCount; c++) {
        durations[idx++] = delta;
      }
    }
  }

  // 3. Composition time offsets (ctts)
  const ctsOffsets = new Int32Array(sampleCount);
  if (cttsBox && cttsBox.dataStart + 8 <= cttsBox.dataEnd) {
    const cttsVer = u8[cttsBox.dataStart];
    const maxEntries = Math.floor((cttsBox.dataEnd - (cttsBox.dataStart + 8)) / 8);
    const entryCount = Math.min(readU32(u8, cttsBox.dataStart + 4), maxEntries);
    let idx = 0;
    for (let i = 0; i < entryCount && idx < sampleCount; i++) {
      const count = readU32(u8, cttsBox.dataStart + 8 + i * 8);
      const offsetVal =
        cttsVer === 1
          ? readI32(u8, cttsBox.dataStart + 12 + i * 8)
          : readU32(u8, cttsBox.dataStart + 12 + i * 8);
      for (let c = 0; c < count && idx < sampleCount; c++) {
        ctsOffsets[idx++] = offsetVal;
      }
    }
  }

  // 4. Sync samples / keyframes (stss)
  let syncSet = null;
  if (stssBox && stssBox.dataStart + 8 <= stssBox.dataEnd) {
    syncSet = new Set();
    const maxEntries = Math.floor((stssBox.dataEnd - (stssBox.dataStart + 8)) / 4);
    const entryCount = Math.min(readU32(u8, stssBox.dataStart + 4), maxEntries);
    for (let i = 0; i < entryCount; i++) {
      syncSet.add(readU32(u8, stssBox.dataStart + 8 + i * 4) - 1); // 0-based
    }
  }

  // 5. Chunk offsets (stco or co64)
  let chunkOffsets = [];
  if (co64Box && co64Box.dataStart + 8 <= co64Box.dataEnd) {
    const maxChunks = Math.floor((co64Box.dataEnd - (co64Box.dataStart + 8)) / 8);
    const chunkCount = Math.min(readU32(u8, co64Box.dataStart + 4), maxChunks);
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = readU64(u8, co64Box.dataStart + 8 + i * 8);
    }
  } else if (stcoBox && stcoBox.dataStart + 8 <= stcoBox.dataEnd) {
    const maxChunks = Math.floor((stcoBox.dataEnd - (stcoBox.dataStart + 8)) / 4);
    const chunkCount = Math.min(readU32(u8, stcoBox.dataStart + 4), maxChunks);
    chunkOffsets = new Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = readU32(u8, stcoBox.dataStart + 8 + i * 4);
    }
  }

  // 6. Sample-to-chunk mapping (stsc)
  if (stscBox.dataStart + 8 > stscBox.dataEnd) return [];
  const maxStsc = Math.floor((stscBox.dataEnd - (stscBox.dataStart + 8)) / 12);
  const stscCount = Math.min(readU32(u8, stscBox.dataStart + 4), maxStsc);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: readU32(u8, stscBox.dataStart + 8 + i * 12), // 1-based
      samplesPerChunk: readU32(u8, stscBox.dataStart + 12 + i * 12)
    });
  }

  const samples = [];
  let sampleIdx = 0;
  let stscIdx = 0;

  for (let c = 0; c < chunkOffsets.length && sampleIdx < sampleCount; c++) {
    const chunkNum1Based = c + 1;
    while (stscIdx + 1 < stscEntries.length && chunkNum1Based >= stscEntries[stscIdx + 1].firstChunk) {
      stscIdx++;
    }
    const spc =
      stscEntries.length > 0 && chunkNum1Based >= stscEntries[stscIdx].firstChunk
        ? stscEntries[stscIdx].samplesPerChunk
        : 1;

    let cursor = chunkOffsets[c];
    for (let s = 0; s < spc && sampleIdx < sampleCount; s++) {
      const sz = sizes[sampleIdx];
      if (cursor + sz > u8.byteLength) break;
      samples.push({
        data: u8.subarray(cursor, cursor + sz),
        duration: durations[sampleIdx] || 0,
        cts: ctsOffsets[sampleIdx] || 0,
        isSync: syncSet ? syncSet.has(sampleIdx) : true
      });
      cursor += sz;
      sampleIdx++;
    }
  }

  return samples;
}

/**
 * Extracts all media tracks and their samples from EITHER classic MP4 OR fragmented fMP4.
 * Preserves raw stsd boxes verbatim so H.264, HEVC, VP9, AV1, AAC, Opus, MP3 all work seamlessly.
 */
export function extractTracksFromMp4(inputBytes) {
  const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const topBoxes = readBoxes(u8, 0, u8.byteLength);

  const tracksById = new Map();
  const trexById = new Map();
  const orderedTracks = [];

  for (let i = 0; i < topBoxes.length; i++) {
    const b = topBoxes[i];

    if (b.type === 'moov') {
      const moovChildren = readBoxes(u8, b.dataStart, b.dataEnd);

      // Parse mvex/trex defaults if fragmented
      const mvexBox = findBox(moovChildren, 'mvex');
      if (mvexBox) {
        for (const trexBox of findAllBoxes(readBoxes(u8, mvexBox.dataStart, mvexBox.dataEnd), 'trex')) {
          const trex = parseTrex(u8, trexBox);
          trexById.set(trex.trackId, trex);
        }
      }

      // Parse each trak
      for (const trakBox of findAllBoxes(moovChildren, 'trak')) {
        const trakChildren = readBoxes(u8, trakBox.dataStart, trakBox.dataEnd);
        const tkhdBox = findBox(trakChildren, 'tkhd');
        const mdiaBox = findBox(trakChildren, 'mdia');
        if (!tkhdBox || !mdiaBox) continue;

        const tkhd = parseTkhd(u8, tkhdBox);
        const mdiaChildren = readBoxes(u8, mdiaBox.dataStart, mdiaBox.dataEnd);
        const mdhdBox = findBox(mdiaChildren, 'mdhd');
        const hdlrBox = findBox(mdiaChildren, 'hdlr');
        const minfBox = findBox(mdiaChildren, 'minf');
        if (!mdhdBox || !hdlrBox || !minfBox) continue;

        const mdhd = parseMdhd(u8, mdhdBox);
        const { handlerType } = parseHdlr(u8, hdlrBox);
        if (handlerType !== 'vide' && handlerType !== 'soun') continue;

        const minfChildren = readBoxes(u8, minfBox.dataStart, minfBox.dataEnd);
        const stblBox = findBox(minfChildren, 'stbl');
        if (!stblBox) continue;

        const stblChildren = readBoxes(u8, stblBox.dataStart, stblBox.dataEnd);
        const stsdBox = findBox(stblChildren, 'stsd');
        if (!stsdBox) continue;

        const stsdRaw = u8.slice(stsdBox.offset, stsdBox.dataEnd);

        // Reuse existing track entry if multiple moov init headers were concatenated
        let track = tracksById.get(tkhd.trackId);
        if (!track) {
          track = {
            trackId: tkhd.trackId,
            handlerType,
            timescale: mdhd.timescale,
            width: tkhd.width,
            height: tkhd.height,
            stsdBox: stsdRaw,
            firstTfdt: null,
            samples: []
          };
          tracksById.set(tkhd.trackId, track);
          orderedTracks.push(track);
        }

        // Extract classic stbl samples if non-fragmented
        const classicSamples = extractClassicStblSamples(u8, stblBox);
        if (classicSamples.length > 0) {
          for (const s of classicSamples) track.samples.push(s);
        }
      }
      continue;
    }

    if (b.type === 'moof') {
      // Find corresponding mdat (normally immediately following, skipping optional sidx/free)
      let mdatBox = null;
      for (let j = i + 1; j < topBoxes.length; j++) {
        if (topBoxes[j].type === 'mdat') {
          mdatBox = topBoxes[j];
          break;
        }
        if (topBoxes[j].type === 'moof' || topBoxes[j].type === 'moov') break;
      }

      const moofChildren = readBoxes(u8, b.dataStart, b.dataEnd);
      let prevTrafEnd = b.offset;
      for (const trafBox of findAllBoxes(moofChildren, 'traf')) {
        const trafChildren = readBoxes(u8, trafBox.dataStart, trafBox.dataEnd);
        const tfhdBox = findBox(trafChildren, 'tfhd');
        if (!tfhdBox) continue;

        const tfhdFlags =
          (u8[tfhdBox.dataStart + 1] << 16) |
          (u8[tfhdBox.dataStart + 2] << 8) |
          u8[tfhdBox.dataStart + 3];
        let tfOff = tfhdBox.dataStart + 4;
        const trackId = readU32(u8, tfOff);
        tfOff += 4;

        const track = tracksById.get(trackId) || (orderedTracks.length === 1 ? orderedTracks[0] : null);
        if (!track) continue;

        const trex = trexById.get(trackId) || {
          defaultSampleDuration: 0,
          defaultSampleSize: 0,
          defaultSampleFlags: 0
        };

        let baseDataOffset = (tfhdFlags & 0x020000) ? b.offset : prevTrafEnd;
        let hasExplicitBaseOffset = false;
        let defaultDuration = trex.defaultSampleDuration;
        let defaultSize = trex.defaultSampleSize;
        let defaultFlags = trex.defaultSampleFlags;

        if (tfhdFlags & 0x000001) {
          baseDataOffset = readU64(u8, tfOff);
          hasExplicitBaseOffset = true;
          tfOff += 8;
        }
        if (tfhdFlags & 0x000002) tfOff += 4; // sample_description_index
        if (tfhdFlags & 0x000008) {
          defaultDuration = readU32(u8, tfOff);
          tfOff += 4;
        }
        if (tfhdFlags & 0x000010) {
          defaultSize = readU32(u8, tfOff);
          tfOff += 4;
        }
        if (tfhdFlags & 0x000020) {
          defaultFlags = readU32(u8, tfOff);
          tfOff += 4;
        }

        const tfdtBox = findBox(trafChildren, 'tfdt');
        if (tfdtBox && track.firstTfdt === null) {
          const tfdtVer = u8[tfdtBox.dataStart];
          track.firstTfdt =
            tfdtVer === 1
              ? readU64(u8, tfdtBox.dataStart + 4)
              : readU32(u8, tfdtBox.dataStart + 4);
        }

        let runningOffset = mdatBox ? mdatBox.dataStart : baseDataOffset;

        for (const trunBox of findAllBoxes(trafChildren, 'trun')) {
          const trunVer = u8[trunBox.dataStart];
          const trunFlags =
            (u8[trunBox.dataStart + 1] << 16) |
            (u8[trunBox.dataStart + 2] << 8) |
            u8[trunBox.dataStart + 3];
          let trOff = trunBox.dataStart + 4;
          const sampleCount = readU32(u8, trOff);
          trOff += 4;

          let dataOffset;
          if (trunFlags & 0x000001) {
            const rel = readI32(u8, trOff);
            trOff += 4;
            dataOffset = baseDataOffset + rel;
          } else {
            dataOffset = runningOffset;
          }

          let firstSampleFlags = null;
          if (trunFlags & 0x000004) {
            firstSampleFlags = readU32(u8, trOff);
            trOff += 4;
          }

          const hasDur = Boolean(trunFlags & 0x000100);
          const hasSize = Boolean(trunFlags & 0x000200);
          const hasFlags = Boolean(trunFlags & 0x000400);
          const hasCts = Boolean(trunFlags & 0x000800);

          let cursor = dataOffset;
          for (let s = 0; s < sampleCount; s++) {
            const duration = hasDur ? readU32(u8, trOff) : defaultDuration;
            if (hasDur) trOff += 4;

            const size = hasSize ? readU32(u8, trOff) : defaultSize;
            if (hasSize) trOff += 4;

            let flags = defaultFlags;
            if (hasFlags) {
              flags = readU32(u8, trOff);
              trOff += 4;
            } else if (s === 0 && firstSampleFlags !== null) {
              flags = firstSampleFlags;
            }

            let cts = 0;
            if (hasCts) {
              cts = trunVer === 1 ? readI32(u8, trOff) : readU32(u8, trOff);
              trOff += 4;
            }

            if (cursor >= 0 && cursor + size <= u8.byteLength && size > 0) {
              // Bit 16 of sample_flags is sample_is_non_sync_sample (0 => sync/keyframe)
              const isSync =
                track.handlerType === 'soun'
                  ? true
                  : (flags & 0x00010000) === 0;

              track.samples.push({
                data: u8.subarray(cursor, cursor + size),
                duration,
                cts,
                isSync
              });
            }
            cursor += size;
          }
          runningOffset = cursor;
        }
        prevTrafEnd = runningOffset;
      }
    }
  }

  return orderedTracks;
}

// ---------- MP4 Sample Entry Builders (for Elementary Streams like MPEG-TS -> MP4) ----------

/**
 * Builds an ISO BMFF `stsd` box for H.264/AVC video from SPS & PPS NAL units.
 */
export function buildAvcStsdBox({ width, height, spsList, ppsList }) {
  const sps = spsList[0];
  const profileIndication = sps && sps.length > 1 ? sps[1] : 0x64;
  const profileCompat = sps && sps.length > 2 ? sps[2] : 0x00;
  const levelIndication = sps && sps.length > 3 ? sps[3] : 0x28;

  // avcC payload
  const avcCParts = [
    new Uint8Array([
      1, // configurationVersion
      profileIndication,
      profileCompat,
      levelIndication,
      0xff, // 6 reserved 1-bits + lengthSizeMinusOne=3 (4-byte NALU lengths)
      0xe0 | (spsList.length & 0x1f)
    ])
  ];

  for (const s of spsList) {
    const lenBuf = new Uint8Array(2);
    writeU16(lenBuf, 0, s.byteLength);
    avcCParts.push(lenBuf, s);
  }

  avcCParts.push(new Uint8Array([ppsList.length & 0xff]));
  for (const p of ppsList) {
    const lenBuf = new Uint8Array(2);
    writeU16(lenBuf, 0, p.byteLength);
    avcCParts.push(lenBuf, p);
  }

  const avcC = makeBox('avcC', ...avcCParts);

  // VisualSampleEntry ('avc1'): 78 bytes header + avcC
  const header = new Uint8Array(78);
  writeU16(header, 6, 1); // data_reference_index = 1
  writeU16(header, 24, width || 1280);
  writeU16(header, 26, height || 720);
  writeU32(header, 28, 0x00480000); // horizresolution 72 dpi
  writeU32(header, 32, 0x00480000); // vertresolution 72 dpi
  writeU16(header, 40, 1); // frame_count = 1
  writeU16(header, 74, 0x0018); // depth = 24
  writeU16(header, 76, 0xffff); // pre_defined = -1

  const avc1 = makeBox('avc1', header, avcC);
  const count = new Uint8Array(4);
  writeU32(count, 0, 1);
  return makeFullBox('stsd', 0, 0, count, avc1);
}

/**
 * Builds an ISO BMFF `stsd` box for AAC audio using AudioSpecificConfig bytes.
 */
export function buildAacStsdBox({ sampleRate, channelCount, audioSpecificConfig }) {
  const asc = audioSpecificConfig instanceof Uint8Array
    ? audioSpecificConfig
    : new Uint8Array(audioSpecificConfig);

  // Build ESDS box (ISO/IEC 14496-14)
  // DecoderSpecificInfo (tag 0x05)
  const decSpecInfo = concatU8([new Uint8Array([0x05, asc.byteLength]), asc]);
  // DecoderConfigDescriptor (tag 0x04)
  const decCfgBody = concatU8([
    new Uint8Array([
      0x40, // objectTypeIndication = MPEG-4 Audio (AAC)
      0x15, // streamType = 5 (audio) << 2 | 1
      0x00, 0x00, 0x00, // bufferSizeDB
      0x00, 0x02, 0xee, 0x00, // maxBitrate (192kbps placeholder)
      0x00, 0x01, 0xf4, 0x00  // avgBitrate (128kbps placeholder)
    ]),
    decSpecInfo
  ]);
  const decCfg = concatU8([new Uint8Array([0x04, decCfgBody.byteLength]), decCfgBody]);
  const slCfg = new Uint8Array([0x06, 0x01, 0x02]);
  const esBody = concatU8([new Uint8Array([0x00, 0x02, 0x00]), decCfg, slCfg]); // ES_ID=2
  const esDesc = concatU8([new Uint8Array([0x03, esBody.byteLength]), esBody]);
  const esds = makeFullBox('esds', 0, 0, esDesc);

  // AudioSampleEntry ('mp4a'): 28 bytes header + esds
  const header = new Uint8Array(28);
  writeU16(header, 6, 1); // data_reference_index = 1
  writeU16(header, 16, channelCount || 2);
  writeU16(header, 18, 16); // sampleSize = 16 bits
  writeU32(header, 24, ((sampleRate || 48000) << 16) >>> 0); // 16.16 fixed point

  const mp4a = makeBox('mp4a', header, esds);
  const count = new Uint8Array(4);
  writeU32(count, 0, 1);
  return makeFullBox('stsd', 0, 0, count, mp4a);
}

// ---------- Classic Seekable MP4 Writer ----------

function buildMvhd(movieTimescale, movieDurationMs, nextTrackId) {
  const use64 = movieDurationMs > 0xffffffff;
  const buf = new Uint8Array(use64 ? 108 : 96);
  let off = 0;

  if (use64) {
    off += 16; // creation_time + modification_time (64-bit each)
    writeU32(buf, off, movieTimescale); off += 4;
    writeU64(buf, off, movieDurationMs); off += 8;
  } else {
    off += 8; // creation_time + modification_time (32-bit each)
    writeU32(buf, off, movieTimescale); off += 4;
    writeU32(buf, off, movieDurationMs >>> 0); off += 4;
  }

  writeU32(buf, off, 0x00010000); off += 4; // rate = 1.0
  writeU16(buf, off, 0x0100); off += 2; // volume = 1.0
  off += 10; // reserved
  // Unity matrix (36 bytes)
  writeU32(buf, off, 0x00010000);
  writeU32(buf, off + 16, 0x00010000);
  writeU32(buf, off + 32, 0x40000000);
  off += 36;
  off += 24; // pre_defined
  writeU32(buf, off, nextTrackId);

  return makeFullBox('mvhd', use64 ? 1 : 0, 0, buf);
}

function buildTkhd({ trackId, durationMs, isAudio, width, height }) {
  const use64 = durationMs > 0xffffffff;
  const buf = new Uint8Array(use64 ? 92 : 80);
  let off = 0;

  if (use64) {
    off += 16;
    writeU32(buf, off, trackId); off += 8; // track_id + reserved
    writeU64(buf, off, durationMs); off += 8;
  } else {
    off += 8;
    writeU32(buf, off, trackId); off += 8;
    writeU32(buf, off, durationMs >>> 0); off += 4;
  }

  off += 8; // reserved
  off += 4; // layer + alternate_group
  writeU16(buf, off, isAudio ? 0x0100 : 0); off += 4; // volume + reserved
  writeU32(buf, off, 0x00010000);
  writeU32(buf, off + 16, 0x00010000);
  writeU32(buf, off + 32, 0x40000000);
  off += 36;
  writeU32(buf, off, isAudio ? 0 : ((width || 0) << 16) >>> 0); off += 4;
  writeU32(buf, off, isAudio ? 0 : ((height || 0) << 16) >>> 0);

  return makeFullBox('tkhd', use64 ? 1 : 0, 0x000003, buf);
}

function buildMdhd(timescale, duration) {
  const use64 = duration > 0xffffffff;
  const buf = new Uint8Array(use64 ? 32 : 20);
  let off = 0;
  if (use64) {
    off += 16;
    writeU32(buf, off, timescale); off += 4;
    writeU64(buf, off, duration); off += 8;
  } else {
    off += 8;
    writeU32(buf, off, timescale); off += 4;
    writeU32(buf, off, duration >>> 0); off += 4;
  }
  writeU16(buf, off, 0x55c4); // 'und'
  return makeFullBox('mdhd', use64 ? 1 : 0, 0, buf);
}

function buildHdlr(handlerType) {
  const name = handlerType === 'soun' ? 'SoundHandler\0' : 'VideoHandler\0';
  const body = concatU8([
    new Uint8Array(4), // pre_defined
    strBytes(handlerType),
    new Uint8Array(12), // reserved
    strBytes(name)
  ]);
  return makeFullBox('hdlr', 0, 0, body);
}

function buildStts(samples) {
  const entries = [];
  for (let i = 0; i < samples.length; i++) {
    const delta = Math.max(0, Math.round(samples[i].duration || 0));
    if (entries.length > 0 && entries[entries.length - 1].delta === delta) {
      entries[entries.length - 1].count++;
    } else {
      entries.push({ count: 1, delta });
    }
  }
  const buf = new Uint8Array(4 + entries.length * 8);
  writeU32(buf, 0, entries.length);
  for (let i = 0; i < entries.length; i++) {
    writeU32(buf, 4 + i * 8, entries[i].count);
    writeU32(buf, 8 + i * 8, entries[i].delta);
  }
  return makeFullBox('stts', 0, 0, buf);
}

function buildCtts(samples) {
  let hasNonZero = false;
  let hasNegative = false;
  for (let i = 0; i < samples.length; i++) {
    const c = Math.round(samples[i].cts || 0);
    if (c !== 0) hasNonZero = true;
    if (c < 0) hasNegative = true;
  }
  if (!hasNonZero) return null;

  const entries = [];
  for (let i = 0; i < samples.length; i++) {
    const offset = Math.round(samples[i].cts || 0);
    if (entries.length > 0 && entries[entries.length - 1].offset === offset) {
      entries[entries.length - 1].count++;
    } else {
      entries.push({ count: 1, offset });
    }
  }
  const buf = new Uint8Array(4 + entries.length * 8);
  writeU32(buf, 0, entries.length);
  for (let i = 0; i < entries.length; i++) {
    writeU32(buf, 4 + i * 8, entries[i].count);
    writeU32(buf, 8 + i * 8, entries[i].offset >>> 0);
  }
  return makeFullBox('ctts', hasNegative ? 1 : 0, 0, buf);
}

function buildStss(samples) {
  const syncIndices = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].isSync) syncIndices.push(i + 1); // 1-based
  }
  if (syncIndices.length === 0 || syncIndices.length === samples.length) return null;
  const buf = new Uint8Array(4 + syncIndices.length * 4);
  writeU32(buf, 0, syncIndices.length);
  for (let i = 0; i < syncIndices.length; i++) {
    writeU32(buf, 4 + i * 4, syncIndices[i]);
  }
  return makeFullBox('stss', 0, 0, buf);
}

function buildStsc(chunks) {
  const entries = [];
  for (let i = 0; i < chunks.length; i++) {
    const spc = chunks[i].sampleCount;
    if (entries.length === 0 || entries[entries.length - 1].spc !== spc) {
      entries.push({ firstChunk: i + 1, spc });
    }
  }
  const buf = new Uint8Array(4 + entries.length * 12);
  writeU32(buf, 0, entries.length);
  for (let i = 0; i < entries.length; i++) {
    writeU32(buf, 4 + i * 12, entries[i].firstChunk);
    writeU32(buf, 8 + i * 12, entries[i].spc);
    writeU32(buf, 12 + i * 12, 1); // sample_description_index
  }
  return makeFullBox('stsc', 0, 0, buf);
}

function buildStsz(samples) {
  const buf = new Uint8Array(8 + samples.length * 4);
  writeU32(buf, 0, 0); // variable sizes
  writeU32(buf, 4, samples.length);
  for (let i = 0; i < samples.length; i++) {
    writeU32(buf, 8 + i * 4, samples[i].data.byteLength);
  }
  return makeFullBox('stsz', 0, 0, buf);
}

function buildChunkOffsetBox(offsets, use64) {
  if (use64) {
    const buf = new Uint8Array(4 + offsets.length * 8);
    writeU32(buf, 0, offsets.length);
    for (let i = 0; i < offsets.length; i++) {
      writeU64(buf, 4 + i * 8, offsets[i]);
    }
    return makeFullBox('co64', 0, 0, buf);
  }
  const buf = new Uint8Array(4 + offsets.length * 4);
  writeU32(buf, 0, offsets.length);
  for (let i = 0; i < offsets.length; i++) {
    writeU32(buf, 4 + i * 4, offsets[i] >>> 0);
  }
  return makeFullBox('stco', 0, 0, buf);
}

/**
 * Groups samples of a track into ~1-second chunks for fast interleaved playback & seeking.
 */
function groupTrackIntoChunks(track, trackIdx) {
  const targetTicks = Math.max(1, Math.round(track.timescale)); // ~1s per chunk
  const chunks = [];
  let curSamples = [];
  let curTicks = 0;
  let curStartSec = 0;
  let elapsedTicks = 0;

  for (let i = 0; i < track.samples.length; i++) {
    const s = track.samples[i];
    if (curSamples.length === 0) {
      curStartSec = elapsedTicks / track.timescale;
    }
    curSamples.push(s);
    const dur = Math.max(0, s.duration || 0);
    curTicks += dur;
    elapsedTicks += dur;

    if (curTicks >= targetTicks || curSamples.length >= 60) {
      chunks.push({
        trackIdx,
        startSec: curStartSec,
        sampleCount: curSamples.length,
        samples: curSamples
      });
      curSamples = [];
      curTicks = 0;
    }
  }

  if (curSamples.length > 0) {
    chunks.push({
      trackIdx,
      startSec: curStartSec,
      sampleCount: curSamples.length,
      samples: curSamples
    });
  }

  return chunks;
}

/**
 * Builds a complete, standards-compliant, universally seekable MP4 file (ftyp + moov + mdat)
 * from 1 or more track objects:
 * { handlerType: 'vide'|'soun', timescale, width, height, stsdBox, samples: [{ data, duration, cts, isSync }] }
 */
export function createMp4FromTracks(tracksInput) {
  const tracks = (Array.isArray(tracksInput) ? tracksInput : [tracksInput]).filter(
    (t) => t && t.samples && t.samples.length > 0 && t.stsdBox
  );

  if (tracks.length === 0) {
    throw new Error('Nenhuma faixa com amostras válidas para gerar o arquivo MP4.');
  }

  // ftyp box
  const ftyp = makeBox(
    'ftyp',
    strBytes('isom'),
    new Uint8Array([0, 0, 2, 0]), // minor version 512
    strBytes('isom'),
    strBytes('iso2'),
    strBytes('avc1'),
    strBytes('mp41')
  );

  // Interleave ~1-second chunks across tracks chronologically
  const perTrackChunks = tracks.map((t, idx) => groupTrackIntoChunks(t, idx));
  const allInterleavedChunks = perTrackChunks
    .flat()
    .sort((a, b) => a.startSec - b.startSec || a.trackIdx - b.trackIdx);

  // Calculate relative mdat offsets for each chunk
  let mdatPayloadSize = 0;
  for (const ch of allInterleavedChunks) {
    ch.relOffset = mdatPayloadSize;
    for (const s of ch.samples) {
      mdatPayloadSize += s.data.byteLength;
    }
  }

  const movieTimescale = 1000;
  const trackMeta = tracks.map((t) => {
    let totalTicks = 0;
    for (const s of t.samples) totalTicks += Math.max(0, s.duration || 0);
    const durationMs = Math.round((totalTicks / t.timescale) * movieTimescale);
    return { totalTicks, durationMs };
  });
  const movieDurationMs = Math.max(...trackMeta.map((m) => m.durationMs), 0);

  const buildMoov = (mdatDataOffset, use64Offsets) => {
    const mvhd = buildMvhd(movieTimescale, movieDurationMs, tracks.length + 1);
    const trakBoxes = tracks.map((t, idx) => {
      const isAudio = t.handlerType === 'soun';
      const tkhd = buildTkhd({
        trackId: idx + 1,
        durationMs: trackMeta[idx].durationMs,
        isAudio,
        width: t.width,
        height: t.height
      });
      const mdhd = buildMdhd(t.timescale, trackMeta[idx].totalTicks);
      const hdlr = buildHdlr(t.handlerType);

      const mediaHeader = isAudio
        ? makeFullBox('smhd', 0, 0, new Uint8Array(4))
        : makeFullBox('vmhd', 0, 1, new Uint8Array(8));

      const urlBox = makeFullBox('url ', 0, 1);
      const drefCount = new Uint8Array(4);
      writeU32(drefCount, 0, 1);
      const dinf = makeBox('dinf', makeFullBox('dref', 0, 0, drefCount, urlBox));

      const stts = buildStts(t.samples);
      const ctts = buildCtts(t.samples);
      const stss = isAudio ? null : buildStss(t.samples);
      const tChunks = perTrackChunks[idx];
      const stsc = buildStsc(tChunks);
      const stsz = buildStsz(t.samples);
      const absOffsets = tChunks.map((ch) => mdatDataOffset + ch.relOffset);
      const chunkOffBox = buildChunkOffsetBox(absOffsets, use64Offsets);

      const stblParts = [t.stsdBox, stts];
      if (ctts) stblParts.push(ctts);
      if (stss) stblParts.push(stss);
      stblParts.push(stsc, stsz, chunkOffBox);

      const stbl = makeBox('stbl', ...stblParts);
      const minf = makeBox('minf', mediaHeader, dinf, stbl);
      const mdia = makeBox('mdia', mdhd, hdlr, minf);
      return makeBox('trak', tkhd, mdia);
    });

    return makeBox('moov', mvhd, ...trakBoxes);
  };

  // Pass 1: estimate layout with 32-bit stco, automatically upgrade to co64 if > 4GB
  const estMoov32 = buildMoov(0, false);
  const mdatHeaderSize = mdatPayloadSize + 8 > 0xffffffff ? 16 : 8;
  const estEnd = ftyp.byteLength + estMoov32.byteLength + mdatHeaderSize + mdatPayloadSize;
  const use64Offsets = estEnd > 0xffffffff;

  const sizeMoov = use64Offsets ? buildMoov(0, true) : estMoov32;
  const mdatDataOffset = ftyp.byteLength + sizeMoov.byteLength + mdatHeaderSize;

  // Pass 2: finalize moov with exact byte offsets into mdat
  const finalMoov = buildMoov(mdatDataOffset, use64Offsets);

  // Assemble mdat header
  let mdatHeader;
  if (mdatHeaderSize === 16) {
    mdatHeader = new Uint8Array(16);
    writeU32(mdatHeader, 0, 1);
    mdatHeader.set(strBytes('mdat'), 4);
    writeU64(mdatHeader, 8, mdatPayloadSize + 16);
  } else {
    mdatHeader = new Uint8Array(8);
    writeU32(mdatHeader, 0, mdatPayloadSize + 8);
    mdatHeader.set(strBytes('mdat'), 4);
  }

  // Return Blob-friendly array of Uint8Array parts to avoid doubling peak RAM!
  const outputParts = [ftyp, finalMoov, mdatHeader];
  for (const ch of allInterleavedChunks) {
    for (const s of ch.samples) {
      outputParts.push(s.data);
    }
  }

  return new Blob(outputParts, { type: 'video/mp4' });
}

/**
 * Merges a separate MP4/fMP4 video stream and MP4/fMP4 audio stream into a single
 * lossless, seekable MP4 Blob with both tracks interleaved.
 */
export function mergeMp4VideoAudio(videoBytes, audioBytes) {
  const vTracks = extractTracksFromMp4(videoBytes);
  const aTracks = extractTracksFromMp4(audioBytes);

  const videoTrack = vTracks.find((t) => t.handlerType === 'vide') || vTracks[0];
  const audioTrack = aTracks.find((t) => t.handlerType === 'soun') || aTracks[0];

  if (!videoTrack || videoTrack.samples.length === 0) {
    throw new Error('Não foi possível extrair faixa de vídeo válida para mesclagem MP4.');
  }
  if (!audioTrack || audioTrack.samples.length === 0) {
    throw new Error('Não foi possível extrair faixa de áudio válida para mesclagem MP4.');
  }

  return createMp4FromTracks([videoTrack, audioTrack]);
}

/**
 * Remuxes a single fragmented fMP4 stream into a clean, universally seekable classic MP4 Blob.
 */
export function remuxFmp4ToMp4(fmp4Bytes) {
  const tracks = extractTracksFromMp4(fmp4Bytes);
  if (tracks.length === 0) {
    throw new Error('Nenhuma faixa MP4 encontrada no fluxo fMP4.');
  }
  return createMp4FromTracks(tracks);
}
