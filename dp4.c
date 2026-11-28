// Faithful C port of entry/dp4.mjs + cached-matcher.mjs + the encoder parts
// of entry/dp.mjs, for the WASM trial. The goal is byte-identical deflate
// output to the JS pipeline, only faster. Every tie-break, scan order and
// cost rule mirrors the JS source; see notes in the lab notebook.
//
// ABI: the window (history + segment) is written by JS at IN_OFF. seg()
// encodes buf[start..end) as one deflate block (plus the sync-flush trailer
// when not final) into OUT_OFF and returns its byte length, or -1 on error.

typedef unsigned char u8;
typedef signed char i8;
typedef unsigned int u32;
typedef int i32;
typedef long long i64;

// IO and arena live in dedicated static arrays: linear-memory address 0 is
// where the linker puts the module's own static data, so raw fixed offsets
// would collide with the tables and scratch state.
static u8 in_buf[524288];
static u8 out_buf[524288];
static u8 arena_buf[50331648]; // 48 MiB

static u8 *mem(void) { return (u8 *)0; }

// ---- tiny libc replacements (nostdlib) ----
void *memset(void *dst, int v, unsigned long n) {
  u8 *d = (u8 *)dst;
  for (unsigned long i = 0; i < n; i++) d[i] = (u8)v;
  return dst;
}
void *memcpy(void *dst, const void *src, unsigned long n) {
  u8 *d = (u8 *)dst; const u8 *s = (const u8 *)src;
  for (unsigned long i = 0; i < n; i++) d[i] = s[i];
  return dst;
}

// ---- arena (bump allocator, reset per seg call) ----
static u32 arena_top;
static void *arena(unsigned long bytes) {
  arena_top = (arena_top + 15u) & ~15u;
  void *p = arena_buf + arena_top;
  arena_top += (u32)bytes;
  return p;
}
static i32 *arena_i32(unsigned long count) { return (i32 *)arena(count * 4); }

// ---- deflate tables ----
static const i32 LEN_BASE[29] = {3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258};
static const i32 LEN_EXTRA[29] = {0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0};
static const i32 DIST_BASE[30] = {1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577};
static const i32 DIST_EXTRA[30] = {0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13};
static const i32 CL_ORDER[19] = {16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15};

