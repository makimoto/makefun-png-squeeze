# makefun-png-squeeze

Entry for make.fun's "Squeeze screenshots into the smallest PNG"
(png-squeeze-01-run-20261127): re-encodes 1280x720 RGBA screenshots to the
smallest valid PNG, pixel-exact including transparent pixels' RGB.

Approach:
- `main.ts` — pipeline: decode the stored PNG, reduce to the smallest
  colour form (palette / grey / grey+alpha / RGB / RGBA / tRNS key forms),
  screen per-row filter variants (none, min-sum-of-absolute-residuals,
  entropy-priced) with zlib level 9, keep the best zlib stream (plain or
  row-segmented), then improve it with the optimal-parse deflate below.
- `dp.mjs` — from-scratch deflate block encoder (dynamic/fixed Huffman,
  canonical codes, length-limited trees) shared by the parse variants.
- `dp4.mjs` + `cached-matcher.mjs` — the production optimal parse:
  shortest-path parse over every byte position with an iterated integer
  Huffman-length cost model, hash-chain matches cached per position,
  explicit row-stride candidates (distance = row size and twice it), and
  per-segment dynamic Huffman blocks joined by sync flushes. Work is
  bounded by a deterministic byte budget (largest outputs first), never
  by a clock, so two runs produce byte-identical files.
- `dp2.mjs` / `dp3.mjs` — earlier parse variants kept for reference;
  dp4's output is byte-identical to dp2's on the practice set.

Practice set: 743,155 of 1,000,000, ~43 s for the 8-image set.
