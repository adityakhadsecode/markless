/**
 * Repairs what lossy compression leaves behind after the reverse blend.
 *
 * JPEG, WebP and resizing change pixels after the logo was added, so inverting
 * the blend is no longer exact: the logo's outline stays faintly visible, and
 * its inside keeps a slight tint because colour is stored at half resolution.
 *
 * Both errors are measured against the untouched pixels around the logo and
 * corrected by at most a few levels. Nothing is invented: pixels are compared
 * only with neighbours of similar brightness, so lines and text that cross the
 * logo stay sharp.
 */

import type { FloatMat } from "./types";

/** Radius in which a pixel looks for clean neighbours */
const REACH = 4;
/** Brightness difference at which a neighbour belongs to something else */
const SIMILAR_LUMA = 9;
/** Wider tolerance for outline pixels that resemble nothing around them */
const LONELY_LUMA = 20;
/** Combined weight of similar neighbours that makes a comparison reliable */
const ENOUGH_SUPPORT = 2;
/** Larger errors than this are picture content, not compression */
const MAX_LUMA_ERROR = 26;
const MAX_CHROMA_ERROR = 24;
/** Error along the outline, relative to the texture around it, that is visible */
const VISIBLE_RATIO = 1.3;
const VISIBLE_FLOOR = 1;

/** What a pixel can be used for */
const CLEAN = 0; // Never touched by the logo
const INSIDE = 1; // Under the flat part of the logo
const OUTLINE = 2; // Where the logo fades in

/**
 * @param alphaMap - The alpha map that was just inverted
 * @param position - Its top-left pixel in the image
 * @returns Whether anything needed repair
 */
export function repairCompression(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  alphaMap: FloatMat,
  position: { x: number; y: number },
): boolean {
  const pad = REACH * 2;
  const left = Math.max(0, position.x - pad);
  const top = Math.max(0, position.y - pad);
  const width = Math.min(imageWidth, position.x + alphaMap.width + pad) - left;
  const height = Math.min(imageHeight, position.y + alphaMap.height + pad) - top;
  if (width < REACH * 2 || height < REACH * 2) return false;

  const count = width * height;
  const alpha = new Float32Array(count);
  const luma = new Float32Array(count);
  const cb = new Float32Array(count);
  const cr = new Float32Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const ax = left + x - position.x;
      const ay = top + y - position.y;
      if (ax >= 0 && ay >= 0 && ax < alphaMap.width && ay < alphaMap.height) {
        alpha[i] = alphaMap.data[ay * alphaMap.width + ax];
      }
      const p = ((top + y) * imageWidth + left + x) * 4;
      luma[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      cb[i] = rgba[p + 2] - luma[i];
      cr[i] = rgba[p] - luma[i];
    }
  }

  const kind = classify(alpha, width, height);
  const before = { luma: luma.slice(), cb: cb.slice(), cr: cr.slice() };

  const damage = measureDamage(luma, cb, cr, kind, width, height);
  if (damage <= VISIBLE_FLOOR) return false;

  shiftInside(luma, cb, cr, kind, width, height);
  mendOutline(luma, cb, cr, kind, width, height);

  for (let i = 0; i < count; i++) {
    if (kind[i] === CLEAN) continue;
    if (luma[i] === before.luma[i] && cb[i] === before.cb[i] && cr[i] === before.cr[i]) continue;
    const p = ((top + Math.floor(i / width)) * imageWidth + left + (i % width)) * 4;
    const dy = luma[i] - before.luma[i];
    const db = cb[i] - before.cb[i];
    const dr = cr[i] - before.cr[i];
    rgba[p] = rgba[p] + dy + dr;
    // Green follows from the luma definition
    rgba[p + 1] = rgba[p + 1] + dy - (0.299 * dr + 0.114 * db) / 0.587;
    rgba[p + 2] = rgba[p + 2] + dy + db;
  }
  return true;
}

