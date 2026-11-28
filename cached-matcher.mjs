import { Matcher } from './dp.mjs';

// Keep the baseline hash arithmetic and chain traversal.
function hash3(buf, i) {
  const value = (buf[i] << 16) ^ (buf[i + 1] << 8) ^ buf[i + 2];
  return (value * 2654435761) >>> 17;
}

export class CachedMatcher extends Matcher {
  constructor(buf) {
    super(buf);
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.first = new Int32Array(32769).fill(-1);
    this.end = new Int32Array(32769);
  }

  matchLenAt(i, cand) {
    const distance = i - cand;
    const maxLen = Math.min(258, this.buf.length - i);
    // A prior comparison at the same distance proves equality throughout
    // its matched interval, including when the source and target overlap.
    let len = this.first[distance] >= 0 && this.first[distance] <= i
      ? Math.min(maxLen, Math.max(0, this.end[distance] - i))
      : 0;
    while (len + 4 <= maxLen &&
           this.view.getUint32(cand + len) === this.view.getUint32(i + len)) len += 4;
    while (len < maxLen && this.buf[cand + len] === this.buf[i + len]) len++;
    if (len >= 4) {
      this.first[distance] = i;
      this.end[distance] = i + len;
    }
    return len;
  }

  longestMulti(i, maxChain, cap = 6) {
    const maxLen = Math.min(258, this.buf.length - i);
    if (maxLen < 3 || i === 0) return [];
    this.ensureInserted(i);
    let cand = this.head[hash3(this.buf, i)];
    let bestLen = 0;
    const records = [];
    while (cand !== -1 && maxChain-- > 0) {
      const distance = i - cand;
      if (distance > 32768) break;
      if (bestLen === 0 || this.buf[cand + bestLen] === this.buf[i + bestLen]) {
        const len = this.matchLenAt(i, cand);
        // Distances are strictly increasing. Non-record lengths would be
        // discarded by the baseline's final Pareto pass.
        if (len >= 3 && len > bestLen) {
          records.push([len, distance]);
          bestLen = len;
          if (len >= maxLen) break;
          if (len >= 128) maxChain = Math.min(maxChain, 8);
          else if (len >= 32) maxChain = Math.min(maxChain, 32);
        }
      }
      cand = this.prev[cand];
    }
    return records.slice(-cap).reverse();
  }
}
