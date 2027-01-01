/**
 * Three-Stage Normalized Cross-Correlation (NCC) Watermark Detector,
 * verified against the brightness a real overlay must add.
 *
 * Stage 1: Spatial NCC (Diamond/star structural pattern)
 * Stage 2: Gradient NCC (Sobel edge signature)
 * Stage 3: Statistical Variance Analysis (Texture dampening detection)
 * Verification: Overlay fit (expected strength and physically possible pixels)
 *
 * Stages 1-3 are ported from allenk/GeminiWatermarkTool
 * (src/core/watermark_engine.cpp). The overlay fit replaces its spatial circuit
 * breaker and spatial rescue: NCC ignores amplitude, so any background that
 * vaguely resembles the logo passed and was then damaged by the removal.
 */

import type {
  DetectionResult,
  FloatMat,
  Rect,
  WatermarkPosition,
  WatermarkSize,
  WatermarkVariant,
} from "./types";
import { getWatermarkConfig, getWatermarkSize, V2_NATIVE_SMALL } from "./config";
import { locateLogo, measureConsensus, type LocatedLogo } from "./locate";
import { createInterpolatedAlpha, getEffectiveAlphaMap, getAlphaMap } from "./masks";
import {
  grayRegion,
  matchTemplateBest,
  sobelMagnitude,
  meanStdDev,
  subMat,
  resizeAuto,
} from "./image-ops";

/** Alpha gradients flatter than this carry no edge information. */
const MIN_ALPHA_GRADIENT_SQ = 1e-5;
/** 8-bit slack for lossy compression when testing for impossible pixels. */
const IMPOSSIBLE_PIXEL_TOLERANCE = 10;
/** Outline match at a known placement that makes a wider search pointless */
const CERTAIN_CONSENSUS = 0.6;
/** Lead a searched placement needs over the best known one, in outline match */
const SEARCH_LEAD = 0.03;
/** Confidence a searched placement needs to overrule a stronger-looking known one */
const SEARCH_MIN_CONFIDENCE = 0.25;

export interface OverlayFit {
  /** Signed correlation 0..1 between image edges and the edges the logo would add */
  edgeFit: number;
  /** 0..1: how consistent the pixels are with the logo having been blended in */
  plausibility: number;
  /** Measured logo strength relative to the given alpha map; ~1 for a real one */
  strength: number;
  /** Best top-left position, in image coordinates */
  x: number;
  y: number;
}

/** Linear ramp: 0 at `zeroAt`, 1 at `oneAt`, clamped. Works in either direction. */
function ramp(value: number, zeroAt: number, oneAt: number): number {
  return Math.max(0, Math.min(1, (value - zeroAt) / (oneAt - zeroAt)));
}

/**
 * Tests whether the known logo was really blended in, at its known strength.
 *
 * Compositing white with alpha `a` over a background B adds edges of
 * (1 - B) * grad(a). Regressing the image edges on that prediction gives a
 * strength of ~1 for a real watermark and ~0 for background texture. It also
 * means no channel can be darker than a * 255, which rules out most dark areas.
 *
 * @param gray - Grayscale search area
 * @param origin - Image coordinates of the search area's top-left pixel
 * @param expected - Expected logo top-left, in image coordinates
 * @param snap - Search radius around the expected position
 */