/** Splits the area into clean pixels, the flat inside and the fading outline. */
function classify(alpha: Float32Array, width: number, height: number): Uint8Array {
  let peak = 0;
  for (const a of alpha) if (a > peak) peak = a;
  const inside = peak * 0.7;
  const outside = peak * 0.06;

  const kind = new Uint8Array(alpha.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let low = Infinity;
      let high = -Infinity;
      // Compression smears the outline by about a pixel
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = Math.max(0, Math.min(width - 1, x + dx));
          const ny = Math.max(0, Math.min(height - 1, y + dy));
          const a = alpha[ny * width + nx];
          if (a < low) low = a;
          if (a > high) high = a;
        }
      }
      kind[y * width + x] = high < outside ? CLEAN : low > inside ? INSIDE : OUTLINE;
    }
  }
  return kind;
}

/** Mean of the similar neighbours of pixel i that pass `accept`. */
function similarMean(
  i: number,
  planes: [luma: Float32Array, cb: Float32Array, cr: Float32Array],
  kind: Uint8Array,
  width: number,
  height: number,
  accept: (kind: number) => boolean,
  similarLuma = SIMILAR_LUMA,
): { weight: number; luma: number; cb: number; cr: number } {
  const [luma, cb, cr] = planes;
  const cx = i % width;
  const cy = Math.floor(i / width);
  let weight = 0;
  let sumLuma = 0;
  let sumCb = 0;
  let sumCr = 0;
  for (let y = Math.max(0, cy - REACH); y <= Math.min(height - 1, cy + REACH); y++) {
    for (let x = Math.max(0, cx - REACH); x <= Math.min(width - 1, cx + REACH); x++) {
      const n = y * width + x;
      if (n === i || !accept(kind[n])) continue;
      const far = ((x - cx) ** 2 + (y - cy) ** 2) / (REACH * REACH);
      const unlike = (luma[n] - luma[i]) / similarLuma;
      const w = Math.exp(-2 * far - unlike * unlike);
      weight += w;
      sumLuma += w * luma[n];
      sumCb += w * cb[n];
      sumCr += w * cr[n];
    }
  }
  return weight > 0
    ? { weight, luma: sumLuma / weight, cb: sumCb / weight, cr: sumCr / weight }
    : { weight: 0, luma: luma[i], cb: cb[i], cr: cr[i] };
}

/** Corrects errors in full, fading to none as they get too large to be one. */
function soften(error: number, limit: number): number {
  return error * Math.max(0, Math.min(1, (1 - Math.abs(error) / limit) * 4));
}

function median(values: number[]): number {
  return values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
}

/**
 * How visible the outline is against the texture around the logo, in levels. On
 * an uncompressed image both look alike, and the exact result must stay as is.
 *
 * Two measures have to agree. The distance to similar neighbours ignores lines
 * and text but reacts to steep gradients, and roughness does the opposite.
 * Medians keep a busy background from hiding the error.
 */
function measureDamage(
  luma: Float32Array,
  cb: Float32Array,
  cr: Float32Array,
  kind: Uint8Array,
  width: number,
  height: number,
): number {
  const step = 2;
  const planes: [Float32Array, Float32Array, Float32Array] = [luma, cb, cr];
  const roughness = (plane: Float32Array, i: number) =>
    Math.abs(
      plane[i] -
        (plane[i - step] + plane[i + step] + plane[i - step * width] + plane[i + step * width]) / 4,
    );

  const outline: { rough: number[]; odd: number[] } = { rough: [], odd: [] };
  const clean: typeof outline = { rough: [], odd: [] };
  for (let y = step; y < height - step; y++) {
    for (let x = step; x < width - step; x++) {
      const i = y * width + x;
      if (kind[i] === INSIDE) continue;
      const group = kind[i] === OUTLINE ? outline : clean;
      group.rough.push(roughness(luma, i) + (roughness(cb, i) + roughness(cr, i)) / 2);

      const near = similarMean(i, planes, kind, width, height, (k) =>
        kind[i] === OUTLINE ? k !== OUTLINE : k === CLEAN,
      );
      if (near.weight < ENOUGH_SUPPORT) continue;
      group.odd.push(
        Math.abs(near.luma - luma[i]) + (Math.abs(near.cb - cb[i]) + Math.abs(near.cr - cr[i])) / 2,
      );
    }
  }
  return Math.min(
    median(outline.rough) - median(clean.rough) * VISIBLE_RATIO,
    median(outline.odd) - median(clean.odd) * VISIBLE_RATIO,
  );
}

