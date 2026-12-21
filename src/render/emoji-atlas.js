/**
 * MASH — emoji atlas (ticket 6).
 *
 * Turns the curated glyph lists in `src/effects/emoji-packs.js` into a single canvas texture at
 * boot, and works out whether this platform can actually draw emoji. Everything here is generated:
 * no image files are fetched or committed (AGENTS.md), and the only "asset" is the system emoji
 * font the browser already has.
 *
 * This file is in `src/render/**`, so unlike `src/effects/**` it is allowed to touch the DOM. It
 * deliberately does **not** import three.js: the contract with the renderer (#5) is that this hands
 * over a canvas plus a precomputed UV table, and #5 wraps it in whatever it needs
 * (`new THREE.CanvasTexture(canvas)`). One number of pixels' worth of coupling instead of a
 * dependency in both directions.
 *
 * The atlas is built **once** and never mutated, because #5 reads it every frame from instanced
 * attributes:
 *
 *   - `canvas`      the bitmap, for a CanvasTexture.
 *   - `cellPx`      one glyph's square in pixels (128 by default).
 *   - `count`       how many cells exist.
 *   - `uvs`         Float32Array of `count * 4` — `[u0, v0, u1, v1]` per cell, ready to copy into
 *                   an instanced attribute. No UV is ever computed per frame; the per-frame cost of
 *                   picking a glyph is an integer multiply-add.
 *   - `blank`       Uint8Array of `count` — 1 where the platform failed to draw that glyph.
 *   - `shapeOffset`/`shapeCount`  where the vector fallback shapes live (0 when there is no
 *                   fallback, i.e. every emoji cell drew).
 *   - `rangeForPack(i)`  the contiguous cell range belonging to pack `i`.
 *
 * Tofu detection has two halves, because "blank" is only half the failure:
 *
 *   1. **Nothing drawn** — no emoji font at all (bare Linux kiosk, some CI images). Every cell has
 *      zero alpha.
 *   2. **A hollow box drawn** — the `.notdef` glyph. This has ink, so a blank check waves it
 *      through and the show renders a field of empty rectangles. Every *missing* glyph draws the
 *      same box, so we render a code point no font can have (`U+FFFF`), fingerprint that box, and
 *      treat any cell whose fingerprint matches as tofu too.
 *
 * A false positive here is harmless — it just drops one cell from the pick list — so the threshold
 * is deliberately willing to sacrifice a glyph rather than show a box to a toddler.
 */

import { EMOJI_PACKS, SHAPE_PACK, packCells, isShapePack } from '../effects/emoji-packs.js';

/** Glyph cell size in pixels. DESIGN.md: 128px cells. */
export const ATLAS_CELL_PX = 128;

/**
 * Emoji font stack, in the order browsers should try them. Generic families last: they are what
 * makes the stack resolve on platforms with no named emoji font.
 */
export const EMOJI_FONT_STACK = [
  'Apple Color Emoji',   /* macOS, iOS */
  'Segoe UI Emoji',      /* Windows */
  'Noto Color Emoji',    /* Linux, Android */
  'Twemoji Mozilla',     /* Firefox on platforms without a system emoji font */
  'EmojiOne Color',
  'Android Emoji',
].join(', ');

/** A code point no font ships a glyph for: renders as blank or as `.notdef`, never as a real mark. */
const REFERENCE_TOFU_CODEPOINT = '\uFFFF';

/** Pixels below this alpha count as transparent. Emoji anti-aliasing leaves a soft edge. */
const ALPHA_THRESHOLD = 8;

/** A cell with less ink than this fraction of its area is treated as undrawn. */
const MIN_INK_FRACTION = 0.0015;

/** Fingerprint grid: `FINGERPRINT_SIDE²` alpha samples per cell. 8×8 = 64 reads per cell. */
const FINGERPRINT_SIDE = 8;

/**
 * Build the atlas.
 *
 * @param opts
 *   `cellPx`    cell size in pixels (default `ATLAS_CELL_PX`).
 *   `packs`     which packs to bake (default all curated packs). Ignored when `tofu` forces the
 *               shape-only fallback, which bakes one shared shape range instead.
 *   `createCanvas(w,h)`  canvas factory, for tests. Defaults to `document.createElement('canvas')`.
 *   `forceTofu` skip detection and bake shapes — used by tests and by the panel's "no emoji" toggle.
 * @returns the atlas object described in the file header.
 */
