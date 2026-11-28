// Candidate-position optimal parse: the production parse used by main.ts.
//
// A full per-position shortest-path parse (dp2.mjs) is too slow in plain JS
// for multi-megabyte images inside the contest's 60-second wall, so this
// variant runs the same iterated optimal parse over a sparse position set:
//   - the greedy/lazy parse's token boundaries (+1/+2 shifts), plus
//   - interior points of long greedy matches where a row-stride match of
//     length >= 12 starts (alignment points the greedy parse skipped).
// Match options at each candidate come from the hash-chain matcher (run in
// ascending order so insertion stays linear), explicit row-stride
// candidates, and a "continuation" option propagated from the previous
// candidate's longest match (the sublen idea). Costs are integer Huffman
// lengths under the current parse's frequencies, iterated; the greedy parse
// is the floor every round must beat, scored by true encoded size.
import { LEN_BASE, LEN_EXTRA, DIST_EXTRA, lenSymOf, distSymOf, huffmanLengths, encodeBlock, Matcher, BitWriter, bodyBits, dynamicHeaderBits } from './dp.mjs';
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

function modelCosts(litFreq, distFreq, litCost, distCost) {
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

export function parseSegmentTokens(buf, start, end, opts) {
  const { maxChain = 256, iterations = 6, rowSize = 0 } = opts || {};
  const matcher = new Matcher(buf);
  // --- greedy/lazy parse: boundaries + tokens + match list ---
  const candSet = new Set([start, end]);
  const greedyRev = [];
  const greedyMatches = [];
  let i = start;
  const matchCache = new Map();
  const getMatch = (p) => {
    if (!matchCache.has(p)) matchCache.set(p, matcher.longest(p, maxChain));
    return matchCache.get(p);
  };
  while (i < end) {
    const [len, dist] = getMatch(i);
    if (len >= 3) {
      if (i + 1 < end) {
        const [len2] = getMatch(i + 1);
        if (len2 > len) { candSet.add(i + 1); greedyRev.push({ kind: 0, a: buf[i], b: 0 }); i += 1; continue; }
      }
      candSet.add(i + 1);
      if (i + 2 < end) candSet.add(i + 2);
      candSet.add(Math.min(i + len, end));
      greedyMatches.push([i, len, dist]);
      greedyRev.push({ kind: 1, a: len, b: dist });
      i += len;
    } else {
      greedyRev.push({ kind: 0, a: buf[i], b: 0 });
      i += 1;
      candSet.add(i);
    }
  }
  // --- interior alignment points inside long greedy matches ---
  if (rowSize > 0) {
    for (const [s, len] of greedyMatches) {
      if (len < 32) continue;
      for (let off = 16; off < len; off += 16) {
        const p = s + off;
        if (p - rowSize >= 0 && matcher.matchLenAt(p, p - rowSize) >= 12) candSet.add(p);
      }
    }
  }
  const cand = [...candSet].filter((x) => x >= start && x <= end).sort((x, y) => x - y);
  const K = cand.length;
  // --- match options per candidate (ascending; fresh matcher for the DP) ---
  const SLOTS = 4;
  const optLen = new Int32Array(K * SLOTS), optDist = new Int32Array(K * SLOTS);
  const optDS = new Int32Array(K * SLOTS), optLS = new Int32Array(K * SLOTS);
  const dpMatcher = new Matcher(buf);
  const rowDists = [];
  if (rowSize > 0 && rowSize <= 32768) { rowDists.push(rowSize); if (rowSize * 2 <= 32768) rowDists.push(rowSize * 2); }
  let carryLen = 0, carryDist = 0, carryFrom = -1;
  for (let k = 0; k < K; k++) {
    const p = cand[k];
    if (p >= end) continue;
    const pool = dpMatcher.longestMulti(p, maxChain, 3);
    for (const rd of rowDists) {
      const c = p - rd;
      if (c < 0) continue;
      // cheap gate: only full-compare when the first 4 bytes agree
      if (buf[c] === buf[p] && buf[c + 1] === buf[p + 1] && buf[c + 2] === buf[p + 2] && buf[c + 3] === buf[p + 3]) {
        const len = dpMatcher.matchLenAt(p, c);
        if (len >= 3) pool.push([len, rd]);
      }
    }
    if (carryLen > 0 && carryFrom >= 0) {
      const rem = carryLen - (p - carryFrom);
      if (rem >= 3) pool.push([rem, carryDist]);
    }
    pool.sort((x, y) => y[0] - x[0] || x[1] - y[1]);
    let minDist = Infinity, slot = 0;
    for (const [len, dist] of pool) {
      if (dist < minDist) {
        optLen[k * SLOTS + slot] = len;
        optDist[k * SLOTS + slot] = dist;
        optDS[k * SLOTS + slot] = distSymOf(dist);
        optLS[k * SLOTS + slot] = lenSymOf(len);
        minDist = dist;
        slot++;
        if (slot >= SLOTS) break;
      }
    }
    if (optLen[k * SLOTS] >= 3) { carryLen = optLen[k * SLOTS]; carryDist = optDist[k * SLOTS]; carryFrom = p; }
  }
  // --- greedy tokens as the floor ---
  const gCount = greedyRev.length;
  const gKinds = new Uint8Array(gCount), gA = new Int32Array(gCount), gB = new Int32Array(gCount);
  greedyRev.forEach((t, ix) => { gKinds[ix] = t.kind; gA[ix] = t.a; gB[ix] = t.b; });
  const greedyTokens = { kinds: gKinds, a: gA, b: gB, count: gCount };
  let bestEval = evaluateTokens(greedyTokens);
  let best = greedyTokens;
  // --- iterated shortest-path parse over candidates ---
  const litCost = new Float64Array(288), distCost = new Float64Array(30);
  {
    const lf = new Int32Array(288), df = new Int32Array(32);
    freqFromTokens(greedyTokens, lf, df);
    modelCosts(lf, df, litCost, distCost);
  }
  const litPrefix = new Float64Array(end - start + 1);
  const dp = new Float64Array(K);
  const prevK = new Int32Array(K);
  const prevKind = new Uint8Array(K);
  const prevLen = new Int32Array(K);
  const prevDist = new Int32Array(K);
  let stale = 0;
  for (let it = 0; it < iterations; it++) {
    for (let x = start; x < end; x++) litPrefix[x - start + 1] = litPrefix[x - start] + litCost[buf[x]];
    const litRunCost = (from, to) => litPrefix[to - start] - litPrefix[from - start];
    dp.fill(Infinity); prevK.fill(-1);
    dp[0] = 0;
    for (let k = 0; k < K; k++) {
      if (!isFinite(dp[k])) continue;
      const p = cand[k];
      if (p >= end) break;
      if (k + 1 < K) {
        const q = cand[k + 1];
        const c = dp[k] + litRunCost(p, q);
        if (c < dp[k + 1]) { dp[k + 1] = c; prevK[k + 1] = k; prevKind[k + 1] = 0; }
      }
      for (let oi = 0; oi < SLOTS; oi++) {
        const L = optLen[k * SLOTS + oi], D = optDist[k * SLOTS + oi];
        if (L < 3) continue;
        const dcost = distCost[optDS[k * SLOTS + oi]] + DIST_EXTRA[optDS[k * SLOTS + oi]];
        const tryLen = (len) => {
          if (len < 3 || p + len > end) return;
          const ls = lenSymOf(len);
          const target = p + len;
          let lo = k + 1, hi = K - 1, ans = K - 1;
          while (lo <= hi) { const mid = (lo + hi) >> 1; if (cand[mid] >= target) { ans = mid; hi = mid - 1; } else lo = mid + 1; }
          const q = cand[ans];
          const c = dp[k] + litCost[257 + ls] + LEN_EXTRA[ls] + dcost + litRunCost(target, q);
          if (c < dp[ans]) { dp[ans] = c; prevK[ans] = k; prevKind[ans] = 1; prevLen[ans] = len; prevDist[ans] = D; }
        };
        if (oi === 0) {
          for (let ci = 0; ci < CLASS_MAX.length; ci++) { const cm = CLASS_MAX[ci]; if (cm >= 3 && cm <= L) tryLen(cm); }
          if (CLASS_MAX[CLASS_MAX.length - 1] !== L) tryLen(L);
        } else tryLen(L);
      }
    }
    // reconstruct
    if (!isFinite(dp[K - 1])) break;
    const rev = [];
    let k = K - 1;
    let ok = true;
    while (k > 0) {
      const pk = prevK[k];
      if (pk < 0) { ok = false; break; }
      if (prevKind[k] === 1) {
        const p = cand[pk], L = prevLen[k], q = cand[k];
        for (let x = q - 1; x >= p + L; x--) rev.push({ kind: 0, a: buf[x], b: 0 });
        rev.push({ kind: 1, a: L, b: prevDist[k] });
      } else {
        const p = cand[pk], q = cand[k];
        for (let x = q - 1; x >= p; x--) rev.push({ kind: 0, a: buf[x], b: 0 });
      }
      k = pk;
    }
    if (!ok) break;
    rev.reverse();
    const count = rev.length;
    const kinds = new Uint8Array(count), a = new Int32Array(count), b = new Int32Array(count);
    rev.forEach((t, ix) => { kinds[ix] = t.kind; a[ix] = t.a; b[ix] = t.b; });
    const tokens = { kinds, a, b, count };
    const ev = evaluateTokens(tokens);
    if (ev.bits < bestEval.bits) { bestEval = ev; best = tokens; stale = 0; } else stale++;
    if (stale >= 2) break;
    modelCosts(ev.litFreq, ev.distFreq, litCost, distCost);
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
