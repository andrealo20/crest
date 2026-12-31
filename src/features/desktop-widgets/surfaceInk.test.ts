import { test } from "node:test";
import assert from "node:assert/strict";
import { glassInkFor } from "./surfaceInk.ts";

const wallpaper = { x: 0, y: 0, width: 700, height: 500 };

function shade(columns: readonly number[]) {
  return { width: columns.length, height: 5, light: Float32Array.from(Array.from({ length: 5 }, () => columns).flat()) };
}

test("clear glass uses light ink over a dark wallpaper and dark ink over a bright wallpaper", () => {
  assert.equal(glassInkFor(shade([0.01, 0.08, 0.04]), wallpaper, 700, 500, "dark"), "light");
  assert.equal(glassInkFor(shade([0.4, 0.5, 0.65]), wallpaper, 700, 500, "light"), "dark");
});

test("ink follows the part of the wallpaper behind the moving widget", () => {
  const split = shade([0.02, 0.02, 0.65, 0.65]);
  assert.equal(glassInkFor(split, wallpaper, 200, 200, "dark"), "light");
  assert.equal(glassInkFor(split, { ...wallpaper, x: -500 }, 200, 200, "light"), "dark");
});

test("mixed areas keep the previous ink while neither side dominates", () => {
  const mixed = shade([0.02, 0.02, 0.02, 0.02, 0.7, 0.7, 0.7]);
  assert.equal(glassInkFor(mixed, wallpaper, 700, 500, "light"), "light");
  assert.equal(glassInkFor(mixed, wallpaper, 700, 500, "dark"), "dark");
});