export function fitOverlay(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  gray: FloatMat,
  origin: { x: number; y: number },
  alphaMap: FloatMat,
  expected: { x: number; y: number },
  snap: number,
): OverlayFit {
  const { width: aw, height: ah, data: alpha } = alphaMap;
  const { width: gw, height: gh, data: g } = gray;

  let best = { edgeFit: -Infinity, strength: 0, headroom: 0, x: expected.x, y: expected.y };

  for (let dy = -snap; dy <= snap; dy++) {
    for (let dx = -snap; dx <= snap; dx++) {
      const left = expected.x + dx - origin.x;
      const top = expected.y + dy - origin.y;
      let imageEnergy = 0;
      let predictedEnergy = 0;
      let cross = 0;
      let alphaEnergy = 0;

      for (let y = 1; y < ah - 1; y++) {
        const gy = top + y;
        if (gy < 1 || gy >= gh - 1) continue;
        for (let x = 1; x < aw - 1; x++) {
          const gx = left + x;
          if (gx < 1 || gx >= gw - 1) continue;

          const ai = y * aw + x;
          const ax = (alpha[ai + 1] - alpha[ai - 1]) / 2;
          const ay = (alpha[ai + aw] - alpha[ai - aw]) / 2;
          const alphaSq = ax * ax + ay * ay;
          if (alphaSq < MIN_ALPHA_GRADIENT_SQ) continue;

          const gi = gy * gw + gx;
          const ix = (g[gi + 1] - g[gi - 1]) / 2;
          const iy = (g[gi + gw] - g[gi - gw]) / 2;
          // Distance from the unblended background to white
          const headroom = (1 - g[gi]) / (1 - alpha[ai]);
          const px = headroom * ax;
          const py = headroom * ay;

          imageEnergy += ix * ix + iy * iy;
          predictedEnergy += px * px + py * py;
          cross += ix * px + iy * py;
          alphaEnergy += alphaSq;
        }
      }

      const denom = Math.sqrt(imageEnergy * predictedEnergy);
      const edgeFit = denom > 1e-9 ? cross / denom : 0;
      if (edgeFit > best.edgeFit) {
        best = {
          edgeFit,
          strength: predictedEnergy > 1e-9 ? cross / predictedEnergy : 0,
          headroom: alphaEnergy > 0 ? Math.sqrt(predictedEnergy / alphaEnergy) : 0,
          x: expected.x + dx,
          y: expected.y + dy,
        };
      }
    }
  }

  // Share of logo pixels that are darker than the logo alone would leave them
  let impossible = 0;
  let total = 0;
  for (let y = 0; y < ah; y++) {
    const gy = best.y + y - origin.y;
    if (gy < 0 || gy >= gh) continue;
    for (let x = 0; x < aw; x++) {
      const gx = best.x + x - origin.x;
      const a = alpha[y * aw + x];
      if (gx < 0 || gx >= gw || a < 0.05) continue;
      const floor = a * 255 - IMPOSSIBLE_PIXEL_TOLERANCE;
      const p = ((best.y + y) * imageWidth + (best.x + x)) * 4;
      for (let c = 0; c < 3; c++) {
        total++;
        if (rgba[p + c] < floor) impossible++;
      }
    }
  }
  const impossibleRatio = total > 0 ? impossible / total : 1;

  const plausibility =
    ramp(best.strength, 0.3, 0.6) *
    ramp(best.strength, 2.2, 1.6) *
    ramp(impossibleRatio, 0.16, 0.08) *
    // On near-white the overlay adds only a few levels, too few to tell from noise
    ramp(best.headroom, 0.015, 0.035);

  return {
    edgeFit: Math.max(0, best.edgeFit),
    plausibility,
    strength: best.strength,
    x: best.x,
    y: best.y,
  };
}

/**
 * Detect watermark in an image for a single profile variant.
 *
 * @param exactConfig - Tests this placement instead of the size table's
 */