export function buildEmojiAtlas(opts = {}) {
  const cellPx = Number.isInteger(opts.cellPx) && opts.cellPx > 0 ? opts.cellPx : ATLAS_CELL_PX;
  const packs = Array.isArray(opts.packs) && opts.packs.length ? opts.packs : EMOJI_PACKS;
  const createCanvas = opts.createCanvas || defaultCreateCanvas;

  /* ---- layout: how many cells, and in what grid ------------------------- */

  /* Cell indices are assigned per pack, in pack order, so a pack is always one contiguous range
   * and the effect layer can pick inside it with a single offset. Duplicate glyphs across packs
   * (🐢 is in both dinosaurs and sea creatures) are baked twice rather than shared: a shared cell
   * would break contiguity, and a duplicated 128px cell is cheaper than the bookkeeping. */
  const cells = [];        /* { packIndex, text, shape? } */
  const packRanges = [];   /* { offset, count } parallel to `packs` */

  for (let p = 0; p < packs.length; p++) {
    const list = packCells(packs[p]);
    packRanges.push({ offset: cells.length, count: list.length });
    for (let i = 0; i < list.length; i++) {
      cells.push({ packIndex: p, text: list[i], shape: isShapePack(packs[p]) ? list[i] : null });
    }
  }

  const count = cells.length;
  if (count === 0) throw new Error('buildEmojiAtlas: no glyphs to bake — every pack is empty');

  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const width = cols * cellPx;
  const height = rows * cellPx;

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('buildEmojiAtlas: 2D context unavailable — cannot generate the atlas');

  /* ---- pass 1: draw every cell ------------------------------------------ */

  const blank = new Uint8Array(count);
  const fingerprints = new Array(count);

  ctx.clearRect(0, 0, width, height);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  /* The stack is one font string: canvas picks the first family on the system that has the glyph,
   * falling through to the next for glyphs one family is missing. That per-glyph fallthrough is
   * exactly why detection has to be per cell rather than "does the font exist?". */
  setGlyphFont(ctx, cellPx);

  for (let i = 0; i < count; i++) {
    const cell = cells[i];
    const cx = (i % cols) * cellPx + cellPx / 2;
    const cy = Math.floor(i / cols) * cellPx + cellPx / 2;
    if (cell.shape) drawShape(ctx, cell.shape, cx, cy, cellPx * 0.34);
    else drawGlyph(ctx, cell.text, cx, cy);
    fingerprints[i] = fingerprint(ctx, i, cols, cellPx);
  }

  /* ---- pass 2: decide what the platform can actually draw ---------------- */

  const reference = opts.forceTofu
    ? null
    : referenceNotdefFingerprint(createCanvas, cellPx);

  let drawn = 0;
  for (let i = 0; i < count; i++) {
    if (isTofu(fingerprints[i], reference)) {
      blank[i] = 1;
    } else {
      drawn++;
      fingerprints[i] = null; /* fingerprints are only needed during detection */
    }
  }

  /* No cell drew at all → the platform has no usable emoji font. Rebuild as the shape-only pack:
   * vector path ops are part of canvas 2D everywhere, so shapes cannot tofu, and a 6-cell atlas
   * costs a fraction of the memory of a 100-cell one on exactly the weak devices that got here. */
  if (drawn === 0 && !opts.forceTofu) {
    return buildShapeAtlas({ cellPx, createCanvas });
  }
  if (opts.forceTofu) {
    return buildShapeAtlas({ cellPx, createCanvas });
  }

  return finish({ canvas, ctx, cells, cellPx, cols, rows, width, height, blank, packRanges, drawn, count });
}

/** The shape-only atlas: what a platform with no emoji font gets instead. */
function buildShapeAtlas({ cellPx, createCanvas }) {
  const list = packCells(SHAPE_PACK);
  const cells = list.map((shape) => ({ packIndex: -1, text: null, shape }));
  const count = cells.length;
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const width = cols * cellPx;
  const height = rows * cellPx;

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('buildEmojiAtlas: 2D context unavailable — cannot generate the atlas');

  ctx.clearRect(0, 0, width, height);
  for (let i = 0; i < count; i++) {
    const cx = (i % cols) * cellPx + cellPx / 2;
    const cy = Math.floor(i / cols) * cellPx + cellPx / 2;
    drawShape(ctx, cells[i].shape, cx, cy, cellPx * 0.34);
  }

  /* Every pack index maps to the one shared shape range: on this platform there is nothing to
   * choose between, and `swapPack()` mid-show still has somewhere legal to point. */
  const packRanges = EMOJI_PACKS.map(() => ({ offset: 0, count }));

  return finish({
    canvas, ctx, cells, cellPx, cols, rows, width, height,
    blank: new Uint8Array(count),   /* shapes always draw */
    packRanges,
    /* The shape atlas is reported through the emoji pack list so callers that hold an index keep
     * working; `tofu` is what tells them the platform fell back. */
    shapeOffset: 0,
    shapeCount: count,
    tofu: true,
    drawn: 0,
    count,
  });
}

