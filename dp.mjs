// Optimal-parse deflate, written for this entry.
//
// Per segment of the filtered data:
//   1. a greedy/lazy parse proposes candidate token-boundary positions;
//   2. a shortest-path (dynamic programming) parse over those positions is
//      run against a Huffman cost model, the model is rebuilt from the
//      parse's symbol frequencies, and the parse is repeated (the cost model
//      and the parse converge after a few rounds);
//   3. the winning tokens are emitted as one dynamic-Huffman deflate block
//      (or a fixed-Huffman block when that is smaller).
// Segments are joined like the zlib segments in deflate.mjs: non-final
// segments end with an empty stored block (sync flush), so one zlib stream
// covers the whole image while each segment keeps its own Huffman tables.
// Matches may reach up to 32 KiB back, including into the previous segment.

export const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
export const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

export function lenSymOf(len) {
  if (len === 258) return 28;
  let lo = 0, hi = 27;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
export function distSymOf(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// ---------- Huffman length computation ----------
// Unlimited Huffman depths from frequencies (binary heap over a tree), then
// the length multiset is clamped to `maxBits` and its Kraft sum repaired to
// exactly 1 by lengthening the least-frequent symbols' codes, and lengths
// are reassigned shortest-first to the most frequent symbols.
export function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Build a Huffman tree. Nodes: leaves 0..used-1, internal after.
  const m = used.length;
  const weight = new Float64Array(2 * m);
  const depth = new Int32Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) weight[i] = freq[used[i]];
  // simple O(m^2) smallest-two selection is fine for m <= 288
  const alive = new Uint8Array(2 * m).fill(1, 0, m);
  let nodes = m;
  for (let iter = 0; iter < m - 1; iter++) {
    let a = -1, b = -1;
    for (let i = 0; i < nodes; i++) {
      if (!alive[i]) continue;
      if (a === -1 || weight[i] < weight[a]) { b = a; a = i; }
      else if (b === -1 || weight[i] < weight[b]) b = i;
    }
    const p = nodes++;
    weight[p] = weight[a] + weight[b];
    parent[a] = p; parent[b] = p;
    alive[a] = 0; alive[b] = 0; alive[p] = 1;
  }
  for (let i = 0; i < m; i++) {
    let d = 0, x = i;
    while (parent[x] !== -1) { d++; x = parent[x]; }
    depth[i] = d;
  }
  let lens = Array.from(depth.subarray(0, m));
  // Length limiting: if the tree is too deep, halve every working frequency
  // (freq -> freq/2 + 1) and rebuild. Halving compresses the frequency ratio
  // that drives depth, so this converges quickly (at the limit all frequencies
  // are 1..2 and the tree is balanced); the multiset of lengths always stays a
  // complete prefix code (Kraft sum exactly 1), only its assignment changes.
  if (Math.max(...lens) > maxBits) {
    const work = used.map((s) => freq[s]);
    for (let attempt = 0; attempt < 40 && Math.max(...lens) > maxBits; attempt++) {
      for (let i = 0; i < m; i++) work[i] = (work[i] >> 1) + 1;
      // rebuild tree with work frequencies
      const w2 = new Float64Array(2 * m);
      const p2 = new Int32Array(2 * m).fill(-1);
      const al2 = new Uint8Array(2 * m).fill(1, 0, m);
      for (let i = 0; i < m; i++) w2[i] = work[i];
      let nn = m;
      for (let iter = 0; iter < m - 1; iter++) {
        let a = -1, b = -1;
        for (let i = 0; i < nn; i++) {
          if (!al2[i]) continue;
          if (a === -1 || w2[i] < w2[a]) { b = a; a = i; }
          else if (b === -1 || w2[i] < w2[b]) b = i;
        }
        const p = nn++;
        w2[p] = w2[a] + w2[b];
        p2[a] = p; p2[b] = p;
        al2[a] = 0; al2[b] = 0; al2[p] = 1;
      }
      lens = Array.from({ length: m }, (_, i) => { let d = 0, x = i; while (p2[x] !== -1) { d++; x = p2[x]; } return d; });
    }
  }
  // Reassign: sort lengths ascending, symbols by freq descending.
  const sortedLens = [...lens].sort((a, b) => a - b);
  const orderDesc = [...used.keys()].sort((x, y) => freq[used[y]] - freq[used[x]]);
  for (let i = 0; i < m; i++) lengths[used[orderDesc[i]]] = sortedLens[i];
  return lengths;
}

