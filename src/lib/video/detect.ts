/**
 * Decides whether a video carries a watermark at the tuner's position.
 *
 * The watermark stays put while the scene moves, so averaging frames fades the
 * background and keeps the watermark. The average is then tested with the same
 * overlay fit the image detector uses.
 */

import type { FloatMat, Rect } from "../watermark/types";
import { fitOverlay } from "../watermark/detector";
import { grayRegion } from "../watermark/image-ops";
import type { VideoWatermarkBox } from "./types";

/** Frames sampled evenly across the video */
export const DETECTION_FRAMES = 12;
const DETECTION_THRESHOLD = 0.35;

/**
 * Sizes to try, relative to the tuner's. Veo marks vary a little (44px and 48px
 * at 720p), and wrongly skipping a marked video is worse than a rough match.
 */
const SIZE_CANDIDATES = [1, 0.92, 1.08, 0.84, 1.16];

/** The boxes to test, all sharing the centre of the tuner's box. */
export function getDetectionBoxes(wm: VideoWatermarkBox): VideoWatermarkBox[] {
  return SIZE_CANDIDATES.map((scale) => {
    const size = Math.round(wm.size * scale);
    const x = Math.round(wm.x + (wm.size - size) / 2);
    const y = Math.round(wm.y + (wm.size - size) / 2);
    return { size, x, y, width: size, height: size };
  });
}

function scaleAlpha(shape: Float32Array, { width, height }: Rect, gain: number): FloatMat {
  return { width, height, data: shape.map((a) => Math.min(a * gain, 0.99)) };
}

/**
 * @param frames - The same region cropped from each sampled frame
 * @param shapes - Watermark alpha in that region at gain 1, one per size to try
 * @param markSize - Watermark size in pixels
 * @param gain - Strength set in the tuner; the real one may differ
 */
export function detectVideoWatermark(
  frames: Pick<ImageData, "data" | "width" | "height">[],
  shapes: Float32Array[],
  markSize: number,
  gain: number,
): { found: boolean; confidence: number } {
  if (frames.length === 0) return { found: false, confidence: 0 };
  const { width, height } = frames[0];
  const region: Rect = { x: 0, y: 0, width, height };

  const sum = new Float32Array(width * height * 4);
  for (const { data } of frames) {
    for (let i = 0; i < sum.length; i++) sum[i] += data[i];
  }
  const mean = new Uint8ClampedArray(sum.length);
  for (let i = 0; i < sum.length; i++) mean[i] = sum[i] / frames.length;
  const { mat: gray } = grayRegion(mean, width, region);

  // Tolerate rounding of the position, but not a mark somewhere else: removing
  // it at the tuner's position would only add damage.
  const snap = Math.max(2, Math.round(markSize / 12));

  let confidence = 0;
  for (const shape of shapes) {
    // The first pass measures the strength, the second tests with that strength
    const rough = fitOverlay(mean, width, gray, region, scaleAlpha(shape, region, gain), region, snap);
    const measuredGain = gain * Math.max(0.5, Math.min(2, rough.strength));
    const fit = fitOverlay(mean, width, gray, region, scaleAlpha(shape, region, measuredGain), rough, 1);
    confidence = Math.max(confidence, fit.edgeFit * fit.plausibility);
  }
  return { found: confidence >= DETECTION_THRESHOLD, confidence };
}