export function detectOneVariant(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  forceSize?: WatermarkSize | null,
  variant: WatermarkVariant = "v2",
  exactConfig?: WatermarkPosition,
): DetectionResult {
  const result: DetectionResult = {
    detected: false,
    confidence: 0,
    region: { x: 0, y: 0, width: 0, height: 0 },
    size: forceSize ?? getWatermarkSize(imageWidth, imageHeight),
    variant,
    spatialScore: 0,
    gradientScore: 0,
    varianceScore: 0,
  };

  const size = result.size;
  const config = exactConfig ?? getWatermarkConfig(imageWidth, imageHeight, variant);
  const posX = imageWidth - config.marginRight - config.logoSize;
  const posY = imageHeight - config.marginBottom - config.logoSize;

  const alphaMap = exactConfig
    ? createInterpolatedAlpha(config.logoSize, config.logoSize, variant)
    : getEffectiveAlphaMap(size, variant, imageWidth, imageHeight);
  if (exactConfig) result.placement = { x: posX, y: posY, size: config.logoSize };

  // V2 small position derives from canonical aspect ratio heuristics (~1-3px rounding noise).
  // A narrow 3px NCC snap sweep absorbs rounding drift without latching onto background artifacts.
  const needsSnap = variant === "v2" && size === "small" && !exactConfig;
  const snapPad = needsSnap ? 3 : 0;

  result.region = {
    x: posX,
    y: posY,
    width: alphaMap.width,
    height: alphaMap.height,
  };

  const x1 = Math.max(0, posX - snapPad);
  const y1 = Math.max(0, posY - snapPad);
  const x2 = Math.min(imageWidth, posX + alphaMap.width + snapPad);
  const y2 = Math.min(imageHeight, posY + alphaMap.height + snapPad);

  if (x1 >= x2 || y1 >= y2) {
    return result;
  }

  const roiRect: Rect = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  const { mat: grayF, gray8 } = grayRegion(rgba, imageWidth, roiRect);

  let alphaRegion = alphaMap;
  if (!needsSnap) {
    // Clamp alpha region if it pokes outside image bounds
    alphaRegion = subMat(alphaMap, {
      x: x1 - posX,
      y: y1 - posY,
      width: x2 - x1,
      height: y2 - y1,
    });
  }

  // =========================================================================
  // Stage 1: Spatial Structural Correlation (NCC)
  // =========================================================================
  const spatialScore = matchTemplateBest(grayF, alphaRegion).score;
  result.spatialScore = spatialScore;

  // =========================================================================
  // Stage 2: Gradient-Domain Correlation (Edge Signature)
  // =========================================================================
  const imgGMag = sobelMagnitude(grayF);
  const alphaGMag = sobelMagnitude(alphaRegion);
  const gradMatch = matchTemplateBest(imgGMag, alphaGMag);
  const gradScore = gradMatch.score;
  result.gradientScore = gradScore;

  // =========================================================================
  // Stage 3: Statistical Variance Analysis (Texture Dampening)
  // =========================================================================
  let varScore = 0.0;
  const refH = Math.min(y1, config.logoSize);

  if (refH > 8) {
    const refRect: Rect = { x: x1, y: y1 - refH, width: x2 - x1, height: refH };
    const { gray8: grayRef8 } = grayRegion(rgba, imageWidth, refRect);

    const sWm = meanStdDev(gray8).std;
    const sRef = meanStdDev(grayRef8).std;

    if (sRef > 5.0) {
      varScore = Math.max(0, Math.min(1.0, 1.0 - sWm / sRef));
    }
  }
  result.varianceScore = varScore;

  // =========================================================================
  // Heuristic Fusion: Weighted Ensemble
  // =========================================================================
  const fusedConfidence =
    spatialScore * 0.5 + // Spatial correlation is primary
    gradScore * 0.3 + // Edge signature
    varScore * 0.2; // Texture dampening

  // =========================================================================
  // Verification: Overlay Fit
  // =========================================================================
  // On busy backgrounds the NCC scores collapse while the overlay edges remain
  // measurable, so take the stronger evidence, then discount it when the pixels
  // could not have come from this watermark.
  const fit = fitOverlay(
    rgba,
    imageWidth,
    grayF,
    { x: x1, y: y1 },
    alphaMap,
    { x: posX, y: posY },
    snapPad,
  );
  const confidence = Math.min(1.0, Math.max(0, fusedConfidence, fit.edgeFit)) * fit.plausibility;

  if (fit.plausibility > 0) {
    result.region.x = fit.x;
    result.region.y = fit.y;
  }

  result.confidence = confidence;
  result.detected = confidence >= 0.25;

  return result;
}