function finish({ canvas, ctx, cells, cellPx, cols, rows, width, height, blank, packRanges, drawn, count, shapeOffset = 0, shapeCount = 0, tofu = false }) {
  /* UVs are computed once, here. `u` and `v` run 0..1 across the whole atlas with v measured from
   * the TOP, matching canvas pixel space — so a renderer using a flipY texture must flip v itself
   * (or set `texture.flipY = false`); #5 owns that call and this documents the convention rather
   * than guessing it.
   *
   * Each rect is inset by half a texel so linear filtering cannot sample the neighbouring cell.
   * Without the inset, a 3× sprite on the atlas edge bleeds a sliver of whatever glyph is next to
   * it — visible as a thin coloured line attached to the sprite. */
  const uvs = new Float32Array(count * 4);
  const insetU = 0.5 / width;
  const insetV = 0.5 / height;

  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x0 = col * cellPx;
    const y0 = row * cellPx;
    uvs[i * 4 + 0] = x0 / width + insetU;
    uvs[i * 4 + 1] = y0 / height + insetV;
    uvs[i * 4 + 2] = (x0 + cellPx) / width - insetU;
    uvs[i * 4 + 3] = (y0 + cellPx) / height - insetV;
  }

  return {
    canvas,
    ctx,
    cellPx,
    cols,
    rows,
    width,
    height,
    count,
    uvs,
    blank,
    shapeOffset,
    shapeCount,
    /** True when the platform could not draw emoji and this is the vector fallback. */
    tofu,
    /** How many cells actually drew — 0 for the fallback, `count` for a healthy emoji atlas. */
    drawn,
    /** Contiguous cell range for a pack index. Out-of-range indices clamp to the first pack. */
    rangeForPack(index) {
      const p = Number.isInteger(index) ? ((index % packRanges.length) + packRanges.length) % packRanges.length : 0;
      return packRanges[p] || { offset: 0, count: 0 };
    },
    /** Glyph index of cell `i`, or -1 out of range. Handy for debugging and for the panel. */
    cellAt(i) { return i >= 0 && i < count ? cells[i] : null; },
    /** UV rect of cell `i` written into `out` (a Float32Array) — no allocation, for the frame loop. */
    uvFor(i, out) {
      if (!out || out.length < 4 || i < 0 || i >= count) return out || null;
      out[0] = uvs[i * 4]; out[1] = uvs[i * 4 + 1];
      out[2] = uvs[i * 4 + 2]; out[3] = uvs[i * 4 + 3];
      return out;
    },
  };
}

/* ---- drawing ------------------------------------------------------------- */

