import { freeCopy, storeCopy, type Copy } from "../../notch/glass/copy.ts";
import { textureMap, type LiveMeta } from "../../notch/glass/params.ts";
import { DOWN_FS, program } from "../../notch/glass/shader.ts";
import { GLASS_PLUS } from "../taskbar/glassPlus.ts";
import { DESKTOP_PLUS_FS, setPlusLens } from "../taskbar/window/glassPlusShader.ts";
import type { WallpaperArea } from "./surfaceInk";

interface DrawOptions {
  width: number;
  height: number;
  radius: number;
  dark: boolean;
  lightInk: boolean;
  /** Source rectangle in CSS pixels relative to the card. */
  wallpaper: WallpaperArea;
  pixelRatio: number;
  blurPx: number;
  opacity: number;
  highlight: number;
}

const ATTRS: WebGLContextAttributes = {
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  powerPreference: "low-power",
  failIfMajorPerformanceCaveat: true,
};

/** A mip texel covers 2^level source texels. Start with one texel and add the blur radius on each side.
 * Use the actual texture density: the still wallpaper can be much smaller than the screen. */
export function desktopBlurLod(blurPx: number, texelsPerPx: number, levels: number): [number, number] {
  const radius = Math.min(30, Math.max(0, blurPx)) * texelsPerPx;
  const centre = Math.min(Math.log2(1 + 2 * radius), levels - 1);
  const rim = Math.max(0, Math.log2(texelsPerPx) + GLASS_PLUS.blur);
  return [Math.min(centre, rim), centre];
}

export function createDesktopGlassRenderer(canvas: HTMLCanvasElement, live: boolean) {
  const gl = canvas.getContext("webgl2", ATTRS);
  if (!gl || gl.isContextLost()) return null;
  const main = program(gl, DESKTOP_PLUS_FS);
  if (!main) return null;
  const { p, u } = main;
  const vao = gl.createVertexArray();
  const down = live ? program(gl, DOWN_FS) : null;
  const fbo = live ? gl.createFramebuffer() : null;
  if (!vao || (live && (!down || !fbo))) {
    if (down) gl.deleteProgram(down.p);
    gl.deleteFramebuffer(fbo);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(p);
    return null;
  }

  const copy: Copy = { tex: null, w: 0, h: 0, levels: 0, meta: null };
  const maxTextureSize: number = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let lens: { scale: number; levels: number; blurPx: number; highlight: number; reduced: boolean } | undefined;
  gl.useProgram(p);
  gl.bindVertexArray(vao);
  gl.activeTexture(gl.TEXTURE0);
  gl.uniform1i(u.uTex, 0);
  gl.uniform1i(u.uCount, 1);
  gl.uniform1i(u.uLive, live ? 1 : 0);
  gl.uniform1i(u.uContinuous, CSS.supports("corner-shape", "superellipse(1.58496)") ? 1 : 0);
  gl.uniform1f(u.uDocked, 0);

  return {
    setLive(meta: LiveMeta, pixels: Uint8Array) {
      if (!down || !fbo || gl.isContextLost() || Math.max(meta.w, meta.h) > maxTextureSize) {
        throw new Error("Desktop live glass unavailable");
      }
      storeCopy(gl, { down, fbo }, copy, meta, pixels);
    },

    setWallpaper(image: HTMLImageElement) {
      const { naturalWidth: w, naturalHeight: h } = image;
      if (!w || !h || Math.max(w, h) > maxTextureSize) throw new Error("Invalid wallpaper size");
      copy.tex ??= gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, copy.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.generateMipmap(gl.TEXTURE_2D);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("Desktop glass wallpaper upload failed");
      copy.w = w;
      copy.h = h;
      copy.levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
    },

    draw({ width, height, radius, dark, lightInk, wallpaper, pixelRatio, blurPx, opacity, highlight }: DrawOptions) {
      if (gl.isContextLost() || !copy.tex) throw new Error("Desktop glass context lost");
      const pw = Math.max(1, Math.round(width * pixelRatio)), ph = Math.max(1, Math.round(height * pixelRatio));
      if (canvas.width !== pw) canvas.width = pw;
      if (canvas.height !== ph) canvas.height = ph;
      const scale = Math.min(copy.w / wallpaper.width, copy.h / wallpaper.height);
      const map = textureMap({ left: -wallpaper.x, top: -wallpaper.y }, 1, scale, { x: 0, y: 0, w: copy.w, h: copy.h });
      gl.viewport(0, 0, pw, ph);
      gl.useProgram(p);
      gl.bindVertexArray(vao);
      gl.bindTexture(gl.TEXTURE_2D, copy.tex);
      gl.uniform2f(u.uRes, pw, ph);
      gl.uniform1f(u.uDpr, pixelRatio);
      gl.uniform2f(u.uTexScale, ...map.scale);
      gl.uniform2f(u.uTexOffset, ...map.offset);
      gl.uniform4f(u["uRects[0]"] ?? u.uRects, 0, 0, pw / pixelRatio, ph / pixelRatio);
      gl.uniform1f(u.uRadius, radius);
      // Lens uniforms survive live frame uploads. Recompute only when the settings or texture density change.
      if (lens?.scale !== scale || lens.levels !== copy.levels || lens.blurPx !== blurPx ||
          lens.highlight !== highlight || lens.reduced !== reduced.matches) {
        lens = { scale, levels: copy.levels, blurPx, highlight, reduced: reduced.matches };
        const lod = desktopBlurLod(blurPx, scale, copy.levels);
        setPlusLens(gl, u, {
          glassRefraction: GLASS_PLUS.refraction, glassFrost: 0, glassRim: highlight,
        }, scale, lens.reduced, lod);
      }
      gl.uniform1i(u.uDark, dark ? 1 : 0);
      gl.uniform1i(u.uLightInk, lightInk ? 1 : 0);
      gl.uniform1f(u.uGlassOpacity, opacity / 100);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },

    dispose() {
      gl.useProgram(null);
      freeCopy(gl, copy);
      if (down) gl.deleteProgram(down.p);
      gl.deleteFramebuffer(fbo);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(p);
      // An attached canvas can be reused by StrictMode or a live/static switch.
      if (!canvas.isConnected) gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