/**
 * Outline match as a 0..1 confidence. The default 25% threshold falls at a match
 * of 0.35: the best of 528 clean crops reached 0.28, and the worst genuine
 * watermark, half covered by text, 0.46.
 */
function consensusConfidence(consensus: number): number {
  return ramp(consensus, 0.25, 0.65);
}

function toDetectionResult(located: LocatedLogo, size: WatermarkSize): DetectionResult {
  const { x, y, size: logoSize } = located.placement;
  const left = Math.floor(x);
  const top = Math.floor(y);
  return {
    detected: false,
    confidence: consensusConfidence(located.consensus),
    region: {
      x: left,
      y: top,
      width: Math.ceil(x + logoSize) - left,
      height: Math.ceil(y + logoSize) - top,
    },
    size,
    variant: located.variant,
    spatialScore: 0,
    gradientScore: located.consensus,
    varianceScore: 0,
    placement: located.placement,
  };
}

/**
 * Detects watermark, choosing the profile automatically unless one is forced.
 * Auto mode tests both V2 (Gemini 3.5+) and legacy V1 and keeps the stronger
 * match. Accepting V2 as soon as it passed the threshold misread V1 images.
 *
 * The known placements only cover images at their original resolution. Unless
 * one of them is a clear match, the corner is searched at every scale.
 */
export function detectWatermark(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  forceSize?: WatermarkSize | null,
  forceVariant?: WatermarkVariant | null,
  threshold = 0.25,
): { result: DetectionResult; usedLegacyFallback: boolean } {
  const variants: WatermarkVariant[] = forceVariant ? [forceVariant] : ["v2", "v1"];
  const known = variants.map((variant) =>
    detectOneVariant(rgba, imageWidth, imageHeight, forceSize, variant),
  );
  if (variants.includes("v2") && known[0].size === "small") {
    known.push(detectOneVariant(rgba, imageWidth, imageHeight, "small", "v2", V2_NATIVE_SMALL));
  }
  let best = known.reduce((a, b) => (b.confidence > a.confidence ? b : a));

  const knownPlacement = { x: best.region.x, y: best.region.y, size: best.region.width };
  const knownConsensus = measureConsensus(
    rgba,
    imageWidth,
    imageHeight,
    best.variant,
    knownPlacement,
  );
  best.confidence = Math.max(best.confidence, consensusConfidence(knownConsensus));

  const isCertain = best.confidence >= threshold && knownConsensus >= CERTAIN_CONSENSUS;
  if (!isCertain && !forceSize) {
    const located = locateLogo(rgba, imageWidth, imageHeight, variants);
    if (located && located.consensus > knownConsensus + SEARCH_LEAD) {
      const searched = toDetectionResult(located, best.size);
      const samePlace =
        located.variant === best.variant &&
        Math.abs(located.placement.size - knownPlacement.size) <= 2 &&
        Math.abs(located.placement.x - knownPlacement.x) <= 2 &&
        Math.abs(located.placement.y - knownPlacement.y) <= 2;
      if (samePlace) searched.confidence = Math.max(searched.confidence, best.confidence);

      if (
        searched.confidence >= SEARCH_MIN_CONFIDENCE ||
        searched.confidence > best.confidence
      ) {
        best = searched;
      }
    }
  }

  best.detected = best.confidence >= threshold;
  return {
    result: best,
    usedLegacyFallback: !forceVariant && best.detected && best.variant === "v1",
  };
}

export interface GuidedCandidate {
  x: number;
  y: number;
  scale: number;
  rawScore: number;
  adjustedScore: number;
}

/**
 * Multi-scale guided detection (Snap Engine) within a user-drawn bounding box.
 * Coarse-to-fine NCC search across variable watermark scales.
 */