static i32 lenSymOf(i32 len) {
  if (len == 258) return 28;
  i32 lo = 0, hi = 27;
  while (lo < hi) { i32 mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
static i32 distSymOf(i32 dist) {
  i32 lo = 0, hi = 29;
  while (lo < hi) { i32 mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

// CLASS_MAX with the 257/258 fix (class 27 ends at 257, class 28 at 258).
static i32 CLASS_MAX[29];
static i32 CLASS_SYM[29];
static u8 CLASS_COUNT[259];
static void initClasses(void) {
  for (i32 i = 0; i < 29; i++) {
    CLASS_MAX[i] = (i == 27) ? 257 : (i == 28) ? 258 : LEN_BASE[i] + (1 << LEN_EXTRA[i]) - 1;
    CLASS_SYM[i] = lenSymOf(CLASS_MAX[i]);
  }
  for (i32 L = 0; L < 259; L++) {
    i32 c = 0;
    while (c < 29 && CLASS_MAX[c] <= L) c++;
    CLASS_COUNT[L] = (u8)c;
  }
}

// ---- Huffman lengths (port of dp.mjs huffmanLengths) ----
// freq: n ints. out: n ints. Scratch arrays are file-scope statics sized for
// n <= 288 (plus tree nodes <= 2*288).
static double h_weight[576];
static i32 h_depth[576];
static i32 h_parent[576];
static u8 h_alive[576];
static i32 h_used[288];
static i32 h_lens[288];
static i32 h_work[288];
static i32 h_sortedLens[288];
static i32 h_order[288];

static void huffmanLengths(const i32 *freq, i32 n, i32 maxBits, i32 *lengths) {
  for (i32 i = 0; i < n; i++) lengths[i] = 0;
  i32 m = 0;
  for (i32 i = 0; i < n; i++) if (freq[i] > 0) h_used[m++] = i;
  if (m == 0) return;
  if (m == 1) { lengths[h_used[0]] = 1; return; }
  // Build tree with the JS O(m^2) smallest-two selection (same tie order).
  // The JS builds fresh arrays per call; the C statics must be cleared over
  // the whole node range, or a stale parent pointer makes the depth walk
  // cycle forever.
  for (i32 i = 0; i < 2 * m; i++) { h_parent[i] = -1; h_alive[i] = 0; }
  for (i32 i = 0; i < m; i++) { h_weight[i] = (double)freq[h_used[i]]; h_alive[i] = 1; }
  i32 nodes = m;
  for (i32 iter = 0; iter < m - 1; iter++) {
    i32 a = -1, b = -1;
    for (i32 i = 0; i < nodes; i++) {
      if (!h_alive[i]) continue;
      if (a == -1 || h_weight[i] < h_weight[a]) { b = a; a = i; }
      else if (b == -1 || h_weight[i] < h_weight[b]) b = i;
    }
    i32 p = nodes++;
    h_weight[p] = h_weight[a] + h_weight[b];
    h_parent[a] = p; h_parent[b] = p;
    h_alive[a] = 0; h_alive[b] = 0; h_alive[p] = 1;
  }
  i32 maxd = 0;
  for (i32 i = 0; i < m; i++) {
    i32 d = 0, x = i;
    while (h_parent[x] != -1) { d++; x = h_parent[x]; }
    h_depth[i] = d; h_lens[i] = d;
    if (d > maxd) maxd = d;
  }
  if (maxd > maxBits) {
    for (i32 i = 0; i < m; i++) h_work[i] = freq[h_used[i]];
    for (i32 attempt = 0; attempt < 40 && maxd > maxBits; attempt++) {
      for (i32 i = 0; i < m; i++) h_work[i] = (h_work[i] >> 1) + 1;
      // rebuild with work frequencies (fresh local state, as in JS)
      for (i32 i = 0; i < 2 * m; i++) { h_parent[i] = -1; h_alive[i] = 0; }
      for (i32 i = 0; i < m; i++) { h_weight[i] = (double)h_work[i]; h_alive[i] = 1; }
      i32 nn = m;
      for (i32 iter = 0; iter < m - 1; iter++) {
        i32 a = -1, b = -1;
        for (i32 i = 0; i < nn; i++) {
          if (!h_alive[i]) continue;
          if (a == -1 || h_weight[i] < h_weight[a]) { b = a; a = i; }
          else if (b == -1 || h_weight[i] < h_weight[b]) b = i;
        }
        i32 p = nn++;
        h_weight[p] = h_weight[a] + h_weight[b];
        h_parent[a] = p; h_parent[b] = p;
        h_alive[a] = 0; h_alive[b] = 0; h_alive[p] = 1;
      }
      maxd = 0;
      for (i32 i = 0; i < m; i++) {
        i32 d = 0, x = i;
        while (h_parent[x] != -1) { d++; x = h_parent[x]; }
        h_lens[i] = d;
        if (d > maxd) maxd = d;
      }
    }
  }
  // sortedLens ascending (insertion sort; values are small ints)
  for (i32 i = 0; i < m; i++) h_sortedLens[i] = h_lens[i];
  for (i32 i = 1; i < m; i++) {
    i32 v = h_sortedLens[i], j = i - 1;
    while (j >= 0 && h_sortedLens[j] > v) { h_sortedLens[j + 1] = h_sortedLens[j]; j--; }
    h_sortedLens[j + 1] = v;
  }
  // orderDesc: indices sorted by freq descending, stable (JS sort is stable)
  for (i32 i = 0; i < m; i++) h_order[i] = i;
  for (i32 i = 1; i < m; i++) {
    i32 v = h_order[i], j = i - 1;
    while (j >= 0 && freq[h_used[h_order[j]]] < freq[h_used[v]]) { h_order[j + 1] = h_order[j]; j--; }
    h_order[j + 1] = v;
  }
  for (i32 i = 0; i < m; i++) lengths[h_used[h_order[i]]] = h_sortedLens[i];
}

static void canonicalCodes(const i32 *lengths, i32 n, u32 *codes) {
  i32 maxBits = 0;
  for (i32 i = 0; i < n; i++) if (lengths[i] > maxBits) maxBits = lengths[i];
  i32 blCount[16]; for (i32 i = 0; i <= maxBits; i++) blCount[i] = 0;
  for (i32 i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  i32 nextCode[16];
  i32 code = 0;
  for (i32 bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (i32 s = 0; s < n; s++) {
    codes[s] = 0;
    if (lengths[s] > 0) codes[s] = (u32)nextCode[lengths[s]]++;
  }
}
static u32 reverseBits(u32 code, i32 len) {
  u32 r = 0;
  for (i32 i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

// ---- bit writer ----
static u8 *bw_out;
static u32 bw_acc;
static i32 bw_nbits;
static u32 bw_pos;
static void bwWrite(u32 value, i32 len) {
  if (len == 0) return;
  bw_acc |= (value & ((len >= 32) ? 0xffffffffu : ((1u << len) - 1u))) << bw_nbits;
  bw_nbits += len;
  while (bw_nbits >= 8) { bw_out[bw_pos++] = (u8)(bw_acc & 0xff); bw_acc >>= 8; bw_nbits -= 8; }
}
static void bwCode(u32 code, i32 len) { bwWrite(reverseBits(code, len), len); }
static void bwAlign(void) { if (bw_nbits > 0) { bw_out[bw_pos++] = (u8)(bw_acc & 0xff); bw_acc = 0; bw_nbits = 0; } }

// ---- RLE of code lengths / dynamic header ----
struct RleItem { i32 sym, extra, extraBits; };
static i32 rleLengths(const i32 *litLen, const i32 *distLen, i32 *hlitOut, i32 *hdistOut, struct RleItem *seq) {
  i32 hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] == 0) hlit--;
  i32 hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] == 0) hdist--;
  i32 all[316];
  i32 na = 0;
  for (i32 i = 0; i < hlit; i++) all[na++] = litLen[i];
  for (i32 i = 0; i < hdist; i++) all[na++] = distLen[i];
  i32 ns = 0, i = 0;
  while (i < na) {
    i32 v = all[i];
    i32 run = 1;
    while (i + run < na && all[i + run] == v) run++;
    if (v == 0) {
      i32 r = run;
      while (r >= 3) {
        if (r >= 11) { i32 take = r < 138 ? r : 138; seq[ns++] = (struct RleItem){18, take - 11, 7}; r -= take; }
        else { seq[ns++] = (struct RleItem){17, r - 3, 3}; r = 0; }
      }
      while (r > 0) { seq[ns++] = (struct RleItem){0, 0, 0}; r--; }
    } else {
      seq[ns++] = (struct RleItem){v, 0, 0};
      i32 r = run - 1;
      while (r >= 3) { i32 take = r < 6 ? r : 6; seq[ns++] = (struct RleItem){16, take - 3, 2}; r -= take; }
      while (r > 0) { seq[ns++] = (struct RleItem){v, 0, 0}; r--; }
    }
    i += run;
  }
  *hlitOut = hlit; *hdistOut = hdist;
  return ns;
}
static void clLengthsFor(const struct RleItem *seq, i32 ns, i32 *clLen) {
  i32 clFreq[19]; for (i32 i = 0; i < 19; i++) clFreq[i] = 0;
  for (i32 i = 0; i < ns; i++) clFreq[seq[i].sym]++;
  huffmanLengths(clFreq, 19, 7, clLen);
  i32 nz = 0;
  for (i32 i = 0; i < 19; i++) if (clLen[i] > 0) nz++;
  if (nz == 1) { // fixed singleton rule (entry/dp.mjs): exactly two 1-bit codes
    i32 s = 0;
    while (clLen[s] == 0) s++;
    clLen[s == 0 ? 1 : 0] = 1;
  }
}
static i32 dynamicHeaderBits(const i32 *litLen, const i32 *distLen) {
  i32 hlit, hdist;
  struct RleItem seq[640];
  i32 ns = rleLengths(litLen, distLen, &hlit, &hdist, seq);
  i32 clLen[19];
  clLengthsFor(seq, ns, clLen);
  i32 bits = 5 + 5 + 4;
  i32 hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] == 0) hclen--;
  bits += hclen * 3;
  for (i32 i = 0; i < ns; i++) bits += clLen[seq[i].sym] + seq[i].extraBits;
  return bits;
}
static void writeDynamicHeader(const i32 *litLen, const i32 *distLen) {
  i32 hlit, hdist;
  struct RleItem seq[640];
  i32 ns = rleLengths(litLen, distLen, &hlit, &hdist, seq);
  i32 clLen[19];
  clLengthsFor(seq, ns, clLen);
  u32 clCodes[19];
  canonicalCodes(clLen, 19, clCodes);
  i32 hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] == 0) hclen--;
  bwWrite((u32)(hlit - 257), 5);
  bwWrite((u32)(hdist - 1), 5);
  bwWrite((u32)(hclen - 4), 4);
  for (i32 i = 0; i < hclen; i++) bwWrite((u32)clLen[CL_ORDER[i]], 3);
  for (i32 i = 0; i < ns; i++) {
    bwCode(clCodes[seq[i].sym], clLen[seq[i].sym]);
    if (seq[i].extraBits > 0) bwWrite((u32)seq[i].extra, seq[i].extraBits);
  }
}