/** Canonical codes from lengths: returns {codes:Uint32Array, lengths} */
export function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

// ---------- Bit writer (LSB first) ----------
export class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; this.bitCount = 0; }
  write(value, len) {
    if (len === 0) return;
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    this.bitCount += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeCode(code, len) { this.write(reverseBits(code, len), len); }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  finish() { this.align(); return Uint8Array.from(this.bytes); }
}

// ---------- Match finding ----------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
function hash3(buf, i) {
  const v = (buf[i] << 16) ^ (buf[i + 1] << 8) ^ buf[i + 2];
  return ((v * 2654435761) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

export class Matcher {
  /** buf: full window (history + segment). Positions are absolute in buf. */
  constructor(buf) {
    this.buf = buf;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(buf.length).fill(-1);
    this.inserted = 0; // next position to insert
  }
  ensureInserted(upto) {
    // insert positions [inserted, upto) (exclusive of upto)
    const buf = this.buf, n = buf.length;
    let i = this.inserted;
    const stop = Math.min(upto, n - 2);
    for (; i < stop; i++) {
      const h = hash3(buf, i);
      this.prev[i] = this.head[h];
      this.head[h] = i;
    }
    this.inserted = Math.max(this.inserted, i);
    if (upto > this.inserted) this.inserted = Math.min(upto, n);
  }
  /** Longest match at position i (i must not be inserted yet as its own candidate; positions < i inserted). Returns [len, dist]. */
  longest(i, maxChain) {
    const buf = this.buf, n = buf.length;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3 || i === 0) return [0, 0];
    this.ensureInserted(i);
    let cand = this.head[hash3(buf, i)];
    // When the matcher is reused after later positions were inserted (the DP
    // pass), the chain can contain i itself or newer positions: skip them.
    while (cand >= i) cand = this.prev[cand];
    let bestLen = 0, bestDist = 0;
    let chain = maxChain;
    while (cand !== -1 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      // quick reject: byte at bestLen must match
      if (bestLen === 0 || buf[cand + bestLen] === buf[i + bestLen]) {
        let len = 0;
        while (len + 4 <= maxLen && buf[cand + len] === buf[i + len] && buf[cand + len + 1] === buf[i + len + 1] && buf[cand + len + 2] === buf[i + len + 2] && buf[cand + len + 3] === buf[i + len + 3]) len += 4;
        while (len < maxLen && buf[cand + len] === buf[i + len]) len++;
        if (len >= 3 && len > bestLen) {
          bestLen = len; bestDist = dist;
          if (len >= maxLen) break;
          if (len >= 128) chain = Math.min(chain, 4);
          else if (len >= 32) chain = Math.min(chain, 16);
        }
      }
      cand = this.prev[cand];
    }
    return [bestLen >= 3 ? bestLen : 0, bestDist];
  }
  /** Match length of buf[i..] against buf[cand..], capped at 258. */
  matchLenAt(i, cand) {
    const buf = this.buf, n = buf.length;
    const maxLen = Math.min(258, n - i);
    let len = 0;
    while (len + 4 <= maxLen && buf[cand + len] === buf[i + len] && buf[cand + len + 1] === buf[i + len + 1] && buf[cand + len + 2] === buf[i + len + 2] && buf[cand + len + 3] === buf[i + len + 3]) len += 4;
    while (len < maxLen && buf[cand + len] === buf[i + len]) len++;
    return len;
  }
  /** Cheap probe: does a match of at least `needed` bytes start at i? Compares are capped, chain is short. */
  probe(i, needed = 10, chain = 6) {
    const buf = this.buf, n = buf.length;
    if (i === 0 || i + needed > n) return 0;
    this.ensureInserted(i);
    let cand = this.head[hash3(buf, i)];
    while (cand >= i) cand = this.prev[cand];
    while (cand !== -1 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      let len = 0;
      while (len < needed && buf[cand + len] === buf[i + len]) len++;
      if (len >= needed) return len;
      cand = this.prev[cand];
    }
    return 0;
  }
  /**
   * Pareto-optimal matches at i: a list of [len, dist] with len descending
   * and dist strictly ascending as len shrinks (a shorter match is kept only
   * when its distance is smaller than every longer match's). At most `cap`
   * entries, always including the longest match.
   */
  longestMulti(i, maxChain, cap = 6) {
    const buf = this.buf, n = buf.length;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3 || i === 0) return [];
    this.ensureInserted(i);
    let cand = this.head[hash3(buf, i)];
    while (cand >= i) cand = this.prev[cand];
    const found = [];
    let chain = maxChain;
    let bestLen = 0;
    while (cand !== -1 && chain-- > 0) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen === 0 || buf[cand + bestLen] === buf[i + bestLen]) {
        let len = 0;
        while (len + 4 <= maxLen && buf[cand + len] === buf[i + len] && buf[cand + len + 1] === buf[i + len + 1] && buf[cand + len + 2] === buf[i + len + 2] && buf[cand + len + 3] === buf[i + len + 3]) len += 4;
        while (len < maxLen && buf[cand + len] === buf[i + len]) len++;
        if (len >= 3) {
          found.push([len, dist]);
          if (len > bestLen) {
            bestLen = len;
            if (len >= maxLen) break;
            if (len >= 128) chain = Math.min(chain, 8);
            else if (len >= 32) chain = Math.min(chain, 32);
          }
        }
      }
      cand = this.prev[cand];
    }
    if (found.length === 0) return [];
    found.sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    const out = [];
    let minDist = Infinity;
    for (const [len, dist] of found) {
      if (dist < minDist) { out.push([len, dist]); minDist = dist; if (out.length >= cap) break; }
    }
    return out;
  }
}

