import assert from "node:assert/strict";
import { it } from "node:test";
import { uniqueCleanNames } from "../src/lib/utils/zip-names";

it("keeps simple names", () => {
  assert.deepEqual(uniqueCleanNames(["a.png", "b.c.jpg"], "png"), ["a-clean.png", "b.c-clean.png"]);
});

it("never returns the same name twice", () => {
  assert.deepEqual(
    uniqueCleanNames(["photo.png", "photo.jpg", "Photo.webp", "photo-clean-2.png"], "png"),
    ["photo-clean.png", "photo-clean-2.png", "Photo-clean-3.png", "photo-clean-2-clean.png"],
  );
  assert.deepEqual(uniqueCleanNames(["a.png", "a-clean.png", "a.jpg"], "png"), [
    "a-clean.png",
    "a-clean-clean.png",
    "a-clean-2.png",
  ]);
});
