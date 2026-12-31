import { luminance } from "../themes/color.ts";

export type GlassInk = "light" | "dark";
export interface WallpaperArea { x: number; y: number; width: number; height: number }
export interface WallpaperSample { width: number; height: number; light: Float32Array }

const SAMPLE_EDGE = 64;

/** The live copy is BGRA. Sample only the grid used by glassInkFor, before
 * WebView2 releases the shared buffer. A transparent shell has no backdrop. */
export function sampleLive({ w, h }: { w: number; h: number }, data: Uint8Array): WallpaperSample | null {
  const width = 7, height = 5;
  const light = new Float32Array(width * height);
  let opaque = 0;
  for (let i = 0; i < light.length; i++) {
    const x = Math.floor((i % width + 0.5) * w / width);
    const y = Math.floor((Math.floor(i / width) + 0.5) * h / height);
    const p = (y * w + x) * 4;
    if (data[p + 3] > 240) opaque++;
    light[i] = luminance({ r: data[p + 2], g: data[p + 1], b: data[p], a: 1 });
  }
  return opaque >= light.length * .9 ? { width, height, light } : null;
}

/** Keep a tiny analysis copy. The glass still renders from the original wallpaper texture. */
export function sampleWallpaper(image: HTMLImageElement): WallpaperSample | null {
  const thumbnail = document.createElement("canvas");
  thumbnail.width = thumbnail.height = SAMPLE_EDGE;
  const ctx = thumbnail.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, SAMPLE_EDGE, SAMPLE_EDGE);
  const { data } = ctx.getImageData(0, 0, SAMPLE_EDGE, SAMPLE_EDGE);
  const light = new Float32Array(SAMPLE_EDGE ** 2);
  for (let i = 0; i < light.length; i++) {
    const p = i * 4;
    light[i] = luminance({ r: data[p], g: data[p + 1], b: data[p + 2], a: 1 });
  }
  return { width: SAMPLE_EDGE, height: SAMPLE_EDGE, light };
}

/** Use most of the content area to choose ink; a narrow dead band keeps it steady during slow drags. */
export function glassInkFor(
  sample: WallpaperSample,
  wallpaper: WallpaperArea,
  width: number,
  height: number,
  previous: GlassInk,
): GlassInk {
  let bright = 0;
  const columns = 7, rows = 5;
  for (let iy = 0; iy < rows; iy++) {
    const y = Math.floor(((iy + 0.5) * height / rows - wallpaper.y) / wallpaper.height * sample.height);
    const row = Math.max(0, Math.min(sample.height - 1, y)) * sample.width;
    for (let ix = 0; ix < columns; ix++) {
      const x = Math.floor(((ix + 0.5) * width / columns - wallpaper.x) / wallpaper.width * sample.width);
      const at = row + Math.max(0, Math.min(sample.width - 1, x));
      if (sample.light[at] >= 0.16) bright++;
    }
  }
  const brightShare = bright / (columns * rows);
  return brightShare >= 0.60 ? "dark" : brightShare <= 0.40 ? "light" : previous;
}
