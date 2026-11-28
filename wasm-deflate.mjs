// WASM-backed deflateDP: same interface and (by construction) same output
// as dp4.mjs's deflateDP, with the per-segment optimal parse + block encode
// running in the C port (dp4.c) compiled to WebAssembly. The module bytes
// live in wasm-bytes.mjs as base64 (the entry repo holds JS source only).
import { WASM_B64 } from './wasm-bytes.mjs';
import { zlibFromRawParts } from './deflate.mjs';

let exports_ = null;
function init() {
  if (exports_) return exports_;
  const bytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  exports_ = inst.exports;
  return exports_;
}

export function deflateDP(data, cuts, opts) {
  const ex = init();
  const memory = ex.memory;
  const IN_OFF = ex.in_off();
  const OUT_OFF = ex.out_off();
  const maxChain = (opts && opts.maxChain) ?? 256;
  const iterations = (opts && opts.iterations) ?? 6;
  const rowSize = (opts && opts.rowSize) ?? 0;
  const bounds = [0, ...cuts, data.length];
  const parts = [];
  for (let s = 0; s + 1 < bounds.length; s++) {
    const segStart = bounds[s], segEnd = bounds[s + 1];
    const histStart = Math.max(0, segStart - 32768);
    const win = data.subarray(histStart, segEnd);
    if (win.length > 524288) return null; // in_buf capacity in dp4.c (contest windows are at most 295,373)
    new Uint8Array(memory.buffer, IN_OFF, win.length).set(win);
    const len = ex.seg(segStart - histStart, segEnd - histStart, s + 2 === bounds.length ? 1 : 0, maxChain, iterations, rowSize, win.length);
    if (len < 0) return null;
    parts.push(new Uint8Array(memory.buffer, OUT_OFF, len).slice());
  }
  return zlibFromRawParts(parts, data);
}
