/**
 * Upload body caps that apply BEFORE the body is read.
 *
 * Route Handlers are not covered by `serverActions.bodySizeLimit`, so every
 * upload used to call `request.formData()` first and check `file.size` after —
 * meaning a 200 MB POST was buffered into memory before anyone said no. This
 * check reads the declared Content-Length and refuses early. It is a defence
 * against a lazy flood, not against a forged header: the post-parse size check
 * in each route stays as the authority.
 */
const MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

export function declaredBodyTooLarge(request: Request, maxFileBytes: number): boolean {
  const raw = request.headers.get("content-length");
  if (!raw) return false;
  const declared = Number(raw);
  if (!Number.isFinite(declared) || declared <= 0) return false;
  return declared > maxFileBytes + MULTIPART_OVERHEAD_BYTES;
}

/** Human copy for the 413, in the same voice as the file-size messages. */
export function tooLargeMessage(sizeMb: number, what: string): string {
  return `That upload is about ${sizeMb} MB. The limit is ${what}.`;
}
