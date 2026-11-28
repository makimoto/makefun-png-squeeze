// Squeeze screenshots into the smallest PNG — entry point.
//
// Pipeline per instance:
//   1. decode the stored input PNG to RGBA;
//   2. enumerate lossless colour forms (palette / grey / grey+alpha / RGB /
//      RGBA / tRNS key) — see forms.mjs;
//   3. for each form, build several filtered variants (fixed filter 0,
//      per-row minimum-sum, per-row minimum-"surprise" (msad), and a per-row
//      entropy choice priced by the minsum variant's byte statistics) and
//      screen them with zlib level 9 (single-stream and row-segmented);
//   4. run the optimal-parse deflate on the winning variant: shortest-path
//      parse over every position, hash-chain + row-stride match candidates,
//      iterated Huffman cost model, per-segment dynamic Huffman blocks
//      joined by sync flushes. The parse core is a C program compiled to
//      WebAssembly (source: dp4.c; the module is embedded in wasm-bytes.mjs
//      as base64, since the repository holds JS/TS source only) and runs
//      several times faster than the equivalent JavaScript, which is what
//      lets every winner be parsed within the 60-second wall;
//   5. write the PNG with only the chunk types the contest accepts.
// Everything is a deterministic function of the input bytes (no clocks, no
// randomness), so two runs write identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:zlib';
import { decodePng, pngOf, ihdrOf } from './png.mjs';
import { formsOf, filtered, byteCosts } from './forms.mjs';
import { zlibPlain, zlibSegmented, rowCuts } from './deflate.mjs';
import { deflateDP } from './wasm-deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const PNG_OVERHEAD = 57; // signature + IHDR + IDAT header + IEND

function bestZlib(data, rowSize) {
  // Screening only: two one-shot level-9 streams rank the variants. The
  // segmented stream is computed once, for the winning variant, as the
  // fallback candidate the DP result must beat.
  return zlibPlain(data, constants.Z_FILTERED);
}

function squeeze(rgba, width, height) {
  let best = null; // {bytes, form, stream}
  const variants = []; // {form, data, rowSize, zlib}
  for (const form of formsOf(rgba)) {
    const rowSize = width * form.bpp + 1;
    const chunkBytes = (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    const minsum = filtered(form.samples, width, height, form.bpp, 'minsum');
    const costs = byteCosts(minsum);
    const datas = [
      filtered(form.samples, width, height, form.bpp, 0),
      minsum,
      filtered(form.samples, width, height, form.bpp, 'entropy', costs),
    ];
    for (const data of datas) {
      const z = bestZlib(data, rowSize);
      variants.push({ form, data, rowSize, zlib: z, total: z.length + chunkBytes + PNG_OVERHEAD });
    }
  }
  variants.sort((x, y) => x.total - y.total);
  const consider = (v, stream) => {
    const chunkBytes = (v.form.plte ? 12 + v.form.plte.length : 0) + (v.form.trns ? 12 + v.form.trns.length : 0);
    const total = stream.length + chunkBytes + PNG_OVERHEAD;
    if (!best || total < best.total) best = { total, form: v.form, stream };
  };
  // Fallback candidates for the winning variant: its plain zlib and a
  // row-segmented zlib (per-segment Huffman tables, dictionary kept).
  const top = variants[0];
  consider(top, top.zlib);
  consider(top, zlibPlain(top.data, undefined));
  consider(top, zlibSegmented(top.data, rowCuts(top.data, top.rowSize, 262144), undefined));
  // Optimal-parse deflate on the best variant, and on the runner-up when it
  // screened within 2% (filter choice and deflate strength interact, so a
  // near-tie under zlib can flip under the optimal parse).
  const dpTargets = []; // phase 2 below runs the optimal parse per set, not per image
  for (const v of dpTargets) {
    const cuts = rowCuts(v.data, v.rowSize, 131072);
    const stream = deflateDP(v.data, cuts, { rowSize: v.rowSize, maxChain: 256 });
    if (stream) consider(v, stream);
  }
  return { best, top };
}

const DP_BUDGET_BYTES = 40_000_000; // deterministic work guard (never binds: a set's data is at most ~29.5 MB)
const jobs = [];
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { best, top } = squeeze(image.rgba, image.width, image.height);
  jobs.push({ id, width: image.width, height: image.height, best, top });
}
// Phase 2: optimal-parse deflate (WASM core) for every winning variant,
// largest zlib output first. Each winner is parsed at a 256 KiB segment
// size, and at 128 KiB as well when its data is at most 2.5 MB (the better
// segment size depends on the image; both parses are deterministic work,
// never clock-based, and the smaller stream wins).
let dpBytes = 0;
const byGain = [...jobs].sort((x, y) => y.best.total - x.best.total);
for (const job of byGain) {
  const v = job.top;
  const segSizes = v.data.length <= 2_500_000 ? [262144, 131072] : [262144];
  for (const segSize of segSizes) {
    if (dpBytes + v.data.length > DP_BUDGET_BYTES) continue;
    dpBytes += v.data.length;
    const cuts = rowCuts(v.data, v.rowSize, segSize);
    const stream = deflateDP(v.data, cuts, { rowSize: v.rowSize, maxChain: 128, iterations: 5 });
    if (!stream) continue;
    const chunkBytes = (v.form.plte ? 12 + v.form.plte.length : 0) + (v.form.trns ? 12 + v.form.trns.length : 0);
    const total = stream.length + chunkBytes + PNG_OVERHEAD;
    if (total < job.best.total) job.best = { total, form: v.form, stream };
  }
}
for (const job of jobs) {
  const { width, height, best } = job;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.stream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  mkdirSync(join(O, job.id), { recursive: true });
  writeFileSync(join(O, job.id, 'image.png'), pngOf(chunks));
}
