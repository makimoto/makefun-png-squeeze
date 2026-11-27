# makefun-png-squeeze

Entry for make.fun's "Squeeze screenshots into the smallest PNG"
(png-squeeze-01-run-20261127): re-encodes 1280x720 RGBA screenshots to the
smallest valid PNG, pixel-exact including transparent pixels' RGB.

Approach:
- `main.ts` — pipeline: decode the stored PNG, reduce to the smallest
  colour form (palette / grey / grey+alpha / RGB / RGBA / tRNS key forms),
  screen per-row filter variants (none, min-sum-of-absolute-residuals,
  entropy-priced) with zlib level 9, then emit the best stream, including
  row-segmented zlib candidates (per-segment Huffman tables, dictionary
  carried across sync flushes).
- `dp.mjs` / `dp3.mjs` — a from-scratch optimal-parse deflate (shortest-path
  parse with iterated Huffman-length costs, explicit row-stride match
  candidates and sublen propagation), developed for v2; v1 ships the
  zlib pipeline while the parse is brought inside the 60-second wall.