// ---------- Token encoding ----------
const FIXED_LIT = (() => { const a = new Int32Array(288); for (let i = 0; i < 288; i++) a[i] = i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8; return a; })();
const FIXED_DIST = new Int32Array(32).fill(5);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Encode a token list ([byte] literal | [len,dist] match as negative marker) — tokens are objects in arrays: lits in Uint8 path. We use parallel arrays: kind(0 lit,1 match), a=byte or len, b=dist. */
export function encodeBlock(tokens, litFreq, distFreq, bw, isFinal, forceMode) {
  // tokens: {kinds:Uint8Array, a:Int32Array, b:Int32Array, count}
  const { kinds, a, b, count } = tokens;
  // dynamic lengths
  const litLen = huffmanLengths(litFreq, 15);
  const distFreq2 = Int32Array.from(distFreq);
  // ensure at least two dist symbols have codes when any match exists, and 256 always coded
  const dynLitCodes = canonicalCodes(litLen);
  const distLen = huffmanLengths(distFreq2, 15);
  // An incomplete distance code (0 or 1 symbols) can be rejected by strict
  // inflaters; pad to a complete 1-bit pair when fewer than two are used.
  {
    let nz = 0, last = -1;
    for (let i = 0; i < 30; i++) if (distLen[i] > 0) { nz++; last = i; }
    if (nz === 0) { distLen[0] = 1; distLen[1] = 1; }
    else if (nz === 1) { distLen[last] = 1; distLen[last === 0 ? 1 : 0] = 1; }
  }
  const dynDistCodes = canonicalCodes(distLen);
  // estimate sizes: dynamic header bits (approx via exact header encode into a scratch writer) + body
  const dynSize = estimateBlockBits(kinds, a, b, count, litLen, distLen, true, bwScratch);
  const fixSize = estimateBlockBits(kinds, a, b, count, FIXED_LIT, FIXED_DIST, false, null);
  const useDyn = forceMode === 'dyn' ? true : forceMode === 'fix' ? false : dynSize <= fixSize;
  const useLitLen = useDyn ? litLen : FIXED_LIT;
  const useDistLen = useDyn ? distLen : FIXED_DIST;
  const litCodes = useDyn ? dynLitCodes : canonicalCodes(FIXED_LIT);
  const distCodes = useDyn ? dynDistCodes : canonicalCodes(FIXED_DIST);
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(useDyn ? 2 : 1, 2);
  if (useDyn) writeDynamicHeader(bw, litLen, distLen);
  for (let t = 0; t < count; t++) {
    if (kinds[t] === 0) {
      const s = a[t];
      bw.writeCode(litCodes[s], useLitLen[s]);
    } else {
      const len = a[t], dist = b[t];
      const ls = lenSymOf(len);
      const sym = 257 + ls;
      bw.writeCode(litCodes[sym], useLitLen[sym]);
      if (LEN_EXTRA[ls] > 0) bw.write(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymOf(dist);
      bw.writeCode(distCodes[ds], useDistLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeCode(litCodes[256], useLitLen[256]);
  return bw;
}

const bwScratch = { bits: 0 };

export function bodyBits(kinds, a, b, count, litLen, distLen) {
  let bits = 0;
  for (let t = 0; t < count; t++) {
    if (kinds[t] === 0) bits += litLen[a[t]];
    else {
      const ls = lenSymOf(a[t]);
      bits += litLen[257 + ls] + LEN_EXTRA[ls] + distLen[distSymOf(b[t])] + DIST_EXTRA[distSymOf(b[t])];
    }
  }
  bits += litLen[256];
  return bits;
}

function estimateBlockBits(kinds, a, b, count, litLen, distLen, dynamic, _scratch) {
  let bits = 3 + bodyBits(kinds, a, b, count, litLen, distLen);
  if (dynamic) bits += dynamicHeaderBits(litLen, distLen);
  return bits;
}

/** RLE-encode lit+dist lengths; returns the CL symbol sequence [{sym, extra, extraBits}] and CL freq. */
function rleLengths(litLen, distLen) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 3) {
        if (r >= 11) { const take = Math.min(r, 138); seq.push({ sym: 18, extra: take - 11, extraBits: 7 }); r -= take; }
        else { seq.push({ sym: 17, extra: r - 3, extraBits: 3 }); r = 0; }
      }
      while (r > 0) { seq.push({ sym: 0, extra: 0, extraBits: 0 }); r--; }
    } else {
      seq.push({ sym: v, extra: 0, extraBits: 0 });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push({ sym: 16, extra: take - 3, extraBits: 2 }); r -= take; }
      while (r > 0) { seq.push({ sym: v, extra: 0, extraBits: 0 }); r--; }
    }
    i += run;
  }
  return { hlit, hdist, seq };
}

function clLengthsFor(seq) {
  const clFreq = new Int32Array(19);
  for (const s of seq) clFreq[s.sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let nz = 0;
  for (let i = 0; i < 19; i++) if (clLen[i] > 0) nz++;
  if (nz === 1) { // keep the code-length code complete: exactly two 1-bit codes
    const s = clLen.findIndex((l) => l > 0);
    clLen[s === 0 ? 1 : 0] = 1;
  }
  return clLen;
}

export function dynamicHeaderBits(litLen, distLen) {
  const { seq } = rleLengths(litLen, distLen);
  const clLen = clLengthsFor(seq);
  let bits = 5 + 5 + 4;
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bits += hclen * 3;
  for (const s of seq) bits += clLen[s.sym] + s.extraBits;
  return bits;
}

function writeDynamicHeader(bw, litLen, distLen) {
  const { hlit, hdist, seq } = rleLengths(litLen, distLen);
  const clLen = clLengthsFor(seq);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.write(clLen[CL_ORDER[i]], 3);
  for (const s of seq) {
    bw.writeCode(clCodes[s.sym], clLen[s.sym]);
    if (s.extraBits > 0) bw.write(s.extra, s.extraBits);
  }
}
