/**
 * Finds the logo at any scale, for images the size table does not describe:
 * resized downloads and resolutions Gemini added later.
 *
 * Gemini always keeps the logo's margin proportional to its size, and resizing
 * an image preserves that ratio. That leaves one unknown, the scale, plus a few
 * pixels of rounding, so a full search is cheap.
 */

import type { FloatMat, LogoPlacement, WatermarkVariant } from "./types";
import { createInterpolatedAlpha, renderAlphaMap } from "./masks";
import { grayRegion } from "./image-ops";

/** Margin to the image edge, as a multiple of the logo size. */
const MARGIN_RATIO: Record<WatermarkVariant, number> = { v2: 2, v1: 2 / 3 };

const MIN_SIZE = 16;
const MAX_SIZE = 200;
/** Edge pixels compared per candidate: a quick pass over all, then a full one */
const COARSE_EDGES = 120;
const FINE_EDGES = 400;
/** Candidates per profile that are worth refining */
const REFINE_COUNT = 4;
/** Predicted edges weaker than this (in 8-bit levels) drown in noise */
const MIN_MEASURABLE_EDGE = 1.2;
/** How far a measured edge may stray from the predicted one, relative to it */
const EDGE_TOLERANCE = 0.6;
/** Placements that Gemini or a plain resize would produce win ties */
const EXPECTED_BONUS = 0.03;

export interface LocatedLogo {
  placement: LogoPlacement;
  variant: WatermarkVariant;
  /** 0..1: share of the logo's outline that looks exactly as it should */
  consensus: number;
}

interface EdgeList {
  count: number;
  dx: Int16Array;
  dy: Int16Array;
  /** Alpha and its gradient at each edge pixel */
  alpha: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
}

interface SearchArea {
  gray: FloatMat;
  /** Image coordinates of the area's top-left pixel */
  x: number;
  y: number;
}

function listEdges(alphaMap: FloatMat, limit: number): EdgeList {
  const { width, height, data } = alphaMap;
  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? 0 : data[y * width + x];

  const gradX = new Float32Array(width * height);
  const gradY = new Float32Array(width * height);
  const strength = new Float32Array(width * height);
  let strongest = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      gradX[i] = (at(x + 1, y) - at(x - 1, y)) / 2;
      gradY[i] = (at(x, y + 1) - at(x, y - 1)) / 2;
      strength[i] = Math.sqrt(gradX[i] * gradX[i] + gradY[i] * gradY[i]);
      if (strength[i] > strongest) strongest = strength[i];
    }
  }

  const outline: number[] = [];
  for (let i = 0; i < strength.length; i++) {
    if (strength[i] > strongest * 0.35) outline.push(i);
  }

  const count = Math.min(limit, outline.length);
  const edges: EdgeList = {
    count,
    dx: new Int16Array(count),
    dy: new Int16Array(count),
    alpha: new Float32Array(count),
    gx: new Float32Array(count),
    gy: new Float32Array(count),
  };
  for (let n = 0; n < count; n++) {
    const i = outline[Math.floor((n * outline.length) / count)];
    edges.dx[n] = i % width;
    edges.dy[n] = Math.floor(i / width);
    edges.gx[n] = gradX[i];
    edges.gy[n] = gradY[i];
    edges.alpha[n] = data[i];
  }
  return edges;
}

const coarseEdgeCache = new Map<string, EdgeList>();

function getCoarseEdges(variant: WatermarkVariant, size: number): EdgeList {
  const key = `${variant}_${size}`;
  let edges = coarseEdgeCache.get(key);
  if (!edges) {
    edges = listEdges(createInterpolatedAlpha(size, size, variant), COARSE_EDGES);
    coarseEdgeCache.set(key, edges);
  }
  return edges;
}

/**
 * Share of the logo's outline that is present in the image.
 *
 * White blended with alpha `a` over a background B adds an edge of
 * (1 - B) * grad(a), so direction and strength are both known in advance. Each
 * outline pixel votes by itself: text or line art crossing the logo spoils only
 * the pixels it touches, where a correlation would be swamped by it.
 */
function outlineConsensus(area: SearchArea, edges: EdgeList, x: number, y: number): number {
  const { width, height, data } = area.gray;
  const left = x - area.x;
  const top = y - area.y;
  const minEdge = MIN_MEASURABLE_EDGE / 255;
  let agreement = 0;

  for (let i = 0; i < edges.count; i++) {
    const px = left + edges.dx[i];
    const py = top + edges.dy[i];
    if (px < 1 || py < 1 || px >= width - 1 || py >= height - 1) continue;

    const p = py * width + px;
    const headroom = (1 - data[p]) / (1 - edges.alpha[i]);
    const ex = headroom * edges.gx[i];
    const ey = headroom * edges.gy[i];
    const energy = ex * ex + ey * ey;
    if (energy < minEdge * minEdge) continue;

    const ix = (data[p + 1] - data[p - 1]) / 2;
    const iy = (data[p + width] - data[p - width]) / 2;
    const along = (ix * ex + iy * ey) / energy - 1;
    const across = (ix * ey - iy * ex) / energy;
    const miss = (along * along + across * across) / (EDGE_TOLERANCE * EDGE_TOLERANCE);
    if (miss < 1) agreement += 1 - miss;
  }
  return edges.count > 0 ? agreement / edges.count : 0;
}

