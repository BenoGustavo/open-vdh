// shared/ts-remuxer.js
// Pure-JS MPEG-TS (.ts) demuxer (H.264/AVC + AAC ADTS) -> lossless seekable MP4 (.mp4) remuxer.
// Zero external dependencies.

import {
  concatU8,
  buildAvcStsdBox,
  buildAacStsdBox,
  createMp4FromTracks
} from './mp4-muxer.js';

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const STREAM_TYPE_H264 = 0x1b;
const STREAM_TYPE_AAC = 0x0f;
const STREAM_TYPE_HEVC = 0x24;

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000,
  24000, 22050, 16000, 12000, 11025, 8000, 7350
];

// ---------- Exp-Golomb BitReader for H.264 SPS Dimensions ----------

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bitPos = 0;
  }

  readBits(n) {
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitPos >>> 3;
      if (byteIdx >= this.bytes.byteLength) return val;
      const bitIdx = 7 - (this.bitPos & 7);
      val = (val << 1) | ((this.bytes[byteIdx] >>> bitIdx) & 1);
      this.bitPos++;
    }
    return val;
  }

  readBit() {
    return this.readBits(1);
  }

  readUE() {
    let zeros = 0;
    while (this.bitPos < this.bytes.byteLength * 8 && this.readBit() === 0) {
      zeros++;
      if (zeros > 31) break;
    }
    if (zeros === 0) return 0;
    return ((1 << zeros) - 1) + this.readBits(zeros);
  }

  readSE() {
    const val = this.readUE();
    return (val & 1) ? ((val + 1) >>> 1) : -(val >>> 1);
  }

  skipScalingList(size) {
    let lastScale = 8;
    let nextScale = 8;
    for (let i = 0; i < size; i++) {
      if (nextScale !== 0) {
        const delta = this.readSE();
        nextScale = (lastScale + delta + 256) % 256;
      }
      lastScale = nextScale === 0 ? lastScale : nextScale;
    }
  }
}

/**
 * Removes H.264 emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00) to obtain RBSP.
 */
function nalToRbsp(nal) {
  const out = new Uint8Array(nal.byteLength);
  let j = 0;
  for (let i = 0; i < nal.byteLength; i++) {
    if (i >= 2 && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
      continue;
    }
    out[j++] = nal[i];
  }
  return out.subarray(0, j);
}

/**
 * Decodes H.264 SPS RBSP to extract exact display pixel width & height (accounting for crop).
 */
export function parseSpsDimensions(spsNal) {
  try {
    const rbsp = nalToRbsp(spsNal.subarray(1)); // skip 1-byte NAL header
    const br = new BitReader(rbsp);

    const profileIdc = br.readBits(8);
    br.readBits(8); // constraint_set flags
    br.readBits(8); // level_idc
    br.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlaneFlag = 0;

    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = br.readUE();
      if (chromaFormatIdc === 3) {
        separateColourPlaneFlag = br.readBit();
      }
      br.readUE(); // bit_depth_luma_minus8
      br.readUE(); // bit_depth_chroma_minus8
      br.readBit(); // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresent = br.readBit();
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (br.readBit()) {
            br.skipScalingList(i < 6 ? 16 : 64);
          }
        }
      }
    }

    br.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUE();
    if (picOrderCntType === 0) {
      br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBit(); // delta_pic_order_always_zero_flag
      br.readSE(); // offset_for_non_ref_pic
      br.readSE(); // offset_for_top_to_bottom_field
      const numRefFramesInPicOrderCntCycle = br.readUE();
      for (let i = 0; i < numRefFramesInPicOrderCntCycle; i++) {
        br.readSE();
      }
    }

    br.readUE(); // max_num_ref_frames
    br.readBit(); // gaps_in_frame_num_value_allowed_flag

    const picWidthInMbsMinus1 = br.readUE();
    const picHeightInMapUnitsMinus1 = br.readUE();
    const frameMbsOnlyFlag = br.readBit();
    if (!frameMbsOnlyFlag) {
      br.readBit(); // mb_adaptive_frame_field_flag
    }
    br.readBit(); // direct_8x8_inference_flag

    let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
    const frameCroppingFlag = br.readBit();
    if (frameCroppingFlag) {
      cropLeft = br.readUE();
      cropRight = br.readUE();
      cropTop = br.readUE();
      cropBottom = br.readUE();
    }

    let cropUnitX = 1;
    let cropUnitY = 2 - frameMbsOnlyFlag;
    if (separateColourPlaneFlag === 0) {
      if (chromaFormatIdc === 1) {
        cropUnitX = 2;
        cropUnitY = 2 * (2 - frameMbsOnlyFlag);
      } else if (chromaFormatIdc === 2) {
        cropUnitX = 2;
        cropUnitY = 2 - frameMbsOnlyFlag;
      }
    }

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;

    if (width > 0 && width <= 16384 && height > 0 && height <= 16384) {
      return { width, height };
    }
  } catch {
    // Fallback below
  }
  return { width: 1280, height: 720 };
}

