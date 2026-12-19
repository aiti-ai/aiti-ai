/**
 * aiti-editor · marked-copy rendering: draw the image plus numbered pins/boxes on a canvas
 * and return a PNG File.
 *
 * For image anchors only; text/time/page notes need no image. The long edge is capped at
 * 2048 and canvas re-encoding
 * drops EXIF and other metadata.
 */
import { boxPixel, markerPixel, type MediaNote } from "@aiti-ai/ext-shared/media-notes";

const MAX_EDGE = 2048;
const MARK_COLOR = "#e5484d";

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image load failed"));
    image.src = src;
  });
}

function markedName(name: string): string {
  const base = name.replace(/\.[a-z0-9]{1,8}$/i, "") || "image";
  return `${base}-notes.png`;
}

function drawBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  n: number,
  radius: number
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = MARK_COLOR;
  ctx.fill();
  ctx.lineWidth = Math.max(2, radius * 0.18);
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();
  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${Math.round(radius * 1.2)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(String(n), x, y + radius * 0.04);
  ctx.restore();
}

/** Draw every visual note onto the image; null when the image cannot be read or has no visual note. */
export async function renderMarkedImage(
  src: string,
  notes: readonly MediaNote[],
  name = "image.png"
): Promise<File | null> {
  const visual = notes.filter(
    (note) => note.anchor.kind === "image-point" || note.anchor.kind === "image-box" ||
      (note.anchor.kind === "media-time" && note.anchor.x !== undefined && note.anchor.y !== undefined)
  );
  if (!visual.length) return null;
  let image: HTMLImageElement;
  try {
    image = await loadImage(src);
  } catch {
    return null;
  }
  const naturalW = image.naturalWidth || image.width;
  const naturalH = image.naturalHeight || image.height;
  if (!naturalW || !naturalH) return null;

  const scale = Math.min(1, MAX_EDGE / Math.max(naturalW, naturalH));
  const width = Math.max(1, Math.round(naturalW * scale));
  const height = Math.max(1, Math.round(naturalH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, width, height);

  const unit = Math.min(width, height);
  const stroke = Math.max(2, Math.round(unit * 0.004));
  const badgeRadius = Math.max(10, Math.round(unit * 0.014));
  for (const note of visual) {
    const box = boxPixel(note.anchor, width, height);
    if (box) {
      ctx.save();
      ctx.fillStyle = "rgba(229,72,77,0.14)";
      ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.lineWidth = stroke;
      ctx.strokeStyle = MARK_COLOR;
      ctx.strokeRect(box.x, box.y, box.w, box.h);
      ctx.restore();
    }
    const point = markerPixel(note.anchor, width, height);
    if (point) drawBadge(ctx, point.x, point.y, note.n, badgeRadius);
  }

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return blob ? new File([blob], markedName(name), { type: "image/png" }) : null;
}