function getSearchArea(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxSize: number,
): SearchArea {
  const areaWidth = Math.min(width, maxSize * 3 + 8);
  const areaHeight = Math.min(height, maxSize * 3 + 8);
  const x = width - areaWidth;
  const y = height - areaHeight;
  return { gray: grayRegion(rgba, width, { x, y, width: areaWidth, height: areaHeight }).mat, x, y };
}

function measure(area: SearchArea, variant: WatermarkVariant, placement: LogoPlacement): number {
  const { alphaMap, x, y } = renderAlphaMap(variant, placement);
  return outlineConsensus(area, listEdges(alphaMap, FINE_EDGES), x, y);
}

/** Walks to the best fractional position and size near `start`. */
function refine(
  area: SearchArea,
  variant: WatermarkVariant,
  start: LogoPlacement,
): { placement: LogoPlacement; consensus: number } {
  let best = { placement: start, consensus: measure(area, variant, start) };

  for (const step of [0.5, 0.25, 0.125]) {
    for (let moved = true, rounds = 0; moved && rounds < 6; rounds++) {
      moved = false;
      const { x, y, size } = best.placement;
      const neighbours: LogoPlacement[] = [
        { x: x - step, y, size },
        { x: x + step, y, size },
        { x, y: y - step, size },
        { x, y: y + step, size },
        // Resizing around the centre keeps the two searches independent
        { x: x - step, y: y - step, size: size + step * 2 },
        { x: x + step, y: y + step, size: size - step * 2 },
      ];
      for (const placement of neighbours) {
        const consensus = measure(area, variant, placement);
        if (consensus > best.consensus + 1e-4) {
          best = { placement, consensus };
          moved = true;
        }
      }
    }
  }

  // Noise moves the best fit by a fraction of a pixel. Prefer the placements
  // that are expected in practice unless the image clearly disagrees: whole
  // pixels on an untouched image, exactly proportional margins on a resized one.
  const { x, y, size } = best.placement;
  const whole = { x: Math.round(x), y: Math.round(y), size: Math.round(size) };
  const wholeConsensus = measure(area, variant, whole);
  if (wholeConsensus >= best.consensus - EXPECTED_BONUS) {
    return { placement: whole, consensus: wholeConsensus };
  }

  let proportional = { placement: best.placement, consensus: -1 };
  for (let offset = -1; offset <= 1; offset += 0.125) {
    const candidate = size + offset;
    const reach = candidate * (1 + MARGIN_RATIO[variant]);
    const placement = {
      x: area.x + area.gray.width - reach,
      y: area.y + area.gray.height - reach,
      size: candidate,
    };
    const consensus = measure(area, variant, placement);
    if (consensus > proportional.consensus) proportional = { placement, consensus };
  }
  return proportional.consensus >= best.consensus - EXPECTED_BONUS ? proportional : best;
}

/** How much of the logo's outline is present at one known placement. */
export function measureConsensus(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  variant: WatermarkVariant,
  placement: LogoPlacement,
): number {
  const pad = 2;
  const x = Math.max(0, Math.floor(placement.x) - pad);
  const y = Math.max(0, Math.floor(placement.y) - pad);
  const right = Math.min(width, Math.ceil(placement.x + placement.size) + pad);
  const bottom = Math.min(height, Math.ceil(placement.y + placement.size) + pad);
  if (right - x < 3 || bottom - y < 3) return 0;
  const gray = grayRegion(rgba, width, { x, y, width: right - x, height: bottom - y }).mat;
  return measure({ gray, x, y }, variant, placement);
}

/** Searches the bottom-right corner for the logo at every plausible scale. */
export function locateLogo(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  variants: WatermarkVariant[] = ["v2", "v1"],
): LocatedLogo | null {
  const maxSize = Math.min(MAX_SIZE, Math.floor(Math.min(width, height) / 3));
  if (maxSize < MIN_SIZE) return null;
  const area = getSearchArea(rgba, width, height, maxSize);

  let best: LocatedLogo | null = null;
  for (const variant of variants) {
    const candidates: { placement: LogoPlacement; consensus: number }[] = [];

    for (let size = MIN_SIZE; size <= maxSize; size += size < 64 ? 1 : 2) {
      const edges = getCoarseEdges(variant, size);
      const margin = Math.round(size * MARGIN_RATIO[variant]);
      // One pixel of error in the size moves the margin by its ratio
      const drift = variant === "v2" ? 3 : 2;
      let top = { placement: { x: 0, y: 0, size }, consensus: -1 };
      for (let dy = -drift; dy <= drift; dy++) {
        for (let dx = -drift; dx <= drift; dx++) {
          const x = width - margin - size + dx;
          const y = height - margin - size + dy;
          const consensus = outlineConsensus(area, edges, x, y);
          if (consensus > top.consensus) top = { placement: { x, y, size }, consensus };
        }
      }
      candidates.push(top);
    }

    candidates.sort((a, b) => b.consensus - a.consensus);
    for (const candidate of candidates.slice(0, REFINE_COUNT)) {
      const refined = refine(area, variant, candidate.placement);
      if (!best || refined.consensus > best.consensus) best = { ...refined, variant };
    }
  }
  return best;
}
