/**
 * Alpha mask cache & loader.
 * Decodes base64-encoded maxChannel values into FloatMat [0.0, 1.0]
 * and provides resolution-aware dynamic interpolation.
 */

import { MASK_SOURCES } from "./masks.generated";
import type { FloatMat, LogoPlacement, WatermarkSize, WatermarkVariant } from "./types";
import { createMat, resizeAuto } from "./image-ops";
import { getWatermarkConfig } from "./config";

function decodeBase64ToFloatMat(b64: string, size: number): FloatMat {
  // Decode base64 in browser or Node.js
  let binary: string;
  if (typeof atob === "function") {
    binary = atob(b64);
  } else {
    binary = Buffer.from(b64, "base64").toString("binary");
  }

  const mat = createMat(size, size);
  const n = size * size;
  for (let i = 0; i < n; i++) {
    mat.data[i] = binary.charCodeAt(i) / 255.0;
  }
  return mat;
}

// Pre-decoded static canonical masks
const V1_SMALL = decodeBase64ToFloatMat(MASK_SOURCES.V1_SMALL.b64, MASK_SOURCES.V1_SMALL.size);
const V1_LARGE = decodeBase64ToFloatMat(MASK_SOURCES.V1_LARGE.b64, MASK_SOURCES.V1_LARGE.size);
const V2_SMALL = decodeBase64ToFloatMat(MASK_SOURCES.V2_SMALL.b64, MASK_SOURCES.V2_SMALL.size);
const V2_LARGE = decodeBase64ToFloatMat(MASK_SOURCES.V2_LARGE.b64, MASK_SOURCES.V2_LARGE.size);

// Cache for dynamic interpolated custom sizes (e.g. free-tier 48px V2, or manual regions)
const interpolationCache = new Map<string, FloatMat>();

/**
 * Returns the canonical alpha map for a given size class and profile variant.
 */
export function getAlphaMap(size: WatermarkSize, variant: WatermarkVariant): FloatMat {
  if (variant === "v2") {
    return size === "small" ? V2_SMALL : V2_LARGE;
  }
  return size === "small" ? V1_SMALL : V1_LARGE;
}

/**
 * Creates or retrieves a cached interpolated alpha map for arbitrary target dimensions.
 * Always resizes from the large 96x96 canonical source for optimal fidelity.
 */
export function createInterpolatedAlpha(
  targetWidth: number,
  targetHeight: number,
  variant: WatermarkVariant,
): FloatMat {
  const source = getAlphaMap("large", variant);
  if (targetWidth === source.width && targetHeight === source.height) {
    return source;
  }

  const cacheKey = `${variant}_${targetWidth}x${targetHeight}`;
  const cached = interpolationCache.get(cacheKey);
  if (cached) return cached;

  const interpolated = resizeAuto(source, targetWidth, targetHeight);
  interpolationCache.set(cacheKey, interpolated);
  return interpolated;
}

/**
 * Resolves the effective alpha map for an image.
 * For V2 small, 1024-class images use the canonical 36x36 mask, whereas
 * larger small outputs (such as free-tier 1376x768) scale the logo proportionally
 * to config.logoSize (e.g. 48px), so we interpolate from the 96px source.
 */
export function getEffectiveAlphaMap(
  size: WatermarkSize,
  variant: WatermarkVariant,
  imageWidth: number,
  imageHeight: number,
): FloatMat {
  const base = getAlphaMap(size, variant);

  if (size === "small" && variant === "v2") {
    const config = getWatermarkConfig(imageWidth, imageHeight, variant);
    if (config.logoSize !== base.width) {
      return createInterpolatedAlpha(config.logoSize, config.logoSize, variant);
    }
  }

  return base;
}

/** Summed-area tables of the 96x96 sources, padded with a zero row and column. */
const areaTables = new Map<WatermarkVariant, Float64Array>();

function getAreaTable(variant: WatermarkVariant): Float64Array {
  const cached = areaTables.get(variant);
  if (cached) return cached;

  const { width, height, data } = getAlphaMap("large", variant);
  const table = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += data[y * width + x];
      table[(y + 1) * (width + 1) + x + 1] = table[y * (width + 1) + x + 1] + row;
    }
  }
  areaTables.set(variant, table);
  return table;
}

/**
 * Renders the logo at a fractional position and size, which is where it ends up
 * once an image has been resized. Each output pixel averages the exact source
 * area it covers, so edge pixels get their true partial coverage.
 *
 * @returns The alpha map and the image coordinates of its top-left pixel
 */
export function renderAlphaMap(
  variant: WatermarkVariant,
  placement: LogoPlacement,
): { alphaMap: FloatMat; x: number; y: number } {
  const source = getAlphaMap("large", variant).width;
  const table = getAreaTable(variant);
  const stride = source + 1;
  const scale = source / placement.size;

  const left = Math.floor(placement.x);
  const top = Math.floor(placement.y);
  const width = Math.ceil(placement.x + placement.size) - left;
  const height = Math.ceil(placement.y + placement.size) - top;

  // Interpolating the table between entries integrates fractional source areas
  const project = (origin: number, offset: number, count: number) => {
    const index = new Int32Array(count + 1);
    const fraction = new Float64Array(count + 1);
    for (let i = 0; i <= count; i++) {
      const at = Math.max(0, Math.min(source, (origin + i - offset) * scale));
      index[i] = Math.min(source - 1, Math.floor(at));
      fraction[i] = at - index[i];
    }
    return { index, fraction };
  };
  const cols = project(left, placement.x, width);
  const rows = project(top, placement.y, height);

  const integral = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y <= height; y++) {
    const r = rows.index[y] * stride;
    const fy = rows.fraction[y];
    for (let x = 0; x <= width; x++) {
      const c = cols.index[x];
      const fx = cols.fraction[x];
      integral[y * (width + 1) + x] =
        (table[r + c] * (1 - fx) + table[r + c + 1] * fx) * (1 - fy) +
        (table[r + stride + c] * (1 - fx) + table[r + stride + c + 1] * fx) * fy;
    }
  }

  const alphaMap = createMat(width, height);
  const area = scale * scale;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * (width + 1) + x;
      const sum = integral[i + width + 2] - integral[i + width + 1] - integral[i + 1] + integral[i];
      alphaMap.data[y * width + x] = Math.max(0, sum / area);
    }
  }
  return { alphaMap, x: left, y: top };
}
