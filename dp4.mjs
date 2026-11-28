// Optimal-parse deflate, fast variant: Astra's round-1 prototype of dp2.mjs
// (cached-interval matcher, length-indexed class bounds, integer DP costs),
// adopted after verifying byte-identical output against dp2 on the practice
// corpus and the fuzz matrix. Same parse decisions, ~2x faster.
import { CachedMatcher } from './cached-matcher.mjs';
import { LEN_BASE, LEN_EXTRA, DIST_EXTRA, lenSymOf, distSymOf, huffmanLengths, encodeBlock, BitWriter, bodyBits, dynamicHeaderBits } from './dp.mjs';
import { zlibFromRawParts } from './deflate.mjs';

function freqFromTokens(tokens, litFreq, distFreq) {
  litFreq.fill(0); distFreq.fill(0);
  const { kinds, a, b, count } = tokens;
  for (let t = 0; t < count; t++) {
    if (kinds[t] === 0) litFreq[a[t]]++;
    else { litFreq[257 + lenSymOf(a[t])]++; distFreq[distSymOf(b[t])]++; }
  }
  litFreq[256]++;
}

function entropyCosts(litFreq, distFreq, litCost, distCost) {
  // The cost model is the integer Huffman code length each symbol would get
  // under the current frequencies (the classic optimal-parse pricing, as in
  // zopfli): a literal can never cost less than 1 bit, which entropy pricing
  // gets wrong on skewed data (a dominant byte's -log2 p approaches 0, so
  // matches look needlessly expensive and the parse degenerates to literals).
  // Symbols unused so far are priced at the maximum length: usable, but dear.
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
  for (let i = 0; i < 30; i++) distCost[i] = distLen[i] > 0 ? distLen[i] : 15;
}

function evaluateTokens(tokens) {
  const litFreq = new Int32Array(288), distFreq = new Int32Array(32);
  freqFromTokens(tokens, litFreq, distFreq);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  const bits = 3 + bodyBits(tokens.kinds, tokens.a, tokens.b, tokens.count, litLen, distLen) + dynamicHeaderBits(litLen, distLen);
  return { bits, litFreq, distFreq };
}

const CLASS_MAX = LEN_BASE.map((base, i) => (i === 27 ? 257 : i === 28 ? 258 : base + (1 << LEN_EXTRA[i]) - 1));
const CLASS_SYM = CLASS_MAX.map((L) => lenSymOf(L));
const CLASS_COUNT = Uint8Array.from({ length: 259 }, (_, length) => {
  let count = 0;
  while (count < CLASS_MAX.length && CLASS_MAX[count] <= length) count++;
  return count;
});

/**
 * Full optimal parse of buf[start..end). buf may include history before
 * start (matches can point into it). Returns {tokens, litFreq, distFreq}.
 */
