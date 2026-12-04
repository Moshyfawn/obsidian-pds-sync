export interface ImageSize {
  width: number;
  height: number;
}

export function imageSize(bytes: Uint8Array): ImageSize | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, length: number) =>
    String.fromCodePoint(...bytes.subarray(at, at + length));
  const size = (width: number, height: number) =>
    width > 0 && height > 0 ? { width, height } : null;
  try {
    if (ascii(1, 3) === "PNG" && ascii(12, 4) === "IHDR")
      return size(view.getUint32(16), view.getUint32(20));
    if (ascii(0, 4) === "GIF8") return size(view.getUint16(6, true), view.getUint16(8, true));
    if (ascii(0, 2) === "BM")
      return size(view.getInt32(18, true), Math.abs(view.getInt32(22, true)));
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return webp(view, ascii(12, 4));
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(view);
    if (ascii(4, 4) === "ftyp") return ispe(bytes, view);
    return svg(new TextDecoder().decode(bytes.subarray(0, 4096)));
  } catch {
    return null;
  }
}

function webp(view: DataView, chunk: string): ImageSize | null {
  if (chunk === "VP8 ")
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = view.getUint32(21, true);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    const u24 = (at: number) =>
      view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
    return { width: u24(24) + 1, height: u24(27) + 1 };
  }
  return null;
}

function jpeg(view: DataView): ImageSize | null {
  let at = 2;
  while (at + 9 < view.byteLength) {
    if (view.getUint8(at) !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

function ispe(bytes: Uint8Array, view: DataView): ImageSize | null {
  let best: ImageSize | null = null;
  for (let at = 0; at + 20 <= Math.min(bytes.length, 65_536); at++) {
    if (
      bytes[at] !== 0x69 ||
      bytes[at + 1] !== 0x73 ||
      bytes[at + 2] !== 0x70 ||
      bytes[at + 3] !== 0x65
    )
      continue;
    const found = { width: view.getUint32(at + 8), height: view.getUint32(at + 12) };
    if (!best || found.width * found.height > best.width * best.height) best = found;
  }
  return best;
}

function svg(head: string): ImageSize | null {
  const tag = /<svg\b[^>]*>/i.exec(head)?.[0];
  if (!tag) return null;
  const attr = (name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
  const px = (value: string | undefined) =>
    value && /^\s*[\d.]+\s*(px)?\s*$/.test(value) ? Number.parseFloat(value) : 0;
  const [width, height] = [px(attr("width")), px(attr("height"))];
  if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
  const box = attr("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (box?.length === 4 && box[2] > 0 && box[3] > 0)
    return { width: Math.round(box[2]), height: Math.round(box[3]) };
  return null;
}
