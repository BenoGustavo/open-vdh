// shared/zip-builder.js
// Zero-dependency PKWARE ZIP archive builder (Method 0 STORE — instant lossless packaging
// for already-compressed media like MP4, WebM, MP3, JPG, PNG, SRT) with:
// - IEEE 802.3 CRC-32 (computed incrementally without doubling RAM)
// - UTF-8 filename flag (0x0800) for Portuguese/Unicode titles
// - Automatic ZIP64 extra fields when archive or entry exceeds 4 GB
// - Automatic unique path deduplication inside the archive.

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Update(crc, u8) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < u8.byteLength; i++) {
    c = CRC32_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function crc32Bytes(u8) {
  return crc32Update(0, u8);
}

/**
 * Computes CRC-32 of a Blob incrementally in 2 MB slices so peak memory stays low.
 */
export async function crc32Blob(blob) {
  const SLICE = 2 * 1024 * 1024;
  let crc = 0;
  let offset = 0;
  while (offset < blob.size) {
    const buf = await blob.slice(offset, offset + SLICE).arrayBuffer();
    crc = crc32Update(crc, new Uint8Array(buf));
    offset += SLICE;
  }
  return crc >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function writeU64LE(view, offset, value) {
  const lo = value >>> 0;
  const hi = Math.floor(value / 4294967296) >>> 0;
  view.setUint32(offset, lo, true);
  view.setUint32(offset + 4, hi, true);
}

function normalizeZipPath(rawName) {
  const segments = String(rawName || 'arquivo.bin')
    .replace(/\\/g, '/')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..' && !/^[a-zA-Z]:$/.test(seg));
  return segments.join('/') || 'arquivo.bin';
}

export class ZipBuilder {
  constructor() {
    this.entries = []; // { nameBytes, crc, size, offset, dosTime, dosDate, useZip64Entry, dataPart }
    this.usedNames = new Set();
    this.textEncoder = new TextEncoder();
  }

  allocateUniqueName(rawName) {
    const clean = normalizeZipPath(rawName);
    const lower = clean.toLowerCase();
    if (!this.usedNames.has(lower)) {
      this.usedNames.add(lower);
      return clean;
    }

    const slashIdx = clean.lastIndexOf('/');
    const dir = slashIdx >= 0 ? clean.slice(0, slashIdx + 1) : '';
    const file = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
    const dotIdx = file.lastIndexOf('.');
    const stem = dotIdx > 0 ? file.slice(0, dotIdx) : file;
    const ext = dotIdx > 0 ? file.slice(dotIdx) : '';

    let counter = 2;
    while (true) {
      const candidate = `${dir}${stem} (${counter})${ext}`;
      if (!this.usedNames.has(candidate.toLowerCase())) {
        this.usedNames.add(candidate.toLowerCase());
        return candidate;
      }
      counter++;
    }
  }

  /**
   * Adds a Uint8Array, Blob, or UTF-8 string entry to the ZIP archive.
   */
  async addEntry(filename, content, date = new Date()) {
    const uniqueName = this.allocateUniqueName(filename);
    const nameBytes = this.textEncoder.encode(uniqueName);
    const { dosTime, dosDate } = dosDateTime(date);

    let dataPart;
    let size;
    let crc;

    if (typeof content === 'string') {
      dataPart = this.textEncoder.encode(content);
      size = dataPart.byteLength;
      crc = crc32Bytes(dataPart);
    } else if (content instanceof Uint8Array) {
      dataPart = content;
      size = content.byteLength;
      crc = crc32Bytes(content);
    } else if (content instanceof ArrayBuffer) {
      dataPart = new Uint8Array(content);
      size = dataPart.byteLength;
      crc = crc32Bytes(dataPart);
    } else if (content instanceof Blob) {
      dataPart = content;
      size = content.size;
      crc = await crc32Blob(content);
    } else {
      throw new Error('Tipo de conteúdo inválido para ZIP.');
    }

    this.entries.push({
      name: uniqueName,
      nameBytes,
      crc,
      size,
      dosTime,
      dosDate,
      dataPart
    });

    return uniqueName;
  }

  get entryCount() {
    return this.entries.length;
  }

  /**
   * Builds and returns the final standards-compliant ZIP archive as a Blob (`application/zip`)
   * without duplicating entry payloads in memory.
   */
  buildBlob() {
    const MAX32 = 0xffffffff;
    const parts = [];
    const centralRecords = [];
    let offset = 0;

    for (const entry of this.entries) {
      const needSize64 = entry.size >= MAX32;
      const needOffset64 = offset >= MAX32;
      const versionNeeded = needSize64 || needOffset64 ? 45 : 20;

      // Local File Header extra (ZIP64 only if entry >= 4 GB)
      let localExtra = new Uint8Array(0);
      if (needSize64) {
        localExtra = new Uint8Array(20);
        const lv = new DataView(localExtra.buffer);
        lv.setUint16(0, 0x0001, true); // ZIP64 tag
        lv.setUint16(2, 16, true);
        writeU64LE(lv, 4, entry.size);
        writeU64LE(lv, 12, entry.size);
      }

      const localHeader = new Uint8Array(30 + entry.nameBytes.byteLength + localExtra.byteLength);
      const lhView = new DataView(localHeader.buffer);
      lhView.setUint32(0, 0x04034b50, true); // Local file header signature
      lhView.setUint16(4, versionNeeded, true);
      lhView.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lhView.setUint16(8, 0, true); // Method 0 = STORE
      lhView.setUint16(10, entry.dosTime, true);
      lhView.setUint16(12, entry.dosDate, true);
      lhView.setUint32(14, entry.crc >>> 0, true);
      lhView.setUint32(18, needSize64 ? MAX32 : entry.size, true);
      lhView.setUint32(22, needSize64 ? MAX32 : entry.size, true);
      lhView.setUint16(26, entry.nameBytes.byteLength, true);
      lhView.setUint16(28, localExtra.byteLength, true);
      localHeader.set(entry.nameBytes, 30);
      if (localExtra.byteLength > 0) {
        localHeader.set(localExtra, 30 + entry.nameBytes.byteLength);
      }

      const localHeaderOffset = offset;
      parts.push(localHeader, entry.dataPart);
      offset += localHeader.byteLength + entry.size;

      // Central Directory extra (ZIP64 if entry >= 4GB or offset >= 4GB)
      let cdExtra = new Uint8Array(0);
      if (needSize64 || needOffset64) {
        const payloadLen = (needSize64 ? 16 : 0) + (needOffset64 ? 8 : 0);
        cdExtra = new Uint8Array(4 + payloadLen);
        const cv = new DataView(cdExtra.buffer);
        cv.setUint16(0, 0x0001, true);
        cv.setUint16(2, payloadLen, true);
        let p = 4;
        if (needSize64) {
          writeU64LE(cv, p, entry.size); p += 8;
          writeU64LE(cv, p, entry.size); p += 8;
        }
        if (needOffset64) {
          writeU64LE(cv, p, localHeaderOffset);
        }
      }

      const cdHeader = new Uint8Array(46 + entry.nameBytes.byteLength + cdExtra.byteLength);
      const cdView = new DataView(cdHeader.buffer);
      cdView.setUint32(0, 0x02014b50, true); // Central directory signature
      cdView.setUint16(4, versionNeeded, true); // version made by
      cdView.setUint16(6, versionNeeded, true); // version needed
      cdView.setUint16(8, 0x0800, true); // UTF-8 flag
      cdView.setUint16(10, 0, true); // STORE
      cdView.setUint16(12, entry.dosTime, true);
      cdView.setUint16(14, entry.dosDate, true);
      cdView.setUint32(16, entry.crc >>> 0, true);
      cdView.setUint32(20, needSize64 ? MAX32 : entry.size, true);
      cdView.setUint32(24, needSize64 ? MAX32 : entry.size, true);
      cdView.setUint16(28, entry.nameBytes.byteLength, true);
      cdView.setUint16(30, cdExtra.byteLength, true);
      cdView.setUint16(32, 0, true); // comment len
      cdView.setUint16(34, 0, true); // disk start
      cdView.setUint16(36, 0, true); // internal attrs
      cdView.setUint32(38, 0, true); // external attrs
      cdView.setUint32(42, needOffset64 ? MAX32 : localHeaderOffset, true);
      cdHeader.set(entry.nameBytes, 46);
      if (cdExtra.byteLength > 0) {
        cdHeader.set(cdExtra, 46 + entry.nameBytes.byteLength);
      }
      centralRecords.push(cdHeader);
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const rec of centralRecords) {
      parts.push(rec);
      cdSize += rec.byteLength;
    }

    const entryCount = this.entries.length;
    const needZip64Eocd = entryCount >= 0xffff || cdOffset >= MAX32 || cdSize >= MAX32;

    if (needZip64Eocd) {
      const zip64EocdOffset = cdOffset + cdSize;
      const z64Eocd = new Uint8Array(56);
      const zv = new DataView(z64Eocd.buffer);
      zv.setUint32(0, 0x06064b50, true);
      writeU64LE(zv, 4, 44);
      zv.setUint16(12, 45, true);
      zv.setUint16(14, 45, true);
      zv.setUint32(16, 0, true);
      zv.setUint32(20, 0, true);
      writeU64LE(zv, 24, entryCount);
      writeU64LE(zv, 32, entryCount);
      writeU64LE(zv, 40, cdSize);
      writeU64LE(zv, 48, cdOffset);

      const z64Loc = new Uint8Array(20);
      const lv = new DataView(z64Loc.buffer);
      lv.setUint32(0, 0x07064b50, true);
      lv.setUint32(4, 0, true);
      writeU64LE(lv, 8, zip64EocdOffset);
      lv.setUint32(16, 1, true);

      parts.push(z64Eocd, z64Loc);
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true); // End of central directory signature
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, Math.min(0xffff, entryCount), true);
    ev.setUint16(10, Math.min(0xffff, entryCount), true);
    ev.setUint32(12, Math.min(MAX32, cdSize), true);
    ev.setUint32(16, Math.min(MAX32, cdOffset), true);
    ev.setUint16(20, 0, true);
    parts.push(eocd);

    return new Blob(parts, { type: 'application/zip' });
  }
}