static i64 bodyBits(const u8 *kinds, const i32 *a, const i32 *b, i32 count, const i32 *litLen, const i32 *distLen) {
  i64 bits = 0;
  for (i32 t = 0; t < count; t++) {
    if (kinds[t] == 0) bits += litLen[a[t]];
    else {
      i32 ls = lenSymOf(a[t]);
      i32 ds = distSymOf(b[t]);
      bits += litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds];
    }
  }
  bits += litLen[256];
  return bits;
}

// ---- matcher (Matcher + CachedMatcher from the JS) ----
static const u8 *g_buf;
static i32 g_n;
static i32 *g_head;      // 32768
static i32 *g_prev;      // n
static i32 g_inserted;
static i32 *g_first;     // 32769
static i32 *g_end;       // 32769

static i32 hash3f(i32 i) {
  u32 v = ((u32)g_buf[i] << 16) ^ ((u32)g_buf[i + 1] << 8) ^ (u32)g_buf[i + 2];
  // The JS original multiplies in IEEE-754 binary64: v * 2654435761 can
  // exceed 2^53, so the product is rounded before >>> takes its low 32
  // bits. Exact uint32 multiplication disagrees on 228 of the 2^24 triples
  // (Astra round 3) — replicate the double rounding exactly.
  double prod = (double)v * 2654435761.0;
  u32 low = (u32)(unsigned long long)prod;
  return (i32)((low >> 17) & 32767u);
}
static void ensureInserted(i32 upto) {
  i32 i = g_inserted;
  i32 stop = upto < g_n - 2 ? upto : g_n - 2;
  for (; i < stop; i++) {
    i32 h = hash3f(i);
    g_prev[i] = g_head[h];
    g_head[h] = i;
  }
  if (i > g_inserted) g_inserted = i;
  if (upto > g_inserted) g_inserted = upto < g_n ? upto : g_n;
}
static i32 matchLenAt(i32 i, i32 cand) {
  i32 distance = i - cand;
  i32 maxLen = g_n - i < 258 ? g_n - i : 258;
  i32 len = 0;
  if (g_first[distance] >= 0 && g_first[distance] <= i) {
    i32 v = g_end[distance] - i;
    if (v < 0) v = 0;
    len = v < maxLen ? v : maxLen;
  }
  while (len + 4 <= maxLen) {
    u32 x, y;
    // unaligned loads via memcpy (equality only: endianness irrelevant)
    const u8 *p1 = g_buf + cand + len, *p2 = g_buf + i + len;
    x = (u32)p1[0] | ((u32)p1[1] << 8) | ((u32)p1[2] << 16) | ((u32)p1[3] << 24);
    y = (u32)p2[0] | ((u32)p2[1] << 8) | ((u32)p2[2] << 16) | ((u32)p2[3] << 24);
    if (x != y) break;
    len += 4;
  }
  while (len < maxLen && g_buf[cand + len] == g_buf[i + len]) len++;
  if (len >= 4) { g_first[distance] = i; g_end[distance] = i + len; }
  return len;
}
// Returns count; fills outLen/outDist with up to cap records, longest first.
static i32 longestMulti(i32 i, i32 maxChain, i32 cap, i32 *outLen, i32 *outDist) {
  i32 maxLen = g_n - i < 258 ? g_n - i : 258;
  if (maxLen < 3 || i == 0) return 0;
  ensureInserted(i);
  i32 cand = g_head[hash3f(i)];
  i32 bestLen = 0;
  i32 recLen[300]; i32 recDist[300]; i32 nrec = 0;
  while (cand != -1 && maxChain-- > 0) {
    i32 distance = i - cand;
    if (distance > 32768) break;
    if (bestLen == 0 || g_buf[cand + bestLen] == g_buf[i + bestLen]) {
      i32 len = matchLenAt(i, cand);
      if (len >= 3 && len > bestLen) {
        if (nrec < 300) { recLen[nrec] = len; recDist[nrec] = distance; nrec++; }
        bestLen = len;
        if (len >= maxLen) break;
        if (len >= 128) { if (maxChain > 8) maxChain = 8; }
        else if (len >= 32) { if (maxChain > 32) maxChain = 32; }
      }
    }
    cand = g_prev[cand];
  }
  // slice(-cap).reverse()
  i32 take = nrec < cap ? nrec : cap;
  for (i32 k = 0; k < take; k++) { outLen[k] = recLen[nrec - 1 - k]; outDist[k] = recDist[nrec - 1 - k]; }
  return take;
}

