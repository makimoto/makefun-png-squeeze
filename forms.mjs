// Colour-type reduction and row filtering, written for this entry.
// Forms tried: palette (type 3) when <=256 colours, grey (0), grey+alpha (4),
// RGB (2) / RGBA (6), plus a tRNS key form when exactly one transparent value exists.
import { filterRow } from './png.mjs';

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return 0;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  let entries;
  if (order === 'first') {
    // first-occurrence order (transparent first is not preserved here; tRNS then covers all)
    const seen = new Map();
    const u32 = wordsOf(rgba);
    const list = [];
    for (let i = 0; i < u32.length; i++) {
      const c = u32[i];
      if (!seen.has(c)) { seen.set(c, list.length); list.push(colours.find((x) => x.word === c)); }
    }
    entries = list;
  } else entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  // tRNS must be a prefix: only valid when every non-opaque entry sits before all opaque ones.
  let trns = null;
  if (transparent > 0) {
    let ok = true;
    for (let i = 0; i < entries.length; i++) {
      const isT = entries[i].rgba[3] !== 255;
      if (isT && i >= transparent) { ok = false; break; }
      if (!isT && i < transparent && entries[i].rgba[3] === 255 && i < transparent) {
        // an opaque entry inside the prefix would need alpha 255 in tRNS, which is fine
      }
    }
    if (ok) trns = Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
    else {
      // fall back: cannot use this ordering with tRNS; caller should use an ordering that puts transparent first
      trns = null;
      if (entries.some((c) => c.rgba[3] !== 255)) return null;
    }
  }
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/** All candidate forms for an image: [{colourType,bpp,samples,plte,trns}] */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      if (p) forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

const signedAbs = (v) => { const s = v < 128 ? v : v - 256; return s < 0 ? -s : s; };

/**
 * Filter `samples` into raw PNG data (filter byte + row per row).
 * choice: 0..4 fixed, 'minsum', 'pairs', 'entropy' (needs byteCost[256] or null),
 * or 'msad' (mean sum of absolute differences variant weighting zeros).
 */
export function filtered(samples, width, height, bpp, choice, byteCost = null) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let cost = 0;
      if (choice === 'minsum') {
        for (let i = 0; i < stride; i++) cost += signedAbs(trials[t][i]);
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trials[t];
        for (let i = 1; i < stride; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
        }
        cost = n;
      } else if (choice === 'entropy' && byteCost) {
        const row = trials[t];
        for (let i = 0; i < stride; i++) cost += byteCost[row[i]];
      } else { // msad: minsum but zeros are extra cheap, encouraging exact-match runs
        const row = trials[t];
        for (let i = 0; i < stride; i++) { const v = row[i]; cost += v === 0 ? 0 : signedAbs(v) + 4; }
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

/** Byte cost table (-log2 freq, scaled) from a raw filtered buffer, for the 'entropy' filter choice. */
export function byteCosts(raw) {
  const freq = new Float64Array(256);
  for (let i = 0; i < raw.length; i++) freq[raw[i]]++;
  const total = raw.length;
  const cost = new Float64Array(256);
  for (let v = 0; v < 256; v++) cost[v] = freq[v] > 0 ? -Math.log2(freq[v] / total) : 16;
  return cost;
}
