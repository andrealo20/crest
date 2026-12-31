// Adapted from LiquidGlassWindows (MIT, github.com/pxlkeshi/LiquidGlassWindows, Copyright (c) 2026 pxlkeshi), src/glass.rs at 4e2c03f:
// its lens, colour split, colour and rim light, with its constants in CSS px (glassPlus.ts). Licence text in licenses/LiquidGlassWindows-MIT.txt.

import { GLASS } from "../../../notch/glass/params.ts";
import { GLASS_GLSL, type Program } from "../../../notch/glass/shader.ts";
import { GLASS_PLUS, plusSliders } from "../glassPlus.ts";
import { MAX_RECTS } from "./glassShader.ts";

const f = (v: number) => v.toFixed(5);
const a = (GLASS_PLUS.light * Math.PI) / 180, lightX = f(Math.cos(a)), lightY = f(Math.sin(a));

const barTint = `  col = clamp((l + (col - l) * P_SAT) * P_DARKEN, 0.0, 1.0);

  // The veil that rises by itself: over a light backdrop no lighter than Glass over white (uTarget), none over a dark one.
  vec3 tint = dec(uTint);
  float lc = luma(dec(raw(vec2(p.x, c.y), uVeilLod).bgr));
  float lg = P_DARKEN * mix(lc, 1.0, smoothstep(P_KNEE.x, P_KNEE.y, lc));
  col = mix(col, tint, clamp((lg - uTarget) / max(lg - luma(tint), 1e-4), 0.0, 1.0));
  // Past the copy's zone, while a grown shape waits for its new one, the tint alone over 4 px (as BAR_FS).
  vec2 uv = q * uTexScale + uTexOffset, m = min(uv, 1.0 - uv) / uTexScale;
  col = mix(tint, col, clamp(1.0 + min(m.x, m.y) / 4.0, 0.0, 1.0));`;

const desktopTint = `  col = clamp(l + (col - l) * P_SAT, 0.0, 1.0);
  // Give the glass a subtle theme tint in sRGB, then adjust only the tones that compete with the text.
  vec3 tint = uDark == 1 ? vec3(0.11, 0.135, 0.17) : vec3(0.93, 0.96, 1.0);
  col = dec(mix(enc(col), tint, uDark == 1 ? 0.20 : 0.15));
  float level = luma(col);
  if (uLightInk == 1 && level > 0.09) {
    // A soft shoulder caps highlights at 0.162 while preserving the chroma and lower tones.
    float limited = 0.09 + 0.072 * (1.0 - exp(-(level - 0.09) / 0.072));
    col *= limited / level;
  } else if (uLightInk == 0 && level < 0.38) {
    // Lift the shadows with a floor of 0.24 and join the unchanged range with slope 1.
    float lifted = 0.24 + 0.14 * pow(level / 0.38, 0.38 / 0.14);
    col = mix(col, vec3(1.0), (lifted - level) / (1.0 - level));
  }`;

/** Desktop cards specify their blur in CSS pixels. The bar uses its Frost slider. */
export function setPlusLens(
  gl: WebGL2RenderingContext, u: Program["u"], sliders: Parameters<typeof plusSliders>[0],
  scale: number, reduced: boolean, lod?: [number, number],
) {
  const s = plusSliders(sliders, scale);
  gl.uniform2f(u.uLens, s.strength, reduced ? GLASS.maxShiftReduced : 1e4);
  gl.uniform2f(u.uLod, ...(lod ?? s.lod));
  gl.uniform1f(u.uSpec, s.spec);
}

// The desktop surface clips the final composite in CSS. Match its cubic
// corners for refraction and light, without multiplying two alpha masks.
const desktopCorner = `
  vec2 corner = abs(rel) - hs + r;
  vec2 n;
  if (uContinuous && min(corner.x, corner.y) > 0.0) {
    vec2 gradient = corner * corner;
    float magnitude = max(length(gradient), 1e-6);
    float norm = pow(dot(gradient, corner), 1.0 / 3.0);
    d = (norm - r) * norm * norm / magnitude;
    n = sign(rel) * gradient / magnitude;
  } else {
    n = edgeNormal(rel, hs, r);
  }
  float cover = 1.0;`;