export function guidedDetect(
  rgba: Uint8ClampedArray,
  imageWidth: number,
  imageHeight: number,
  searchRect: Rect,
  minSize = 16,
  maxSize = 160,
  variant: WatermarkVariant = "v2",
): {
  found: boolean;
  confidence: number;
  matchRect: Rect;
  detectedSize: number;
} {
  const x1 = Math.max(0, searchRect.x);
  const y1 = Math.max(0, searchRect.y);
  const x2 = Math.min(imageWidth, searchRect.x + searchRect.width);
  const y2 = Math.min(imageHeight, searchRect.y + searchRect.height);

  const emptyResult = {
    found: false,
    confidence: 0,
    matchRect: { x: 0, y: 0, width: 0, height: 0 },
    detectedSize: 0,
  };

  if (x2 - x1 < 8 || y2 - y1 < 8) return emptyResult;

  const boundedSearch: Rect = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  const { mat: searchGrayF } = grayRegion(rgba, imageWidth, boundedSearch);

  const clampedMin = Math.max(16, minSize);
  const clampedMax = Math.min(maxSize, Math.min(boundedSearch.width, boundedSearch.height));
  if (clampedMin > clampedMax) return emptyResult;

  const REFERENCE_SIZE = 96.0;
  const sizeAdjustedScore = (rawNcc: number, scale: number) => {
    const weight = Math.min(1.0, Math.cbrt(scale / REFERENCE_SIZE));
    return rawNcc * weight;
  };

  const largeSource = getAlphaMap("large", variant);

  // Phase 1: Coarse search
  const coarseStep = 4;
  const coarseScales: number[] = [];
  for (let s = clampedMin; s <= clampedMax; s += coarseStep) {
    coarseScales.push(s);
  }
  for (const std of [36, 48, 96]) {
    if (std >= clampedMin && std <= clampedMax && !coarseScales.some((s) => Math.abs(s - std) <= 2)) {
      coarseScales.push(std);
    }
  }
  coarseScales.sort((a, b) => a - b);

  const coarseCandidates: GuidedCandidate[] = [];

  for (const scale of coarseScales) {
    if (scale > searchGrayF.width || scale > searchGrayF.height) continue;

    const tmpl = resizeAuto(largeSource, scale, scale);
    const match = matchTemplateBest(searchGrayF, tmpl);
    const adj = sizeAdjustedScore(match.score, scale);

    if (adj > 0.08) {
      coarseCandidates.push({
        x: match.x,
        y: match.y,
        scale,
        rawScore: match.score,
        adjustedScore: adj,
      });
      coarseCandidates.sort((a, b) => b.adjustedScore - a.adjustedScore);
      if (coarseCandidates.length > 5) coarseCandidates.pop();
    }
  }

  if (coarseCandidates.length === 0) return emptyResult;

  // Phase 2: Fine refinement (+/- 10px around top candidates)
  let best: GuidedCandidate = { x: 0, y: 0, scale: 0, rawScore: -1, adjustedScore: -1 };

  for (const candidate of coarseCandidates) {
    const lo = Math.max(clampedMin, candidate.scale - 10);
    const hi = Math.min(clampedMax, candidate.scale + 10);

    for (let s = lo; s <= hi; s += 2) {
      if (s > searchGrayF.width || s > searchGrayF.height) continue;

      const tmpl = resizeAuto(largeSource, s, s);
      const match = matchTemplateBest(searchGrayF, tmpl);
      const adj = sizeAdjustedScore(match.score, s);

      if (adj > best.adjustedScore) {
        best = { x: match.x, y: match.y, scale: s, rawScore: match.score, adjustedScore: adj };
      }
    }
  }

  if (best.adjustedScore > 0.08) {
    return {
      found: true,
      confidence: best.adjustedScore,
      matchRect: {
        x: boundedSearch.x + best.x,
        y: boundedSearch.y + best.y,
        width: best.scale,
        height: best.scale,
      },
      detectedSize: best.scale,
    };
  }

  return emptyResult;
}
