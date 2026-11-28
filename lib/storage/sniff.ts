/**
 * Content sniffing for uploads.
 *
 * A browser-supplied Content-Type is a claim, not a fact: renaming a .html or
 * .svg to .jpg and sending `image/jpeg` is the classic polyglot trick. We check
 * the magic bytes ourselves and reject anything that does not start like the
 * image it says it is. Cheap (a few byte comparisons) and it means the bucket
 * can never hold something a browser would execute.
 */

export type ImageKind = "jpg" | "png" | "webp" | "avif";

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (bytes.length < offset + length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** Returns the real image kind, or null when the bytes are not an image. */
export function sniffImage(bytes: Uint8Array): ImageKind | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpg";
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  if (ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4);
    if (brand === "avif" || brand === "avis") return "avif";
  }
  return null;
}

export const IMAGE_MIME: Record<ImageKind, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
};

export type AudioKind = "webm" | "ogg" | "mp4";

/**
 * Same idea for voice notes: accept only what a browser recorder actually
 * produces. Chrome/Firefox emit WebM (EBML header), Safari emits MP4/M4A,
 * Firefox on some platforms emits Ogg.
 */
export function sniffAudio(bytes: Uint8Array): AudioKind | null {
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (ascii(bytes, 0, 4) === "OggS") return "ogg";
  if (ascii(bytes, 4, 4) === "ftyp") return "mp4";
  return null;
}

export const AUDIO_MIME: Record<AudioKind, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  mp4: "audio/mp4",
};
