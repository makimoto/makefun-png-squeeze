// Deflate assembly helpers: build one zlib stream out of per-segment raw
// deflate parts. A non-final segment is emitted with a sync flush, which ends
// its last block without the final bit and byte-aligns the stream, so the
// next segment's blocks simply follow; the dictionary stays alive across the
// boundary (the decoder's window is untouched), and encoders for later
// segments are handed the previous bytes as a dictionary so they can still
// match back across the seam.
import { deflateRawSync, deflateSync, constants } from 'node:zlib';
import { adler32 } from './png.mjs';

const ZLIB_HEADER = Uint8Array.of(0x78, 0xda);

export function zlibFromRawParts(parts, data) {
  let total = 2 + 4;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  out.set(ZLIB_HEADER, 0);
  let at = 2;
  for (const p of parts) { out.set(p, at); at += p.length; }
  new DataView(out.buffer, out.byteOffset).setUint32(at, adler32(data));
  return out;
}

/** One-shot zlib (level 9) as a candidate stream. */
export function zlibPlain(data, strategy) {
  const opts = { level: 9, memLevel: 9 };
  if (strategy !== undefined) opts.strategy = strategy;
  return new Uint8Array(deflateSync(data, opts));
}

/**
 * Segmented zlib: split `data` at the given cut offsets (ascending, inside
 * (0, data.length)); each segment is raw-deflated at level 9, non-final
 * segments with a sync flush, later segments with the preceding 32 KiB as
 * dictionary. Returns the assembled zlib stream.
 */
export function zlibSegmented(data, cuts, strategy) {
  const bounds = [0, ...cuts, data.length];
  const parts = [];
  for (let s = 0; s + 1 < bounds.length; s++) {
    const seg = data.subarray(bounds[s], bounds[s + 1]);
    const last = s + 2 === bounds.length;
    const opts = { level: 9, memLevel: 9, finishFlush: last ? constants.Z_FINISH : constants.Z_SYNC_FLUSH };
    if (strategy !== undefined) opts.strategy = strategy;
    if (s > 0) opts.dictionary = data.subarray(Math.max(0, bounds[s] - 32768), bounds[s]);
    parts.push(new Uint8Array(deflateRawSync(seg, opts)));
  }
  return zlibFromRawParts(parts, data);
}

/** Cut offsets that split data into roughly `target`-byte segments at row boundaries. */
export function rowCuts(data, rowSize, target) {
  const cuts = [];
  let next = target;
  while (next < data.length - rowSize) {
    const rows = Math.max(1, Math.round(next / rowSize));
    const cut = rows * rowSize;
    if (cut > 0 && cut < data.length) cuts.push(cut);
    next = cut + target;
  }
  return cuts;
}