function defaultCreateCanvas(w, h) {
  if (typeof document === 'undefined') {
    throw new Error('buildEmojiAtlas: no document — pass createCanvas() (tests inject one)');
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** Apply the emoji font stack to a context. Shared by the atlas and the `.notdef` reference. */
function setGlyphFont(ctx, cellPx) {
  ctx.font = `${Math.round(cellPx * 0.78)}px ${EMOJI_FONT_STACK}, sans-serif`;
}

function drawGlyph(ctx, text, cx, cy) {
  ctx.save();
  /* Colour emoji ignore fillStyle, but monochrome fallbacks do not — white on a transparent cell
   * is the right default either way, and the renderer tints per instance. */
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, cx, cy);
  ctx.restore();
}

/**
 * Vector shapes for platforms with no emoji font. Built from `arc`/`moveTo`/`lineTo` only, so it
 * works on every canvas 2D implementation (and on the recording stub in tools/stub.mjs).
 */
function drawShape(ctx, kind, cx, cy, r) {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  switch (kind) {
    case 'triangle':
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r, cy + r);
      ctx.lineTo(cx - r, cy + r);
      ctx.closePath();
      break;
    case 'square':
      /* A path rather than `ctx.rect()`: some minimal 2D implementations (and the recording stub in
       * tools/stub.mjs) do not implement `rect`, and the four lineTos are the same shape. */
      ctx.moveTo(cx - r, cy - r);
      ctx.lineTo(cx + r, cy - r);
      ctx.lineTo(cx + r, cy + r);
      ctx.lineTo(cx - r, cy + r);
      ctx.closePath();
      break;
    case 'star': {
      /* Five-point star: alternate outer/inner radius around the circle. */
      const spikes = 5;
      const inner = r * 0.42;
      for (let i = 0; i < spikes * 2; i++) {
        const rad = i % 2 === 0 ? r : inner;
        const a = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2;
        const px = cx + Math.cos(a) * rad;
        const py = cy + Math.sin(a) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      break;
    }
    case 'heart': {
      /* Two arcs meeting at a point below. `arc` only, so no bezier dependence. */
      const w = r * 0.55;
      ctx.moveTo(cx, cy + r);
      ctx.arc(cx - w, cy - r * 0.25, w, Math.PI * 0.15, Math.PI * 1.65, false);
      ctx.arc(cx + w, cy - r * 0.25, w, Math.PI * 1.35, Math.PI * 0.85, false);
      ctx.closePath();
      break;
    }
    case 'diamond':
      ctx.moveTo(cx, cy - r);
      ctx.lineTo(cx + r * 0.72, cy);
      ctx.lineTo(cx, cy + r);
      ctx.lineTo(cx - r * 0.72, cy);
      ctx.closePath();
      break;
    case 'circle':
    default:
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      break;
  }
  ctx.fill();
  ctx.restore();
}

/* ---- tofu detection ------------------------------------------------------ */

/**
 * Coarse alpha fingerprint of one cell: `FINGERPRINT_SIDE²` samples of alpha, plus the ink count.
 * Two cells with the same fingerprint drew the same thing — which is what every missing glyph does
 * when it falls back to `.notdef`.
 */
function fingerprint(ctx, index, cols, cellPx) {
  const x0 = (index % cols) * cellPx;
  const y0 = Math.floor(index / cols) * cellPx;
  return fingerprintRect(ctx, x0, y0, cellPx, cellPx);
}

function fingerprintRect(ctx, x, y, w, h) {
  let data;
  try {
    const img = ctx.getImageData(x, y, w, h);
    data = img && img.data;
  } catch {
    /* A context that refuses to read back (tainted, or a stub without the method) cannot tell us
     * anything; treat it as "undrawn" rather than throwing out of boot. */
    return null;
  }
  if (!data || !data.length) return null;

  const side = FINGERPRINT_SIDE;
  const fp = new Uint8Array(side * side + 1);
  let ink = 0;
  for (let sy = 0; sy < side; sy++) {
    for (let sx = 0; sx < side; sx++) {
      const px = x + Math.floor(((sx + 0.5) / side) * w);
      const py = y + Math.floor(((sy + 0.5) / side) * h);
      /* ImageData is row-major RGBA; alpha is the 4th channel. Step by 4*side to walk rows. */
      const a = data[(py - y) * w * 4 + (px - x) * 4 + 3];
      const solid = a > ALPHA_THRESHOLD;
      if (solid) ink++;
      fp[sy * side + sx] = solid ? 1 : 0;
    }
  }
  fp[side * side] = ink;
  return fp;
}

/**
 * Fingerprint of the platform's missing-glyph box, drawn for `.notdef` comparison.
 *
 * This uses its own one-cell canvas rather than a scratch strip on the atlas. A scratch strip is a
 * trap: drawing below `canvas.height` is clipped away entirely, so the "reference" comes back
 * blank and every comparison against it silently fails — which is exactly the failure mode this
 * detection exists to catch. A separate canvas also keeps the atlas geometry exact, so the UV
 * maths stays `cols × rows × cellPx` with no scratch row to subtract.
 */
function referenceNotdefFingerprint(createCanvas, cellPx) {
  let ctx;
  try {
    const c = createCanvas(cellPx, cellPx);
    ctx = c.getContext('2d');
  } catch {
    return null;
  }
  if (!ctx) return null;
  setGlyphFont(ctx, cellPx);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillText(REFERENCE_TOFU_CODEPOINT, cellPx / 2, cellPx / 2);
  ctx.restore();
  return fingerprintRect(ctx, 0, 0, cellPx, cellPx);
}

/**
 * Is this cell tofu? True when nothing drew, or when it drew exactly what the reference
 * `.notdef` box draws.
 */
function isTofu(fp, reference) {
  if (!fp) return true;                 /* could not read back: assume undrawn */
  const ink = fp[FINGERPRINT_SIDE * FINGERPRINT_SIDE];
  if (ink === 0) return true;           /* nothing drawn */
  if (ink / (FINGERPRINT_SIDE * FINGERPRINT_SIDE) < MIN_INK_FRACTION) return true;
  if (!reference) return false;
  /* Same shape as the reference box → it is the missing-glyph box, not a glyph. Compared on the
   * full fingerprint including the ink count, so a real glyph that merely happens to share an
   * outline sample still passes. */
  for (let i = 0; i < fp.length; i++) {
    if (fp[i] !== reference[i]) return false;
  }
  return true;
}