// ---------- Annex-B NAL Unit Splitter ----------

function splitAnnexBNalus(data) {
  const nalus = [];
  const len = data.byteLength;
  let i = 0;

  // Find first start code (00 00 01 or 00 00 00 01)
  const findStartCode = (from) => {
    for (let p = from; p + 2 < len; p++) {
      if (data[p] === 0x00 && data[p + 1] === 0x00) {
        if (data[p + 2] === 0x01) return { pos: p, scLen: 3 };
        if (p + 3 < len && data[p + 2] === 0x00 && data[p + 3] === 0x01) {
          return { pos: p, scLen: 4 };
        }
      }
    }
    return null;
  };

  let cur = findStartCode(0);
  while (cur) {
    const nalStart = cur.pos + cur.scLen;
    const next = findStartCode(nalStart);
    let nalEnd = next ? next.pos : len;
    // Trim trailing zero bytes that belong to a 4-byte start code
    while (nalEnd > nalStart && data[nalEnd - 1] === 0x00) {
      nalEnd--;
    }
    if (nalEnd > nalStart) {
      nalus.push(data.subarray(nalStart, nalEnd));
    }
    cur = next;
  }

  return nalus;
}

// ---------- PES Timestamp Parser ----------

function parsePesTimestamp(buf, off) {
  // 33-bit timestamp encoded across 5 bytes
  const b0 = buf[off];
  const b1 = buf[off + 1];
  const b2 = buf[off + 2];
  const b3 = buf[off + 3];
  const b4 = buf[off + 4];
  return (
    ((b0 & 0x0e) * 536870912) + // << 29
    ((b1 & 0xff) * 4194304) +   // << 22
    ((b2 & 0xfe) * 16384) +     // << 14
    ((b3 & 0xff) * 128) +       // << 7
    ((b4 & 0xfe) >>> 1)
  );
}

function parsePesPacket(chunks) {
  const buf = chunks.length === 1 ? chunks[0] : concatU8(chunks);
  if (buf.byteLength < 9) return null;
  if (buf[0] !== 0x00 || buf[1] !== 0x00 || buf[2] !== 0x01) return null;

  const ptsDtsFlags = (buf[7] >>> 6) & 0x03;
  const headerLen = buf[8];
  const payloadStart = 9 + headerLen;
  if (payloadStart >= buf.byteLength) return null;

  let pts = null;
  let dts = null;

  if ((ptsDtsFlags === 2 || ptsDtsFlags === 3) && buf.byteLength >= 14) {
    pts = parsePesTimestamp(buf, 9);
    dts = pts;
  }
  if (ptsDtsFlags === 3 && buf.byteLength >= 19) {
    dts = parsePesTimestamp(buf, 14);
  }

  return {
    pts,
    dts,
    payload: buf.subarray(payloadStart)
  };
}

// ---------- AAC ADTS Frame Extractor ----------

