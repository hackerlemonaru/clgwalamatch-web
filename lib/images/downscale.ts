/**
 * Downscale an image to a square avatar in the browser, before upload.
 *
 * A phone photo is 3–8 MB and often 4000px wide; sending that to the server to
 * display at 78px wastes the student's data and R2 storage. Canvas crops from
 * the centre to a square and re-encodes as JPEG. If the browser cannot decode
 * the file (HEIC outside Safari), the original is returned and the server's
 * magic-byte check decides.
 */
export async function downscaleToSquare(
  file: File,
  size = 512,
  quality = 0.85,
): Promise<File> {
  if (typeof document === "undefined") return file;

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }

  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = Math.floor((bitmap.width - side) / 2);
    const sy = Math.floor((bitmap.height - side) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) return file;

    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", quality),
    );
    if (!blob) return file;

    return new File([blob], "avatar.jpg", { type: "image/jpeg" });
  } finally {
    bitmap.close();
  }
}