// ---- token helpers ----
static void freqFromTokens(const u8 *kinds, const i32 *a, const i32 *b, i32 count, i32 *litFreq, i32 *distFreq) {
  for (i32 i = 0; i < 288; i++) litFreq[i] = 0;
  for (i32 i = 0; i < 32; i++) distFreq[i] = 0;
  for (i32 t = 0; t < count; t++) {
    if (kinds[t] == 0) litFreq[a[t]]++;
    else { litFreq[257 + lenSymOf(a[t])]++; distFreq[distSymOf(b[t])]++; }
  }
  litFreq[256]++;
}
static void entropyCosts(const i32 *litFreq, const i32 *distFreq, i32 *litCost, i32 *distCost) {
  i32 litLen[288], distLen[32];
  huffmanLengths(litFreq, 288, 15, litLen);
  huffmanLengths(distFreq, 32, 15, distLen);
  for (i32 i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
  for (i32 i = 0; i < 30; i++) distCost[i] = distLen[i] > 0 ? distLen[i] : 15;
}
static i64 evaluateTokens(const u8 *kinds, const i32 *a, const i32 *b, i32 count, i32 *litFreqOut, i32 *distFreqOut) {
  i32 litFreq[288], distFreq[32];
  freqFromTokens(kinds, a, b, count, litFreq, distFreq);
  i32 litLen[288], distLen[32];
  huffmanLengths(litFreq, 288, 15, litLen);
  huffmanLengths(distFreq, 32, 15, distLen);
  i64 bits = 3 + bodyBits(kinds, a, b, count, litLen, distLen) + dynamicHeaderBits(litLen, distLen);
  for (i32 i = 0; i < 288; i++) litFreqOut[i] = litFreq[i];
  for (i32 i = 0; i < 32; i++) distFreqOut[i] = distFreq[i];
  return bits;
}

// ---- the segment encoder (parseSegmentTokens + encodeBlock) ----
__attribute__((export_name("seg")))
i32 seg(i32 start, i32 end, i32 isFinal, i32 maxChain, i32 iterations, i32 rowSize, i32 winLen) {
  initClasses();
  arena_top = 0;
  const u8 *buf = in_buf;
  g_buf = buf; g_n = winLen;
  if (iterations < 1) iterations = 1;
  const i32 N = end - start;
  // matcher state
  g_head = arena_i32(32768);
  g_prev = arena_i32(winLen > 0 ? winLen : 1);
  g_first = arena_i32(32769);
  g_end = arena_i32(32769);
  for (i32 i = 0; i < 32768; i++) g_head[i] = -1;
  for (i32 i = 0; i < winLen; i++) g_prev[i] = -1;
  for (i32 i = 0; i < 32769; i++) { g_first[i] = -1; g_end[i] = 0; }
  g_inserted = 0;
  // option slots
  const i32 SLOTS = 4;
  i32 *optLen = arena_i32((unsigned long)(winLen > 0 ? winLen : 1) * SLOTS);
  i32 *optDist = arena_i32((unsigned long)(winLen > 0 ? winLen : 1) * SLOTS);
  i32 *optDS = arena_i32((unsigned long)(winLen > 0 ? winLen : 1) * SLOTS);
  i32 *optLS = arena_i32((unsigned long)(winLen > 0 ? winLen : 1) * SLOTS);
  for (i32 i = 0; i < winLen * SLOTS; i++) { optLen[i] = 0; optDist[i] = 0; optDS[i] = 0; optLS[i] = 0; }
  i32 rowDists[2]; i32 nRow = 0;
  if (rowSize > 0 && rowSize <= 32768) { rowDists[nRow++] = rowSize; if (rowSize * 2 <= 32768) rowDists[nRow++] = rowSize * 2; }
  i32 poolLen[40]; i32 poolDist[40];
  for (i32 p = start; p < end; p++) {
    i32 npool = longestMulti(p, maxChain, 3, poolLen, poolDist);
    for (i32 r = 0; r < nRow; r++) {
      i32 cand = p - rowDists[r];
      if (cand < 0) continue;
      i32 len = matchLenAt(p, cand);
      if (len >= 3 && npool < 40) { poolLen[npool] = len; poolDist[npool] = rowDists[r]; npool++; }
    }
    // sort by len desc, dist asc (insertion sort; JS sort is stable, ties are identical pairs)
    for (i32 i = 1; i < npool; i++) {
      i32 vl = poolLen[i], vd = poolDist[i], j = i - 1;
      while (j >= 0 && (poolLen[j] < vl || (poolLen[j] == vl && poolDist[j] > vd))) {
        poolLen[j + 1] = poolLen[j]; poolDist[j + 1] = poolDist[j]; j--;
      }
      poolLen[j + 1] = vl; poolDist[j + 1] = vd;
    }
    i32 minDist = 0x7fffffff, slot = 0;
    for (i32 i = 0; i < npool; i++) {
      if (poolDist[i] < minDist) {
        optLen[p * SLOTS + slot] = poolLen[i];
        optDist[p * SLOTS + slot] = poolDist[i];
        minDist = poolDist[i];
        slot++;
        if (slot >= SLOTS - 1) break;
      }
    }
    if (p > start) {
      i32 prevLen = optLen[(p - 1) * SLOTS], prevDist = optDist[(p - 1) * SLOTS];
      if (prevLen > 3) { optLen[p * SLOTS + SLOTS - 1] = prevLen - 1; optDist[p * SLOTS + SLOTS - 1] = prevDist; }
    }
  }
  for (i32 p = start; p < end; p++) {
    for (i32 oi = 0; oi < SLOTS; oi++) {
      i32 L = optLen[p * SLOTS + oi], D = optDist[p * SLOTS + oi];
      if (L >= 3 && D > 0) { optDS[p * SLOTS + oi] = distSymOf(D); optLS[p * SLOTS + oi] = lenSymOf(L); }
    }
  }
  // DP state
  i32 *dp = arena_i32(N + 1);
  i32 *chLen = arena_i32(N + 1);
  i32 *chDist = arena_i32(N + 1);
  i8 *choice = (i8 *)arena(N + 1);
  i32 *rev = arena_i32((unsigned long)(N > 0 ? N : 1) * 3);
  u8 *bestKinds = (u8 *)arena(N > 0 ? N : 1);
  i32 *bestA = arena_i32(N > 0 ? N : 1);
  i32 *bestB = arena_i32(N > 0 ? N : 1);
  u8 *curKinds = (u8 *)arena(N > 0 ? N : 1);
  i32 *curA = arena_i32(N > 0 ? N : 1);
  i32 *curB = arena_i32(N > 0 ? N : 1);
  const i32 UNREACH = 0x7fffffff;
  i32 matchCost[29], distanceCost[30];
  i32 litCost[288], distCost[30];
  i32 lf0[288], df0[32];
  for (i32 i = 0; i < 288; i++) lf0[i] = 0;
  for (i32 i = 0; i < 32; i++) df0[i] = 0;
  for (i32 i = start; i < end; i++) lf0[buf[i]]++;
  lf0[256] = 1;
  for (i32 i = 0; i < 30; i++) df0[i] = 8;
  entropyCosts(lf0, df0, litCost, distCost);
  i32 bestCount = -1;
  i64 bestBits = -1;
  i32 bestLitFreq[288], bestDistFreq[32];
  i32 stale = 0;
  i32 litFreq[288], distFreq[32];
  for (i32 it = 0; it < iterations; it++) {
    for (i32 ls = 0; ls < 29; ls++) matchCost[ls] = litCost[257 + ls] + LEN_EXTRA[ls];
    for (i32 ds = 0; ds < 30; ds++) distanceCost[ds] = distCost[ds] + DIST_EXTRA[ds];
    for (i32 i = 0; i <= N; i++) dp[i] = UNREACH;
    dp[0] = 0;
    for (i32 k = 0; k < N; k++) {
      i32 base = dp[k];
      i32 p = start + k;
      i64 c1 = (i64)base + litCost[buf[p]];
      if (c1 < dp[k + 1]) { dp[k + 1] = (i32)c1; choice[k + 1] = 0; }
      for (i32 oi = 0; oi < 4; oi++) {
        i32 L = optLen[p * 4 + oi], D = optDist[p * 4 + oi];
        if (L < 3) continue;
        i32 ds = optDS[p * 4 + oi];
        i64 matchBase = (i64)base + distanceCost[ds];
        if (oi == 0) {
          i32 cc = CLASS_COUNT[L];
          for (i32 ci = 0; ci < cc; ci++) {
            i32 cm = CLASS_MAX[ci];
            i64 c = matchBase + matchCost[CLASS_SYM[ci]];
            if (c < dp[k + cm]) { dp[k + cm] = (i32)c; choice[k + cm] = 1; chLen[k + cm] = cm; chDist[k + cm] = D; }
          }
          if (CLASS_MAX[28] != L && k + L <= N) {
            i32 ls = optLS[p * 4 + oi];
            i64 c = matchBase + matchCost[ls];
            if (c < dp[k + L]) { dp[k + L] = (i32)c; choice[k + L] = 1; chLen[k + L] = L; chDist[k + L] = D; }
          }
        } else {
          if (k + L > N) continue;
          i32 ls = optLS[p * 4 + oi];
          i64 c = matchBase + matchCost[ls];
          if (c < dp[k + L]) { dp[k + L] = (i32)c; choice[k + L] = 1; chLen[k + L] = L; chDist[k + L] = D; }
        }
      }
    }
    // reconstruct
    i32 nr = 0;
    i32 k = N;
    while (k > 0) {
      if (choice[k] == 1) { rev[nr++] = 1; rev[nr++] = chLen[k]; rev[nr++] = chDist[k]; k -= chLen[k]; }
      else { rev[nr++] = 0; rev[nr++] = buf[start + k - 1]; rev[nr++] = 0; k -= 1; }
    }
    i32 count = nr / 3;
    for (i32 t = 0; t < count; t++) {
      i32 src = (count - 1 - t) * 3;
      curKinds[t] = (u8)rev[src]; curA[t] = rev[src + 1]; curB[t] = rev[src + 2];
    }
    i32 evLit[288], evDist[32];
    i64 bits = evaluateTokens(curKinds, curA, curB, count, evLit, evDist);
    if (bestBits < 0 || bits < bestBits) {
      bestBits = bits; bestCount = count; stale = 0;
      for (i32 t = 0; t < count; t++) { bestKinds[t] = curKinds[t]; bestA[t] = curA[t]; bestB[t] = curB[t]; }
      for (i32 i = 0; i < 288; i++) bestLitFreq[i] = evLit[i];
      for (i32 i = 0; i < 32; i++) bestDistFreq[i] = evDist[i];
    } else stale++;
    if (stale >= 2) break;
    freqFromTokens(curKinds, curA, curB, count, litFreq, distFreq);
    entropyCosts(litFreq, distFreq, litCost, distCost);
  }
  // encodeBlock with best tokens/freqs
  i32 litLen[288], distLen[32];
  huffmanLengths(bestLitFreq, 288, 15, litLen);
  huffmanLengths(bestDistFreq, 32, 15, distLen);
  {
    i32 nz = 0, last = -1;
    for (i32 i = 0; i < 30; i++) if (distLen[i] > 0) { nz++; last = i; }
    if (nz == 0) { distLen[0] = 1; distLen[1] = 1; }
    else if (nz == 1) { distLen[last] = 1; distLen[last == 0 ? 1 : 0] = 1; }
  }
  u32 litCodes[288], distCodes[32];
  canonicalCodes(litLen, 288, litCodes);
  canonicalCodes(distLen, 32, distCodes);
  i32 FIXED_LIT[288];
  for (i32 i = 0; i < 288; i++) FIXED_LIT[i] = i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8;
  i32 FIXED_DIST[32]; for (i32 i = 0; i < 32; i++) FIXED_DIST[i] = 5;
  i64 dynSize = 3 + bodyBits(bestKinds, bestA, bestB, bestCount, litLen, distLen) + dynamicHeaderBits(litLen, distLen);
  i64 fixSize = 3 + bodyBits(bestKinds, bestA, bestB, bestCount, FIXED_LIT, FIXED_DIST);
  i32 useDyn = dynSize <= fixSize;
  const i32 *useLitLen = useDyn ? litLen : FIXED_LIT;
  const i32 *useDistLen = useDyn ? distLen : FIXED_DIST;
  u32 fixLitCodes[288], fixDistCodes[32];
  const u32 *useLitCodes, *useDistCodes;
  if (useDyn) { useLitCodes = litCodes; useDistCodes = distCodes; }
  else { canonicalCodes(FIXED_LIT, 288, fixLitCodes); canonicalCodes(FIXED_DIST, 32, fixDistCodes); useLitCodes = fixLitCodes; useDistCodes = fixDistCodes; }
  bw_out = out_buf; bw_acc = 0; bw_nbits = 0; bw_pos = 0;
  bwWrite(isFinal ? 1 : 0, 1);
  bwWrite(useDyn ? 2 : 1, 2);
  if (useDyn) writeDynamicHeader(litLen, distLen);
  for (i32 t = 0; t < bestCount; t++) {
    if (bestKinds[t] == 0) {
      i32 s = bestA[t];
      bwCode(useLitCodes[s], useLitLen[s]);
    } else {
      i32 len = bestA[t], dist = bestB[t];
      i32 ls = lenSymOf(len);
      i32 sym = 257 + ls;
      bwCode(useLitCodes[sym], useLitLen[sym]);
      if (LEN_EXTRA[ls] > 0) bwWrite((u32)(len - LEN_BASE[ls]), LEN_EXTRA[ls]);
      i32 ds = distSymOf(dist);
      bwCode(useDistCodes[ds], useDistLen[ds]);
      if (DIST_EXTRA[ds] > 0) bwWrite((u32)(dist - DIST_BASE[ds]), DIST_EXTRA[ds]);
    }
  }
  bwCode(useLitCodes[256], useLitLen[256]);
  if (!isFinal) {
    bwWrite(0, 1);
    bwWrite(0, 2);
    bwAlign();
    bw_out[bw_pos++] = 0; bw_out[bw_pos++] = 0; bw_out[bw_pos++] = 0xff; bw_out[bw_pos++] = 0xff;
  } else {
    bwAlign();
  }
  return (i32)bw_pos;
}

__attribute__((export_name("in_off"))) i32 in_off(void) { return (i32)(in_buf - (u8 *)0); }
__attribute__((export_name("out_off"))) i32 out_off(void) { return (i32)(out_buf - (u8 *)0); }

