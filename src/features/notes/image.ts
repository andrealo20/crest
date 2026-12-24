// Compresses user-picked, pasted, or dropped images to a compact local data URL for storage inside a note.

import { MAX_IMAGE_DATA_LEN } from "./model";

const MAX_DIM = 960;

/** Scales and compresses an image Blob or raw `data:image/...` URL to fit within MAX_IMAGE_DATA_LEN, or null if unreadable. */
export async function compressNoteImage(source: Blob | string): Promise<string | null> {
  const isBlob = typeof source !== "string";
  if (isBlob) {
    if (!source.type.startsWith("image/")) return null;
  } else if (!source.startsWith("data:image/")) {
    return null;
  }
  const url = isBlob ? URL.createObjectURL(source) : source;
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    const w0 = img.naturalWidth || img.width;
    const h0 = img.naturalHeight || img.height;
    if (!w0 || !h0) return null;
    const ratio = Math.min(1, MAX_DIM / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * ratio));
    const h = Math.max(1, Math.round(h0 * ratio));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);

    for (const quality of [0.82, 0.65, 0.45]) {
      const webp = canvas.toDataURL("image/webp", quality);
      if (webp.startsWith("data:image/webp") && webp.length <= MAX_IMAGE_DATA_LEN) return webp;
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (jpeg.startsWith("data:image/jpeg") && jpeg.length <= MAX_IMAGE_DATA_LEN) return jpeg;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (isBlob) URL.revokeObjectURL(url);
  }
}
