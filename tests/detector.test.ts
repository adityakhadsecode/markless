import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getWatermarkConfig, getWatermarkSize } from "../src/lib/watermark/config";
import { processImage } from "../src/lib/watermark/engine";
import { getEffectiveAlphaMap } from "../src/lib/watermark/masks";
import type { WatermarkVariant } from "../src/lib/watermark/types";

const SIZES = [
  [1024, 1024],
  [1376, 768],
  [1600, 1200],
] as const;
const SAMPLES_PER_SIZE = 30;
/** The bottom-right area that holds every watermark position. */
const PATCH = 400;

function createRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Smooth multi-scale noise: the kind of soft blobs that resemble the logo. */
function texturedImage(width: number, height: number, random: () => number) {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  const base = 40 + random() * 140;
  const layers = [96, 48, 24].map((cell) => {
    const n = Math.ceil(PATCH / cell) + 2;
    return { cell, n, values: Float32Array.from({ length: n * n }, random) };
  });

  for (let y = 0; y < PATCH; y++) {
    for (let x = 0; x < PATCH; x++) {
      let sum = 0;
      let weight = 0;
      for (const { cell, n, values } of layers) {
        const ix = Math.floor(x / cell);
        const iy = Math.floor(y / cell);
        const fx = (x % cell) / cell;
        const fy = (y % cell) / cell;
        const u = fx * fx * (3 - 2 * fx);
        const v = fy * fy * (3 - 2 * fy);
        const at = (cx: number, cy: number) => values[(iy + cy) * n + ix + cx];
        sum +=
          cell *
          ((at(0, 0) * (1 - u) + at(1, 0) * u) * (1 - v) + (at(0, 1) * (1 - u) + at(1, 1) * u) * v);
        weight += cell;
      }
      const level = base + (sum / weight - 0.5) * 220;
      const p = ((height - PATCH + y) * width + (width - PATCH + x)) * 4;
      rgba[p] = level + 5;
      rgba[p + 1] = level;
      rgba[p + 2] = level - 8;
    }
  }
  return rgba;
}

function addWatermark(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  variant: WatermarkVariant,
  drift = { x: 0, y: 0 },
) {
  const rgba = source.slice();
  const config = getWatermarkConfig(width, height, variant);
  const mask = getEffectiveAlphaMap(getWatermarkSize(width, height), variant, width, height);
  const left = width - config.marginRight - config.logoSize + drift.x;
  const top = height - config.marginBottom - config.logoSize + drift.y;
  for (let y = 0; y < mask.height; y++) {
    for (let x = 0; x < mask.width; x++) {
      const alpha = mask.data[y * mask.width + x];
      const p = ((top + y) * width + left + x) * 4;
      for (let c = 0; c < 3; c++) {
        rgba[p + c] = Math.round(alpha * 255 + (1 - alpha) * rgba[p + c]);
      }
    }
  }
  return { rgba, left, top };
}

for (const [width, height] of SIZES) {
  describe(`detector at ${width}x${height}`, () => {
    const random = createRandom(width * 31 + height);
    const images = Array.from({ length: SAMPLES_PER_SIZE }, () =>
      texturedImage(width, height, random),
    );

    it("leaves images without a watermark untouched", () => {
      const altered = images.filter(
        (image) => processImage(image.slice(), width, height).status === "removed",
      );
      assert.equal(altered.length, 0);
    });

    for (const variant of ["v1", "v2"] as const) {
      it(`identifies ${variant} watermarks as ${variant}`, () => {
        for (const image of images) {
          const { rgba, left, top } = addWatermark(image, width, height, variant);
          const result = processImage(rgba, width, height);
          assert.equal(result.status, "removed");
          assert.equal(result.variant, variant);
          assert.deepEqual([result.region?.x, result.region?.y], [left, top]);
        }
      });
    }
  });
}

it("follows small V2 watermarks that drifted by a rounding error", () => {
  const random = createRandom(7);
  for (let i = 0; i < SAMPLES_PER_SIZE; i++) {
    const image = texturedImage(1024, 1024, random);
    const drift = { x: (i % 5) - 2, y: ((i * 3) % 5) - 2 };
    const { rgba, left, top } = addWatermark(image, 1024, 1024, "v2", drift);
    const result = processImage(rgba, 1024, 1024);
    assert.deepEqual([result.region?.x, result.region?.y], [left, top]);
  }
});
