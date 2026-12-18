/**
 * Client-side clean-up of a staff signature before upload (Staff Details ›
 * Signature). Signatures are dark ink on white or light paper, scanned or
 * photographed. The processor:
 *   1. makes the paper transparent: each pixel's alpha comes from how much
 *      darker it is than the paper around it (paperLevels: the paper's
 *      brightness per area, since a phone photo's "white" is often grey
 *      and unevenly lit). Paper goes transparent; dark ink stays opaque,
 *      with a soft ramp between so the stroke edges stay smooth;
 *   2. trims to the ink's bounding box, with a small margin;
 *   3. caps the size (MAX_WIDTH × MAX_HEIGHT, aspect kept, never upscaled);
 *   4. returns a transparent PNG File for the normal staff_signature upload.
 * The backend accepts PNG for staff_signature (file-policy.ts: "PNG keeps
 * transparent signatures"), ≤ 2 MB.
 *
 * Light backgrounds only: a coloured or patterned background isn't removed.
 * The pixel step (cleanSignaturePixels) is pure, so it can be checked
 * without a browser; the canvas steps around it need one.
 */

/** Long-edge cap for the working canvas, so a 12-megapixel phone photo doesn't hold a huge buffer. */
const WORK_MAX_EDGE = 2000;
/** The stored PNG's cap. Reports print signatures about 36 px tall, so this leaves room for print resolution. */
export const SIGNATURE_MAX_WIDTH = 800;
export const SIGNATURE_MAX_HEIGHT = 300;
/** A pixel counts as ink for the bounding box at this alpha or more (ignores faint paper texture). */
const INK_ALPHA = 48;
/** A row or column needs this many ink pixels to count, so a lone speck of dust doesn't stretch the box. */
const MIN_INK_PER_LINE = 2;

export type SignatureBounds = { x: number; y: number; width: number; height: number };

export type SignatureResult =
  | { ok: true; file: File; width: number; height: number }
  | { ok: false; reason: "unreadable" | "noInk" };

function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** A pixel at this share of the local paper's brightness or more is paper (fully transparent)… */
export const PAPER_RATIO = 0.9;
/** …and at this share or less it's ink (fully opaque); a linear ramp between keeps stroke edges smooth. */
export const INK_RATIO = 0.6;

/**
 * The paper's brightness around every pixel. A phone photo is rarely lit
 * evenly (one side of the page greyer than the other), so one level for the
 * whole image leaves the darker side as a grey haze. The image is cut into
 * tiles; each tile's paper level is its 90th-percentile luminance (a
 * signature is thin strokes, so most of any tile is paper), and each
 * pixel's level is blended from the four nearest tile centres.
 */
export function paperLevels(lum: Float32Array, width: number, height: number): Float32Array {
  const tile = Math.max(16, Math.round(Math.max(width, height) / 24));
  const cols = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const grid = new Float32Array(cols * rows);
  const histogram = new Uint32Array(256);
  for (let ty = 0; ty < rows; ty += 1) {
    for (let tx = 0; tx < cols; tx += 1) {
      histogram.fill(0);
      let count = 0;
      for (let y = ty * tile; y < Math.min(height, (ty + 1) * tile); y += 1) {
        for (let x = tx * tile; x < Math.min(width, (tx + 1) * tile); x += 1) {
          histogram[Math.min(255, Math.round(lum[y * width + x]))] += 1;
          count += 1;
        }
      }
      let seen = 0;
      let level = 255;
      for (let v = 0; v < 256; v += 1) {
        seen += histogram[v];
        if (seen >= count * 0.9) {
          level = v;
          break;
        }
      }
      grid[ty * cols + tx] = level;
    }
  }
  const levels = new Float32Array(width * height);
  const at = (tx: number, ty: number) => grid[Math.min(rows - 1, Math.max(0, ty)) * cols + Math.min(cols - 1, Math.max(0, tx))];
  for (let y = 0; y < height; y += 1) {
    const fy = (y + 0.5) / tile - 0.5;
    const ty = Math.floor(fy);
    const wy = fy - ty;
    for (let x = 0; x < width; x += 1) {
      const fx = (x + 0.5) / tile - 0.5;
      const tx = Math.floor(fx);
      const wx = fx - tx;
      const top = at(tx, ty) * (1 - wx) + at(tx + 1, ty) * wx;
      const bottom = at(tx, ty + 1) * (1 - wx) + at(tx + 1, ty + 1) * wx;
      levels[y * width + x] = top * (1 - wy) + bottom * wy;
    }
  }
  return levels;
}

/**
 * In place: sets each pixel's alpha from how much darker it is than the
 * paper around it (paper → 0, ink → opaque) and returns the ink's
 * bounding box, or null when there's no ink. Expects an opaque image (the
 * caller puts the picture on white first, so a PNG that's already
 * transparent reads as ink on white paper).
 */
