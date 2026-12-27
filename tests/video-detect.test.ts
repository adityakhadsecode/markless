import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getRoi, getVeoWatermark, resolveBox } from "../src/lib/video/config";
import { DETECTION_FRAMES, detectVideoWatermark, getDetectionBoxes } from "../src/lib/video/detect";
import type { VideoWatermarkBox } from "../src/lib/video/types";

const WIDTH = 1280;
const HEIGHT = 720;
const GAIN = 0.6;
const SCENES = 25;

const veoBox = resolveBox(getVeoWatermark(WIDTH, HEIGHT), WIDTH, HEIGHT, {
  offsetX: -24,
  offsetY: -24,
});
const roi = getRoi(WIDTH, HEIGHT, veoBox);

/** Soft-edged four-pointed star like the Veo logo, 0..1 */
function star(box: VideoWatermarkBox): Float32Array {
  const out = new Float32Array(roi.width * roi.height);
  const r = box.size / 2;
  for (let y = 0; y < roi.height; y++) {
    for (let x = 0; x < roi.width; x++) {
      const u = Math.abs(roi.x + x + 0.5 - box.x - r) / r;
      const v = Math.abs(roi.y + y + 0.5 - box.y - r) / r;
      if (u >= 1 || v >= 1) continue;
      // Inside the curve sqrt(u) + sqrt(v) = 1, with an edge about 2px wide
      const inside = (1 - Math.sqrt(u) - Math.sqrt(v)) * r * 0.5;
      out[y * roi.width + x] = Math.max(0, Math.min(1, inside + 0.5));
    }
  }
  return out;
}

function createRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Frames of a smooth texture that drifts by `speed` px per frame. */
function scene(random: () => number, speed: number, logo: Float32Array | null, gain: number) {
  const base = 40 + random() * 140;
  const waves = Array.from({ length: 8 }, () => ({
    fx: (random() - 0.5) * 0.3,
    fy: (random() - 0.5) * 0.3,
    phase: random() * 6.28,
    size: 6 + random() * 14,
  }));
  return Array.from({ length: DETECTION_FRAMES }, (_, n) => {
    const data = new Uint8ClampedArray(roi.width * roi.height * 4).fill(255);
    for (let y = 0; y < roi.height; y++) {
      for (let x = 0; x < roi.width; x++) {
        let level = base + (random() - 0.5) * 4;
        for (const w of waves) level += w.size * Math.sin((x + n * speed) * w.fx + y * w.fy + w.phase);
        level = Math.max(0, Math.min(255, level));
        const i = y * roi.width + x;
        const a = logo ? logo[i] * gain : 0;
        const value = a * 255 + (1 - a) * level;
        data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = value;
      }
    }
    return { data, width: roi.width, height: roi.height };
  });
}

const shapes = getDetectionBoxes(veoBox).map(star);

function countFound(speed: number, box: VideoWatermarkBox | null, gain = GAIN) {
  const random = createRandom(4242);
  const logo = box && star(box);
  let found = 0;
  for (let i = 0; i < SCENES; i++) {
    const frames = scene(random, speed, logo, gain);
    if (detectVideoWatermark(frames, shapes, veoBox.size, GAIN).found) found++;
  }
  return found;
}

const moved = (dx: number): VideoWatermarkBox => ({ ...veoBox, x: veoBox.x + dx });
const resized = (size: number): VideoWatermarkBox => {
  const shift = Math.round((veoBox.size - size) / 2);
  return { x: veoBox.x + shift, y: veoBox.y + shift, size, width: size, height: size };
};

describe("video watermark detection", () => {
  for (const [label, speed] of [["moving", 7], ["still", 0]] as const) {
    it(`leaves ${label} scenes without a watermark alone`, () => {
      assert.equal(countFound(speed, null), 0);
    });
    it(`finds the watermark in ${label} scenes`, () => {
      assert.equal(countFound(speed, veoBox), SCENES);
    });
  }

  it("tolerates a weaker, stronger, smaller or slightly shifted watermark", () => {
    assert.equal(countFound(7, veoBox, 0.4), SCENES);
    assert.equal(countFound(7, veoBox, 0.85), SCENES);
    assert.equal(countFound(7, resized(44)), SCENES);
    assert.equal(countFound(7, moved(2)), SCENES);
  });

  it("finds nothing when no frame could be read", () => {
    assert.deepEqual(detectVideoWatermark([], shapes, veoBox.size, GAIN), {
      found: false,
      confidence: 0,
    });
  });
});
