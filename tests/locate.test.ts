import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { removeWatermarkAlphaBlend } from "../src/lib/watermark/blender";
import { processImage } from "../src/lib/watermark/engine";
import { locateLogo } from "../src/lib/watermark/locate";
import { renderAlphaMap } from "../src/lib/watermark/masks";
import type { LogoPlacement, WatermarkVariant } from "../src/lib/watermark/types";

/** Flat poster-like background with thin lines and blocks crossing the corner. */
function poster(width: number, height: number, lines = true) {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const right = width - x;
      const bottom = height - y;
      let color = [30 + x / width / 0.1, 55 + (y / height) * 20, 70];
      if (lines && (right + bottom * 2) % 61 < 2) color = [200, 170, 90];
      if (lines && bottom % 47 < 9 && right % 13 < 4) color = [250, 250, 250];
      rgba.set(color, p);
    }
  }
  return rgba;
}

function stamp(
  source: Uint8ClampedArray,
  width: number,
  variant: WatermarkVariant,
  placement: LogoPlacement,
) {
  const rgba = source.slice();
  const { alphaMap, x: left, y: top } = renderAlphaMap(variant, placement);
  for (let y = 0; y < alphaMap.height; y++) {
    for (let x = 0; x < alphaMap.width; x++) {
      const alpha = alphaMap.data[y * alphaMap.width + x];
      const p = ((top + y) * width + left + x) * 4;
      for (let c = 0; c < 3; c++) {
        rgba[p + c] = Math.round(alpha * 255 + (1 - alpha) * rgba[p + c]);
      }
    }
  }
  return rgba;
}

/**
 * Stand-in for JPEG and WebP: smears sharp edges a little and keeps one coarsely
 * rounded colour per 2x2 block.
 */
function compress(rgba: Uint8ClampedArray, width: number, height: number) {
  const out = rgba.slice();
  const luma = (p: number) => 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  const smeared = (x: number, y: number) => {
    let sum = 0;
    let count = 0;
    for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
        sum += luma((ny * width + nx) * 4);
        count++;
      }
    }
    return luma((y * width + x) * 4) * 0.6 + (sum / count) * 0.4;
  };
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const block = [0, 1, width, width + 1].map((o) => (y * width + x + o) * 4);
      const colour = (c: number) =>
        Math.round(block.reduce((sum, p) => sum + rgba[p + c] - luma(p), 0) / 4 / 10) * 10;
      const red = colour(0);
      const blue = colour(2);
      block.forEach((p, i) => {
        const level = smeared(x + (i % 2), y + (i >> 1));
        out[p] = level + red;
        out[p + 1] = level - (0.299 * red + 0.114 * blue) / 0.587;
        out[p + 2] = level + blue;
      });
    }
  }
  return out;
}

function meanError(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  { x, y, size }: LogoPlacement,
) {
  let sum = 0;
  let count = 0;
  for (let row = Math.floor(y); row < y + size; row++) {
    for (let col = Math.floor(x); col < x + size; col++) {
      const p = (row * width + col) * 4;
      for (let c = 0; c < 3; c++) {
        sum += Math.abs(a[p + c] - b[p + c]);
        count++;
      }
    }
  }
  return sum / count;
}

/** Gemini keeps the margin proportional to the logo: 2x for V2, 2/3x for V1. */
function proportional(width: number, height: number, size: number, variant: WatermarkVariant) {
  const reach = size * (variant === "v2" ? 3 : 5 / 3);
  return { x: width - reach, y: height - reach, size };
}

describe("logo at a scale the size table does not know", () => {
  const cases: [string, number, number, WatermarkVariant, number][] = [
    ["a 4:3 image at its original size", 1152, 864, "v2", 48],
    ["a 4:1 banner at its original size", 2048, 512, "v2", 48],
    ["a 4:1 banner resized from 2048x512", 1600, 400, "v2", 37.5],
    ["a large image resized to 2000px", 2000, 1116, "v2", (96 * 2000) / 2752],
    ["a small legacy image", 640, 357, "v1", (96 * 640) / 2752],
    ["a legacy image resized to 1600px", 1600, 893, "v1", (96 * 1600) / 2752],
  ];

  for (const [name, width, height, variant, size] of cases) {
    it(`cleans ${name}`, () => {
      const clean = poster(width, height);
      const placement = proportional(width, height, size, variant);
      const rgba = stamp(clean, width, variant, placement);
      const result = processImage(rgba, width, height);

      assert.equal(result.status, "removed");
      assert.equal(result.variant, variant);
      const found = result.detection?.placement;
      assert.ok(found, "should report where the logo was");
      assert.ok(Math.abs(found.size - size) < 0.5, `size ${found.size}, expected ${size}`);
      assert.ok(Math.abs(found.x - placement.x) < 0.5, `x ${found.x}, expected ${placement.x}`);
      const error = meanError(rgba, clean, width, placement);
      assert.ok(error < 2, `mean error ${error.toFixed(2)}`);
    });
  }

  it("finds nothing in the same images without a logo", () => {
    for (const [, width, height] of cases) {
      const clean = poster(width, height);
      const rgba = clean.slice();
      assert.equal(processImage(rgba, width, height).status, "skipped");
      assert.deepEqual(rgba, clean);
    }
  });

  it("copes with images too small to hold a logo", () => {
    assert.equal(locateLogo(poster(40, 30), 40, 30), null);
    assert.equal(processImage(poster(40, 30), 40, 30).status, "skipped");
  });
});

describe("compression repair", () => {
  const [width, height] = [1152, 864];
  const placement = proportional(width, height, 48, "v2");

  it("leaves the exact result of an uncompressed image alone", () => {
    const clean = poster(width, height, false);
    const rgba = stamp(clean, width, "v2", placement);
    const result = processImage(rgba, width, height);
    assert.equal(result.status, "removed");
    assert.equal(result.repaired, false);
    assert.ok(meanError(rgba, clean, width, placement) < 0.6);
  });

  it("gets closer to the original than the reverse blend alone", () => {
    const clean = poster(width, height, false);
    const expected = compress(clean, width, height);
    const source = compress(stamp(clean, width, "v2", placement), width, height);

    const blendOnly = source.slice();
    const logo = renderAlphaMap("v2", placement);
    removeWatermarkAlphaBlend(blendOnly, width, height, logo.alphaMap, logo);
    const before = meanError(blendOnly, expected, width, placement);

    const rgba = source.slice();
    const result = processImage(rgba, width, height);
    const after = meanError(rgba, expected, width, placement);

    assert.equal(result.repaired, true);
    assert.ok(after < before * 0.95, `${after.toFixed(2)} after, ${before.toFixed(2)} before`);
  });
});