export function cleanSignaturePixels(data: Uint8ClampedArray, width: number, height: number): SignatureBounds | null {
  const lum = new Float32Array(width * height);
  for (let p = 0; p < lum.length; p += 1) lum[p] = luminance(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]);
  const paper = paperLevels(lum, width, height);
  const rowInk = new Uint32Array(height);
  const colInk = new Uint32Array(width);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      const ratio = paper[p] > 0 ? lum[p] / paper[p] : 1;
      const ink = ratio >= PAPER_RATIO ? 0 : ratio <= INK_RATIO ? 1 : (PAPER_RATIO - ratio) / (PAPER_RATIO - INK_RATIO);
      const alpha = Math.round(ink * data[p * 4 + 3]);
      data[p * 4 + 3] = alpha;
      if (alpha >= INK_ALPHA) {
        rowInk[y] += 1;
        colInk[x] += 1;
      }
    }
  }

  const first = (counts: Uint32Array) => counts.findIndex((n) => n >= MIN_INK_PER_LINE);
  const last = (counts: Uint32Array) => {
    for (let i = counts.length - 1; i >= 0; i -= 1) if (counts[i] >= MIN_INK_PER_LINE) return i;
    return -1;
  };
  const top = first(rowInk);
  const left = first(colInk);
  if (top < 0 || left < 0) return null;
  const bottom = last(rowInk);
  const right = last(colInk);

  // A small margin so anti-aliased stroke ends aren't clipped.
  const pad = Math.max(4, Math.round(Math.max(right - left, bottom - top) * 0.03));
  const x = Math.max(0, left - pad);
  const y = Math.max(0, top - pad);
  return { x, y, width: Math.min(width, right + pad + 1) - x, height: Math.min(height, bottom + pad + 1) - y };
}

/** Fits width × height inside maxWidth × maxHeight, aspect kept, never upscaled. */
export function fitWithin(width: number, height: number, maxWidth: number, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function decode(file: File): Promise<ImageBitmap | HTMLImageElement | null> {
  if (typeof createImageBitmap === "function") {
    try {
      // from-image: a phone photo's EXIF rotation is applied.
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      // Fall through to an <img>, which some browsers decode more formats with.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasOf(width: number, height: number): CanvasRenderingContext2D | null {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d", { willReadFrequently: true });
}

function pngBlob(context: CanvasRenderingContext2D): Promise<Blob | null> {
  return new Promise((resolve) => context.canvas.toBlob(resolve, "image/png"));
}

/** The upload's file name: the picked file's name as .png, marked as the processed signature. */
function signatureFileName(original: string): string {
  const base = original.replace(/\.[^.]+$/, "").trim() || "signature";
  return `${base}-signature.png`;
}

/** Picked image → trimmed, transparent, size-capped PNG. Browser only. */
export async function processSignatureImage(file: File): Promise<SignatureResult> {
  const source = await decode(file);
  if (!source) return { ok: false, reason: "unreadable" };
  const sourceWidth = "naturalWidth" in source ? source.naturalWidth : source.width;
  const sourceHeight = "naturalHeight" in source ? source.naturalHeight : source.height;
  if (!sourceWidth || !sourceHeight) return { ok: false, reason: "unreadable" };

  const work = fitWithin(sourceWidth, sourceHeight, WORK_MAX_EDGE, WORK_MAX_EDGE);
  const workContext = canvasOf(work.width, work.height);
  if (!workContext) return { ok: false, reason: "unreadable" };
  // On white first: an already transparent PNG then reads as ink on white paper.
  workContext.fillStyle = "#ffffff";
  workContext.fillRect(0, 0, work.width, work.height);
  workContext.drawImage(source, 0, 0, work.width, work.height);
  if ("close" in source) source.close();

  const pixels = workContext.getImageData(0, 0, work.width, work.height);
  const bounds = cleanSignaturePixels(pixels.data, work.width, work.height);
  if (!bounds) return { ok: false, reason: "noInk" };
  workContext.putImageData(pixels, 0, 0);

  const out = fitWithin(bounds.width, bounds.height, SIGNATURE_MAX_WIDTH, SIGNATURE_MAX_HEIGHT);
  const outContext = canvasOf(out.width, out.height);
  if (!outContext) return { ok: false, reason: "unreadable" };
  outContext.imageSmoothingQuality = "high";
  outContext.drawImage(workContext.canvas, bounds.x, bounds.y, bounds.width, bounds.height, 0, 0, out.width, out.height);

  const blob = await pngBlob(outContext);
  if (!blob) return { ok: false, reason: "unreadable" };
  return { ok: true, file: new File([blob], signatureFileName(file.name), { type: "image/png" }), width: out.width, height: out.height };
}