/** Measures how far the inside drifted from its surroundings and shifts it back. */
function shiftInside(
  luma: Float32Array,
  cb: Float32Array,
  cr: Float32Array,
  kind: Uint8Array,
  width: number,
  height: number,
): void {
  const samples: { x: number; y: number; weight: number; d: [number, number, number] }[] = [];
  for (let i = 0; i < kind.length; i++) {
    if (kind[i] !== INSIDE) continue;
    const near = similarMean(i, [luma, cb, cr], kind, width, height, (n) => n === CLEAN);
    if (near.weight < 0.5) continue;
    const d: [number, number, number] = [near.luma - luma[i], near.cb - cb[i], near.cr - cr[i]];
    if (Math.abs(d[1]) > MAX_CHROMA_ERROR || Math.abs(d[2]) > MAX_CHROMA_ERROR) continue;
    samples.push({ x: i % width, y: Math.floor(i / width), weight: Math.min(near.weight, 3), d });
  }
  if (samples.length === 0) return;

  const spread = Math.max(4, width / 8);
  for (let i = 0; i < kind.length; i++) {
    if (kind[i] !== INSIDE) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    // A little resistance, so a few odd samples cannot move a whole region
    let weight = 2;
    const sum = [0, 0, 0];
    for (const s of samples) {
      const w = s.weight * Math.exp(-((s.x - x) ** 2 + (s.y - y) ** 2) / (spread * spread));
      weight += w;
      for (let c = 0; c < 3; c++) sum[c] += w * s.d[c];
    }
    luma[i] += sum[0] / weight;
    cb[i] += sum[1] / weight;
    cr[i] += sum[2] / weight;
  }
}

/**
 * Pulls each outline pixel to the similar pixels on both sides of it. A pixel
 * that belongs to a line or letter finds its match among them and barely moves.
 * One that matches nothing nearby is an error, and is compared more loosely.
 */
function mendOutline(
  luma: Float32Array,
  cb: Float32Array,
  cr: Float32Array,
  kind: Uint8Array,
  width: number,
  height: number,
): void {
  const source: [Float32Array, Float32Array, Float32Array] = [luma.slice(), cb.slice(), cr.slice()];
  const isReference = (k: number) => k !== OUTLINE;
  for (let i = 0; i < kind.length; i++) {
    if (kind[i] !== OUTLINE) continue;
    const near = similarMean(i, source, kind, width, height, isReference);
    const support = Math.min(1, near.weight / ENOUGH_SUPPORT);
    let dLuma = support * (near.luma - luma[i]);
    let dCb = support * (near.cb - cb[i]);
    let dCr = support * (near.cr - cr[i]);
    if (support < 1) {
      const loose = similarMean(i, source, kind, width, height, isReference, LONELY_LUMA);
      const share = (1 - support) * Math.min(1, loose.weight / ENOUGH_SUPPORT);
      dLuma += share * (loose.luma - luma[i]);
      dCb += share * (loose.cb - cb[i]);
      dCr += share * (loose.cr - cr[i]);
    }
    luma[i] += soften(dLuma, MAX_LUMA_ERROR);
    cb[i] += soften(dCb, MAX_CHROMA_ERROR);
    cr[i] += soften(dCr, MAX_CHROMA_ERROR);
  }
}