const barEdge = `
  float cover = clamp(0.5 - d * uDpr, 0.0, 1.0);
  if (cover <= 0.0) { o = vec4(0.0); return; }
  vec2 n = docked ? vec2(0.0, -uDocked) : edgeNormal(rel, hs, r);`;

/** The desktop takes either Explorer's live BGRA layer or an RGB wallpaper and uses light/dark glass ink. */
function glassPlusFragment(desktop: boolean): string {
  const rectangles = desktop ? 1 : MAX_RECTS;
  const tintUniforms = desktop ? `uniform int uDark;
uniform int uLightInk;
uniform bool uLive;
uniform float uGlassOpacity;` : `uniform float uVeilLod;        // the coarse read's level, for the veil that rises by itself
uniform vec3 uTint;            // --glass-tint's colour, sRGB
uniform float uTarget;         // the luminance the glass shows at most over white (glassPlus.ts plusTarget)`;
  return `#version 300 es
precision highp float;
uniform sampler2D uTex;        // the live copy, BGRA bytes uploaded as RGBA, sRGB-encoded, its mips the blur pyramid
uniform vec2 uRes;             // canvas, device px
uniform float uDpr;            // device px per CSS px
uniform vec2 uTexScale;        // uv = p * uTexScale + uTexOffset (params.ts textureMap)
uniform vec2 uTexOffset;
uniform vec4 uRects[${rectangles}];      // x, y, w, h, CSS px in the canvas (look.ts plusShapes)
uniform int uCount;
uniform float uRadius;         // the corners (look.ts barRadius), at most half the box's shorter side
uniform float uDocked;         // a docked bar: 1 only its top edge bends (a bottom bar), -1 only its bottom edge (a top bar); 0 every edge
uniform vec2 uLens;            // the lens's strength (glassPlus.ts plusSliders) and the most it may shift, CSS px
uniform vec2 uLod;             // blur level at the rim and in the middle
${tintUniforms}
${desktop ? "uniform bool uContinuous;" : ""}
uniform float uSpec;           // the rim light's strength
out vec4 o;

${GLASS_GLSL}

const float P_BAND = ${f(GLASS_PLUS.band)};
const float P_REACH = ${f(GLASS_PLUS.reach)};
const float P_CHROMA = ${f(GLASS_PLUS.chroma)};
const float P_DARKEN = ${f(GLASS_PLUS.darken)};
const float P_SAT = ${f(GLASS_PLUS.saturation)};
const vec2 P_LIGHT = vec2(${lightX}, ${lightY});
const float P_REFLECT = ${f(GLASS_PLUS.reflected)};
const float P_FOCUS = ${f(GLASS_PLUS.focus)};
const float P_HAIR = ${f(GLASS_PLUS.hairline)};
const float P_GLOW = ${f(GLASS_PLUS.glow)};
const float P_RIM = ${f(GLASS_PLUS.rim)};
const vec2 P_KNEE = vec2(${f(GLASS_PLUS.knee[0])}, ${f(GLASS_PLUS.knee[1])});

vec3 dec(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }
vec3 enc(vec3 v) { v = clamp(v, 0.0, 1.0); return mix(v * 12.92, 1.055 * pow(v, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, v)); }
vec4 raw(vec2 q, float lod) {
  vec4 pixel = textureLod(uTex, q * uTexScale + uTexOffset, lod);
  return ${desktop ? "uLive ? pixel : pixel.bgra" : "pixel"};
} // red is .b, blue .r

// The nearest shape (sdShapes' loop, keeping the closest): its centre c, half size h and corner r.
float nearest(vec2 p, out vec2 c, out vec2 h, out float r) {
  float d = 1e9;
  c = vec2(0.0); h = vec2(1.0); r = 0.0;
  for (int i = 0; i < ${rectangles}; i++) {
    if (i >= uCount) break;
    vec2 hi = 0.5 * uRects[i].zw, ci = uRects[i].xy + hi;
    float ri = min(uRadius, min(hi.x, hi.y)), di = sdRound(p, ci, hi, ri);
    if (di < d) { d = di; c = ci; h = hi; r = ri; }
  }
  return d;
}

// Outward: from the corner's centre in a corner, else the nearer side's (y on a tie).
vec2 edgeNormal(vec2 rel, vec2 h, float r) {
  vec2 s = vec2(rel.x < 0.0 ? -1.0 : 1.0, rel.y < 0.0 ? -1.0 : 1.0), q = abs(rel) - h + r;
  if (q.x > 0.0 && q.y > 0.0) return s * q / max(length(q), 1e-6);
  return q.x > q.y ? vec2(s.x, 0.0) : vec2(0.0, s.y);
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) / uDpr;
  vec2 c, hs;
  float r;
  float d = nearest(p, c, hs, r);
  bool docked = abs(uDocked) > 0.5;
  if (docked) { d = uDocked * (c.y - p.y) - hs.y; c.x = p.x; hs.x = 1e4; } // only the inner edge
  vec2 rel = p - c;
${desktop ? desktopCorner : barEdge}

  // The lens: in a band 0.3 of the shorter side, the backdrop pulled toward the centre along the radius, 1 - sqrt(1 - x^2).
  float side = 2.0 * min(hs.x, hs.y), band = P_BAND * side, inward = max(-d, 0.0);
  float x = 1.0 - clamp(inward / band, 0.0, 1.0);
  vec2 dir = docked ? vec2(0.0, -uDocked) : rel / max(length(rel), 1e-6);
  vec2 reach = vec2(min(hs.x, P_REACH * hs.y), min(hs.y, P_REACH * hs.x));
  vec2 shift = -(1.0 - sqrt(max(1.0 - x * x, 0.0))) * dir * reach * uLens.x;
  // The guard: one level per halving of the backdrop squeezed across the edge into a device px, from the first device row in. Where the
  // pull runs along the edge it shears the backdrop and squeezes nothing, so the long bands' streaks stay sharp.
  float xa = 1.0 - clamp(max(inward, 0.5 / uDpr) / band, 0.0, 1.0);
  float rho = abs(1.0 - uLens.x * dot(dir * reach, n) * xa / max(sqrt(1.0 - xa * xa), 1e-3) / band);
  float sl = length(shift);
  if (sl > uLens.y) { shift *= uLens.y / sl; rho = 0.0; } // reduced motion: a few px, no fold
  float lod = max(mix(uLod.x, uLod.y, smoothstep(0.0, 1.0, 1.0 - x)), log2(max(rho, 1.0)));

  // Red and blue apart along the radius on every covered pixel; then saturation and the darkening, in linear light.
  vec2 q = clamp(p + shift, c - hs, c + hs);
  vec2 off = dir * smoothstep(0.0, 0.02, inward / side) * P_CHROMA;
  vec3 backdrop = raw(q, lod).bgr;
  vec3 col = dec(vec3(raw(q - off, lod).b, backdrop.g, raw(q + off, lod).r));
  float l = luma(col);
${desktop ? desktopTint : barTint}

  // The rim light, about one device px, added toward white.
  if (x > 0.0) {
    float f = dot(n, P_LIGHT);
    float lobe = pow(max(f, 0.0), P_FOCUS) + P_REFLECT * pow(max(-f, 0.0), P_FOCUS);
    float lit = P_HAIR + (1.0 - P_HAIR) * min(lobe, 1.0);
    float t = inward * uDpr / P_RIM;
    ${desktop ? `// Only the refracted rim needs a separate sample of the unbent backdrop.
    backdrop = raw(p, lod).bgr;
    // Soften the first pixel on dark backgrounds.
    t /= max(1.18, 0.82 * uDpr);
    lit *= mix(0.58, 0.92, smoothstep(0.0, 0.55, l));` : ""}
    float line = t < 8.0 ? 0.85 * exp(-t * t) + 0.15 * exp(-t) : 0.0;
    col += (1.0 - col) * min(uSpec * lit * (line + P_GLOW * lobe * x * x * x), 1.0);
  }
  vec3 result = enc(col);
  ${desktop ? `// Fade the glass against the blurred backdrop, keeping the sharp desktop covered.
  result = mix(backdrop, result, uGlassOpacity);` : ""}
  o = vec4(result * cover, cover);
}`;
}

export const BAR_PLUS_FS = glassPlusFragment(false);
export const DESKTOP_PLUS_FS = glassPlusFragment(true);