export function parseSegmentTokens(buf, start, end, opts) {
  const { maxChain = 256, rowSize = 0 } = opts || {};
  const iterations = Math.max(1, (opts && opts.iterations) ?? 6);
  const N = end - start;
  const matcher = new CachedMatcher(buf);
  // Match options per position (4 slots): pareto matches from the hash chain
  // merged with explicit vertical (row-stride) candidates, plus the carried
  // option. The row-stride candidates matter: in screenshot data the best
  // match is often exactly one filtered row back, but the hash chain, ordered
  // by recency, may hold hundreds of nearer same-triple positions and never
  // reach it within the chain limit.
  const SLOTS = 4;
  const optLen = new Int32Array(buf.length * SLOTS);
  const optDist = new Int32Array(buf.length * SLOTS);
  const rowDists = [];
  if (rowSize > 0 && rowSize <= 32768) { rowDists.push(rowSize); if (rowSize * 2 <= 32768) rowDists.push(rowSize * 2); }
  for (let p = start; p < end; p++) {
    const pool = matcher.longestMulti(p, maxChain, 3);
    for (const rd of rowDists) {
      const cand = p - rd;
      if (cand < 0) continue;
      const len = matcher.matchLenAt(p, cand);
      if (len >= 3) pool.push([len, rd]);
    }
    pool.sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    let minDist = Infinity, slot = 0;
    for (const [len, dist] of pool) {
      if (dist < minDist) {
        optLen[p * SLOTS + slot] = len;
        optDist[p * SLOTS + slot] = dist;
        minDist = dist;
        slot++;
        if (slot >= SLOTS - 1) break;
      }
    }
    if (p > start) {
      const prevLen = optLen[(p - 1) * SLOTS], prevDist = optDist[(p - 1) * SLOTS];
      if (prevLen > 3) { optLen[p * SLOTS + SLOTS - 1] = prevLen - 1; optDist[p * SLOTS + SLOTS - 1] = prevDist; }
    }
  }
  // Per-slot dist/length symbols are iteration-invariant: compute them once.
  const optDS = new Int32Array(buf.length * SLOTS);
  const optLS = new Int32Array(buf.length * SLOTS);
  for (let p = start; p < end; p++) {
    for (let oi = 0; oi < SLOTS; oi++) {
      const L = optLen[p * SLOTS + oi], D = optDist[p * SLOTS + oi];
      if (L >= 3 && D > 0) { optDS[p * SLOTS + oi] = distSymOf(D); optLS[p * SLOTS + oi] = lenSymOf(L); }
    }
  }
  const dp = new Int32Array(N + 1);
  const unreachable = 0x7fffffff;
  const matchCost = new Int32Array(29), distanceCost = new Int32Array(30);
  const choice = new Int8Array(N + 1); // 0 literal, 1 match (at end position)
  const chLen = new Int32Array(N + 1);
  const chDist = new Int32Array(N + 1);
  const litCost = new Float64Array(288), distCost = new Float64Array(30);
  // Seed the cost model from byte frequencies (+ uniform match priors).
  const lf0 = new Int32Array(288), df0 = new Int32Array(32);
  for (let i = start; i < end; i++) lf0[buf[i]]++;
  lf0[256] = 1;
  for (let i = 0; i < 30; i++) df0[i] = 8;
  entropyCosts(lf0, df0, litCost, distCost);
  let best = null, bestEval = null, stale = 0;
  const litFreq = new Int32Array(288), distFreq = new Int32Array(32);
  for (let it = 0; it < iterations; it++) {
    for (let ls = 0; ls < 29; ls++) matchCost[ls] = litCost[257 + ls] + LEN_EXTRA[ls];
    for (let ds = 0; ds < 30; ds++) distanceCost[ds] = distCost[ds] + DIST_EXTRA[ds];
    dp.fill(unreachable); dp[0] = 0;
    for (let k = 0; k < N; k++) {
      const base = dp[k];
      const p = start + k;
      const c1 = base + litCost[buf[p]];
      if (c1 < dp[k + 1]) { dp[k + 1] = c1; choice[k + 1] = 0; }
      for (let oi = 0; oi < 4; oi++) {
        const L = optLen[p * 4 + oi], D = optDist[p * 4 + oi];
        if (L < 3) continue;
        const ds = optDS[p * 4 + oi];
        const matchBase = base + distanceCost[ds];
        if (oi === 0) {
          for (let ci = 0; ci < CLASS_COUNT[L]; ci++) {
            const cm = CLASS_MAX[ci];
            const c = matchBase + matchCost[CLASS_SYM[ci]];
            if (c < dp[k + cm]) { dp[k + cm] = c; choice[k + cm] = 1; chLen[k + cm] = cm; chDist[k + cm] = D; }
          }
          if (CLASS_MAX[CLASS_MAX.length - 1] !== L && k + L <= N) {
            const ls = optLS[p * 4 + oi];
            const c = matchBase + matchCost[ls];
            if (c < dp[k + L]) { dp[k + L] = c; choice[k + L] = 1; chLen[k + L] = L; chDist[k + L] = D; }
          }
        } else {
          if (k + L > N) continue;
          const ls = optLS[p * 4 + oi];
          const c = matchBase + matchCost[ls];
          if (c < dp[k + L]) { dp[k + L] = c; choice[k + L] = 1; chLen[k + L] = L; chDist[k + L] = D; }
        }
      }
    }
    // reconstruct
    const rev = [];
    let k = N;
    while (k > 0) {
      if (choice[k] === 1) { rev.push(1, chLen[k], chDist[k]); k -= chLen[k]; }
      else { rev.push(0, buf[start + k - 1], 0); k -= 1; }
    }
    const count = rev.length / 3;
    const kinds = new Uint8Array(count), a = new Int32Array(count), b = new Int32Array(count);
    for (let t = 0; t < count; t++) {
      const src = (count - 1 - t) * 3;
      kinds[t] = rev[src]; a[t] = rev[src + 1]; b[t] = rev[src + 2];
    }
    const tokens = { kinds, a, b, count };
    const ev = evaluateTokens(tokens);
    if (!bestEval || ev.bits < bestEval.bits) { bestEval = ev; best = tokens; stale = 0; }
    else stale++;
    if (stale >= 2) break;
    freqFromTokens(tokens, litFreq, distFreq);
    entropyCosts(litFreq, distFreq, litCost, distCost);
  }
  return { tokens: best, litFreq: bestEval.litFreq, distFreq: bestEval.distFreq };
}

export function encodeSegment(buf, start, end, isFinal, opts) {
  const { tokens, litFreq, distFreq } = parseSegmentTokens(buf, start, end, opts);
  const bw = new BitWriter();
  encodeBlock(tokens, litFreq, distFreq, bw, isFinal);
  if (!isFinal) {
    bw.write(0, 1);
    bw.write(0, 2);
    bw.align();
    bw.bytes.push(0, 0, 0xff, 0xff);
  }
  return bw.finish();
}

export function deflateDP(data, cuts, opts) {
  const bounds = [0, ...cuts, data.length];
  const parts = [];
  for (let s = 0; s + 1 < bounds.length; s++) {
    const segStart = bounds[s], segEnd = bounds[s + 1];
    const histStart = Math.max(0, segStart - 32768);
    const buf = data.subarray(histStart, segEnd);
    const raw = encodeSegment(buf, segStart - histStart, segEnd - histStart, s + 2 === bounds.length, opts);
    if (!raw) return null;
    parts.push(raw);
  }
  return zlibFromRawParts(parts, data);
}
