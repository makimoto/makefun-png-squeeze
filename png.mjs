// PNG codec helpers written for this entry: CRC, chunk assembly, decoding of the
// stored input PNGs, unfiltering/filtering. Only the chunk set the contest
// accepts is ever written (IHDR, PLTE, tRNS, IDAT, IEND).
import { inflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Filter one row of `cur` (stride bytes, bpp bytes/pixel) with filter `type` into out (stride bytes). prev may be null. */
export function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = cur[i] - a;
    else if (type === 2) v = cur[i] - b;
    else if (type === 3) v = cur[i] - ((a + b) >> 1);
    else v = cur[i] - paeth(a, b, c);
    out[i] = v & 0xff;
  }
}

function unfilterRow(type, row, prev, bpp) {
  const n = row.length;
  if (type === 0) return;
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? row[i - bpp] : 0;
    const b = prev ? prev[i] : 0;
    const c = prev && i >= bpp ? prev[i - bpp] : 0;
    let v;
    if (type === 1) v = row[i] + a;
    else if (type === 2) v = row[i] + b;
    else if (type === 3) v = row[i] + ((a + b) >> 1);
    else v = row[i] + paeth(a, b, c);
    row[i] = v & 0xff;
  }
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode any PNG the contest accepts into {width,height,rgba}. Throws on malformed input. */
export function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('short png');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad signature');
  let pos = 8;
  let width = 0, height = 0, colourType = -1;
  let plte = null, trns = null;
  const idat = [];
  while (pos < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos).getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset);
      width = v.getUint32(0); height = v.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlace');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('colour type');
  let total = 0; for (const d of idat) total += d.length;
  const zdata = new Uint8Array(total);
  { let o = 0; for (const d of idat) { zdata.set(d, o); o += d.length; } }
  const raw = inflateSync(zdata);
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = samples.subarray(y * stride, (y + 1) * stride);
    dst.set(src);
    unfilterRow(raw[y * (stride + 1)], dst, y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), ch);
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0, d = 0; i < width * height; i++, s += ch, d += 4) {
    if (colourType === 6) { rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2]; rgba[d + 3] = samples[s + 3]; }
    else if (colourType === 2) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = (trns && samples[s] === ((trns[0] << 8) | trns[1]) && samples[s + 1] === ((trns[2] << 8) | trns[3]) && samples[s + 2] === ((trns[4] << 8) | trns[5])) ? 0 : 255;
    } else if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = (trns && samples[s] === ((trns[0] << 8) | trns[1])) ? 0 : 255;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    } else if (colourType === 3) {
      const idx = samples[s];
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}