export function extractAdtsFrames(data) {
  const frames = [];
  let sampleRate = 48000;
  let channelCount = 2;
  let audioSpecificConfig = null;

  let off = 0;
  const len = data.byteLength;

  while (off + 7 <= len) {
    // Syncword: 12 bits of 1 (0xFFF)
    if (data[off] !== 0xff || (data[off + 1] & 0xf0) !== 0xf0) {
      off++;
      continue;
    }

    const protectionAbsent = data[off + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const profileMinus1 = (data[off + 2] >>> 6) & 0x03;
    const profile = profileMinus1 + 1; // 2 = AAC-LC
    const freqIdx = (data[off + 2] >>> 2) & 0x0f;
    const chanCfg = ((data[off + 2] & 0x01) << 2) | ((data[off + 3] >>> 6) & 0x03);
    const frameLen =
      ((data[off + 3] & 0x03) << 11) |
      (data[off + 4] << 3) |
      ((data[off + 5] >>> 5) & 0x07);

    if (frameLen < headerLen || off + frameLen > len) {
      off++;
      continue;
    }

    if (freqIdx < ADTS_SAMPLE_RATES.length) {
      sampleRate = ADTS_SAMPLE_RATES[freqIdx];
    }
    if (chanCfg > 0) {
      channelCount = chanCfg === 7 ? 8 : chanCfg;
    }

    if (!audioSpecificConfig && freqIdx < ADTS_SAMPLE_RATES.length) {
      audioSpecificConfig = new Uint8Array([
        ((profile & 0x1f) << 3) | ((freqIdx >>> 1) & 0x07),
        ((freqIdx & 0x01) << 7) | ((chanCfg & 0x0f) << 3)
      ]);
    }

    frames.push(data.subarray(off + headerLen, off + frameLen));
    off += frameLen;
  }

  return { frames, sampleRate, channelCount, audioSpecificConfig };
}

// ---------- MPEG-TS Demuxer ----------

/**
 * Demuxes a raw MPEG-TS byte buffer (or concatenated .ts segments) into H.264 video
 * and AAC audio track structures compatible with `createMp4FromTracks`.
 */
export function demuxMpegTs(inputBytes) {
  const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
  const len = u8.byteLength;

  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;
  let detectedHevc = false;

  const videoPesList = [];
  const audioPesList = [];
  let curVideoChunks = [];
  let curAudioChunks = [];

  const flushVideo = () => {
    if (curVideoChunks.length > 0) {
      const pes = parsePesPacket(curVideoChunks);
      if (pes) videoPesList.push(pes);
      curVideoChunks = [];
    }
  };

  const flushAudio = () => {
    if (curAudioChunks.length > 0) {
      const pes = parsePesPacket(curAudioChunks);
      if (pes) audioPesList.push(pes);
      curAudioChunks = [];
    }
  };

  // Locate first valid TS sync boundary
  let pos = 0;
  while (pos < len) {
    if (u8[pos] === TS_SYNC_BYTE && (pos + TS_PACKET_SIZE >= len || u8[pos + TS_PACKET_SIZE] === TS_SYNC_BYTE)) {
      break;
    }
    pos++;
  }

  for (; pos + TS_PACKET_SIZE <= len; pos += TS_PACKET_SIZE) {
    if (u8[pos] !== TS_SYNC_BYTE) {
      // Re-sync if stream contains ID3/metadata tags between concatenated .ts segments
      while (pos + TS_PACKET_SIZE <= len) {
        if (u8[pos] === TS_SYNC_BYTE && (pos + TS_PACKET_SIZE >= len || u8[pos + TS_PACKET_SIZE] === TS_SYNC_BYTE)) {
          break;
        }
        pos++;
      }
      if (pos + TS_PACKET_SIZE > len) break;
    }

    const pusi = (u8[pos + 1] & 0x40) !== 0;
    const pid = ((u8[pos + 1] & 0x1f) << 8) | u8[pos + 2];
    const afc = (u8[pos + 3] >>> 4) & 0x03;

    if (afc === 0 || afc === 2) continue; // No payload

    let payloadOffset = pos + 4;
    if (afc === 3) {
      const adaptLen = u8[payloadOffset];
      payloadOffset += 1 + adaptLen;
    }
    const packetEnd = pos + TS_PACKET_SIZE;
    if (payloadOffset >= packetEnd) continue;

    // PAT (PID 0x0000)
    if (pid === 0) {
      let off = payloadOffset;
      if (pusi) off += 1 + u8[off]; // pointer_field
      if (off + 12 <= packetEnd) {
        const sectionLen = ((u8[off + 1] & 0x0f) << 8) | u8[off + 2];
        const sectionEnd = Math.min(packetEnd, off + 3 + sectionLen - 4);
        let entryOff = off + 8;
        while (entryOff + 4 <= sectionEnd) {
          const progNum = (u8[entryOff] << 8) | u8[entryOff + 1];
          const progPid = ((u8[entryOff + 2] & 0x1f) << 8) | u8[entryOff + 3];
          if (progNum !== 0) {
            pmtPid = progPid;
            break;
          }
          entryOff += 4;
        }
      }
      continue;
    }

    // PMT
    if (pid === pmtPid && pmtPid > 0) {
      let off = payloadOffset;
      if (pusi) off += 1 + u8[off];
      if (off + 12 <= packetEnd) {
        const sectionLen = ((u8[off + 1] & 0x0f) << 8) | u8[off + 2];
        const sectionEnd = Math.min(packetEnd, off + 3 + sectionLen - 4);
        const progInfoLen = ((u8[off + 10] & 0x0f) << 8) | u8[off + 11];
        let esOff = off + 12 + progInfoLen;
        while (esOff + 5 <= sectionEnd) {
          const streamType = u8[esOff];
          const esPid = ((u8[esOff + 1] & 0x1f) << 8) | u8[esOff + 2];
          const esInfoLen = ((u8[esOff + 3] & 0x0f) << 8) | u8[esOff + 4];
          if (streamType === STREAM_TYPE_H264 && videoPid < 0) {
            videoPid = esPid;
          } else if (streamType === STREAM_TYPE_AAC && audioPid < 0) {
            audioPid = esPid;
          } else if (streamType === STREAM_TYPE_HEVC) {
            detectedHevc = true;
          }
          esOff += 5 + esInfoLen;
        }
      }
      continue;
    }

    // Video ES
    if (pid === videoPid && videoPid > 0) {
      if (pusi) flushVideo();
      curVideoChunks.push(u8.subarray(payloadOffset, packetEnd));
      continue;
    }

    // Audio ES
    if (pid === audioPid && audioPid > 0) {
      if (pusi) flushAudio();
      curAudioChunks.push(u8.subarray(payloadOffset, packetEnd));
    }
  }

  flushVideo();
  flushAudio();

  if (videoPesList.length === 0 && audioPesList.length === 0) {
    if (detectedHevc) {
      throw new Error('Fluxo MPEG-TS usa codec HEVC/H.265 (salve como .ts ou use FFmpeg para remux).');
    }
    throw new Error('Nenhuma faixa H.264 ou AAC válida encontrada no fluxo MPEG-TS.');
  }

  const tracks = [];

  // ----- Build Video Track (H.264/AVC) -----
  if (videoPesList.length > 0) {
    const spsList = [];
    const ppsList = [];
    const spsKeys = new Set();
    const ppsKeys = new Set();
    const rawFrames = [];

    for (const pes of videoPesList) {
      const nalus = splitAnnexBNalus(pes.payload);
      const frameNalus = [];
      let isSync = false;

      for (const nal of nalus) {
        const nalType = nal[0] & 0x1f;
        if (nalType === 7) {
          const k = Array.from(nal).join(',');
          if (!spsKeys.has(k)) {
            spsKeys.add(k);
            spsList.push(nal.slice());
          }
          continue;
        }
        if (nalType === 8) {
          const k = Array.from(nal).join(',');
          if (!ppsKeys.has(k)) {
            ppsKeys.add(k);
            ppsList.push(nal.slice());
          }
          continue;
        }
        if (nalType === 9) {
          // Access Unit Delimiter — omit from AVCC sample payload
          continue;
        }
        if (nalType === 5) {
          isSync = true;
        }
        frameNalus.push(nal);
      }

      if (frameNalus.length === 0) continue;

      // Convert Annex-B NALUs to 4-byte length-prefixed AVCC sample
      let sampleSize = 0;
      for (const n of frameNalus) sampleSize += 4 + n.byteLength;
      const sampleBytes = new Uint8Array(sampleSize);
      let w = 0;
      for (const n of frameNalus) {
        const nl = n.byteLength;
        sampleBytes[w++] = (nl >>> 24) & 0xff;
        sampleBytes[w++] = (nl >>> 16) & 0xff;
        sampleBytes[w++] = (nl >>> 8) & 0xff;
        sampleBytes[w++] = nl & 0xff;
        sampleBytes.set(n, w);
        w += nl;
      }

      rawFrames.push({
        data: sampleBytes,
        pts: pes.pts,
        dts: pes.dts,
        isSync
      });
    }

    if (rawFrames.length > 0 && spsList.length > 0 && ppsList.length > 0) {
      const { width, height } = parseSpsDimensions(spsList[0]);

      // Compute default frame delta (median of sane deltas in 90 kHz clock, e.g. 3000 = 30fps)
      const validDeltas = [];
      for (let i = 1; i < rawFrames.length; i++) {
        const prev = rawFrames[i - 1].dts;
        const curr = rawFrames[i].dts;
        if (prev !== null && curr !== null) {
          let delta = curr - prev;
          if (delta < -4294967296) delta += 8589934592; // 33-bit wrap
          if (delta > 300 && delta < 45000) validDeltas.push(delta);
        }
      }
      validDeltas.sort((a, b) => a - b);
      const defaultDelta =
        validDeltas.length > 0 ? validDeltas[Math.floor(validDeltas.length / 2)] : 3000;

      const samples = rawFrames.map((f, idx) => {
        let duration = defaultDelta;
        if (idx + 1 < rawFrames.length && f.dts !== null && rawFrames[idx + 1].dts !== null) {
          let delta = rawFrames[idx + 1].dts - f.dts;
          if (delta < -4294967296) delta += 8589934592;
          // Guard against HLS discontinuity jumps
          if (delta > 0 && delta < defaultDelta * 8) {
            duration = delta;
          }
        }
        let cts = 0;
        if (f.pts !== null && f.dts !== null) {
          let diff = f.pts - f.dts;
          if (diff < -4294967296) diff += 8589934592;
          if (Math.abs(diff) < 90000 * 5) cts = diff;
        }
        return {
          data: f.data,
          duration,
          cts,
          isSync: f.isSync
        };
      });

      tracks.push({
        handlerType: 'vide',
        timescale: 90000,
        width,
        height,
        stsdBox: buildAvcStsdBox({ width, height, spsList, ppsList }),
        samples
      });
    }
  }

  // ----- Build Audio Track (AAC ADTS) -----
  if (audioPesList.length > 0) {
    const allAudioBytes = concatU8(audioPesList.map((p) => p.payload));
    const { frames, sampleRate, channelCount, audioSpecificConfig } = extractAdtsFrames(allAudioBytes);

    if (frames.length > 0 && audioSpecificConfig) {
      const samples = frames.map((frameData) => ({
        data: frameData,
        duration: 1024, // Standard AAC-LC frame = 1024 PCM samples
        cts: 0,
        isSync: true
      }));

      tracks.push({
        handlerType: 'soun',
        timescale: sampleRate,
        width: 0,
        height: 0,
        stsdBox: buildAacStsdBox({ sampleRate, channelCount, audioSpecificConfig }),
        samples
      });
    }
  }

  if (detectedHevc && !tracks.some((t) => t.handlerType === 'vide')) {
    throw new Error('Fluxo MPEG-TS usa codec HEVC/H.265 (salve como .ts ou use FFmpeg para remux).');
  }

  return tracks;
}

/**
 * Remuxes raw MPEG-TS bytes (or concatenated HLS .ts segments) into a standards-compliant,
 * seekable MP4 Blob (`video/mp4`).
 */
export function remuxTsToMp4(tsBytes) {
  const tracks = demuxMpegTs(tsBytes);
  if (tracks.length === 0) {
    throw new Error('Não foi possível extrair faixas H.264/AAC compatíveis para remux MP4.');
  }
  return createMp4FromTracks(tracks);
}

/**
 * Demuxes a raw standalone AAC ADTS stream (e.g. separate HLS AAC audio playlist) into an MP4 audio track.
 */
export function createTrackFromAdts(adtsBytes) {
  const u8 = adtsBytes instanceof Uint8Array ? adtsBytes : new Uint8Array(adtsBytes);
  const { frames, sampleRate, channelCount, audioSpecificConfig } = extractAdtsFrames(u8);
  if (frames.length === 0 || !audioSpecificConfig) {
    throw new Error('Nenhum frame AAC ADTS válido encontrado.');
  }
  return {
    handlerType: 'soun',
    timescale: sampleRate,
    width: 0,
    height: 0,
    stsdBox: buildAacStsdBox({ sampleRate, channelCount, audioSpecificConfig }),
    samples: frames.map((data) => ({
      data,
      duration: 1024,
      cts: 0,
      isSync: true
    }))
  };
}
