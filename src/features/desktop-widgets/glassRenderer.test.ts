import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DESKTOP_PLUS_FS } from "../taskbar/window/glassPlusShader.ts";
import { desktopBlurLod } from "./glassRenderer.ts";

const glass = readFileSync(new URL("./DesktopWidgetGlass.tsx", import.meta.url), "utf8");

test("brief pauses keep the canvas, sleep or zero blur and opacity detach it", () => {
  assert.match(glass, /const hidden = prefs\.opacity === 0 && prefs\.blur === 0;/);
  assert.match(glass, /const dormant = sleeping \|\| hidden;/);
  assert.match(glass, /!dormant && <canvas ref=\{canvas\}/);
  assert.match(glass, /if \(dormant\) return;[\s\S]*?renderer\?\.dispose\(\);[\s\S]*?\[live, dormant\]\);/);
  const renderer = readFileSync(new URL("./glassRenderer.ts", import.meta.url), "utf8");
  assert.match(renderer, /if \(!canvas\.isConnected\) gl\.getExtension\("WEBGL_lose_context"\)\?\.loseContext\(\);/);
});

test("wallpaper polling stops on pause and checks immediately on resume, even on battery", () => {
  assert.match(glass, /if \(live \|\| dormant \|\| paused\) return;\s+refreshWallpaper\.current\(true\);/);
  assert.match(glass, /window\.clearInterval\(timer\);\s+\}, \[live, dormant, paused, refreshInterval\]\);/);
  assert.match(glass, /await decoded\.decode\(\);\s+if \(inactive\(\)\) return;/);
});

test("desktop opacity fades the glass over the blurred sample without fading the entire canvas", () => {
  const css = readFileSync(new URL("./window.css", import.meta.url), "utf8");
  assert.match(css, /\.desktop-widget-glass\[data-rendered\] > canvas\s*\{[^}]*opacity:\s*1;/);
  assert.match(DESKTOP_PLUS_FS, /raw\(p, lod\)/);
  assert.match(DESKTOP_PLUS_FS, /mix\(backdrop, result, uGlassOpacity\)/);
});

test("every blur step widens the desktop sample on live captures and downscaled wallpapers", () => {
  for (const scale of [1280 / 3840, 1280 / 1920, 1, 1.25, 1.5, 2, 3]) {
    assert.deepEqual(desktopBlurLod(0, scale, 10), [0, 0]);
    let previous = 0;
    for (let blur = 1; blur <= 30; blur++) {
      const [rim, centre] = desktopBlurLod(blur, scale, 10);
      assert.ok(centre > previous);
      assert.ok(rim >= 0 && rim < centre);
      const radiusPx = (2 ** centre - 1) / (2 * scale);
      assert.ok(Math.abs(radiusPx - blur) < 1e-6);
      previous = centre;
    }
  }
});

test("the desktop keeps its fine rim and never requests an unavailable mip", () => {
  assert.equal(desktopBlurLod(30, 2, 9)[0], 1.5);
  assert.deepEqual(desktopBlurLod(30, 2, 5), [1.5, 4]);
  assert.deepEqual(desktopBlurLod(30, 2, 1), [0, 0]);
});
