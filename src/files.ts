// Text files in R2. Each group has its own folder, so groups never see each other's files.

/** Checks a file path from the model. Returns the cleaned path or an error to show the model. */
export function cleanFilePath(path: string): { ok: true; path: string } | { ok: false; error: string } {
  const cleaned = path.trim().replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  if (cleaned === "" || cleaned.endsWith("/")) return { ok: false, error: "Give a file path such as notes/plan.md." };
  if (cleaned.length > 400) return { ok: false, error: "File path is too long (max 400 characters)." };
  if (cleaned.split("/").some((part) => part === "." || part === "..")) {
    return { ok: false, error: 'File path may not contain "." or ".." parts.' };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\\]/.test(cleaned)) return { ok: false, error: "File path has invalid characters." };
  return { ok: true, path: cleaned };
}

/** The group's folder in the bucket, for example "telegram:-100123/". */
export function groupPrefix(groupId: string): string {
  return `${groupId}/`;
}

export interface FileInfo {
  path: string;
  bytes: number;
  uploaded: string;
}

export async function listFiles(bucket: R2Bucket, groupId: string, folder: string, limit = 100): Promise<FileInfo[]> {
  const root = groupPrefix(groupId);
  const prefix = root + folder.trim().replace(/^\/+/, "");
  const listing = await bucket.list({ prefix, limit });
  return listing.objects.map((o) => ({
    path: o.key.slice(root.length),
    bytes: o.size,
    uploaded: o.uploaded.toISOString(),
  }));
}

export type ReadResult =
  | { ok: true; path: string; bytes: number; content: string }
  | { ok: false; error: string };

export async function readTextFile(bucket: R2Bucket, groupId: string, path: string, maxBytes: number): Promise<ReadResult> {
  const object = await bucket.get(groupPrefix(groupId) + path);
  if (!object) return { ok: false, error: `No file at ${path}.` };
  if (object.size > maxBytes) return { ok: false, error: `${path} is ${object.size} bytes, more than the ${maxBytes} byte limit.` };
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (bytes.includes(0)) return { ok: false, error: `${path} is not a text file.` };
  return { ok: true, path, bytes: object.size, content: new TextDecoder().decode(bytes) };
}

/** Current version of a file, or null if it does not exist. */
export async function fileEtag(bucket: R2Bucket, groupId: string, path: string): Promise<string | null> {
  return (await bucket.head(groupPrefix(groupId) + path))?.etag ?? null;
}

/**
 * Writes only if the file does not exist yet. Returns false if it does.
 * All writes to a group's folder go through that group's agent, so check-then-write is safe.
 */
export async function createTextFile(bucket: R2Bucket, groupId: string, path: string, content: string): Promise<boolean> {
  if ((await fileEtag(bucket, groupId, path)) !== null) return false;
  await bucket.put(groupPrefix(groupId) + path, content, { httpMetadata: { contentType: contentTypeFor(path) } });
  return true;
}

/** Overwrites only if the file is still the version that was voted on. */
export async function replaceTextFile(
  bucket: R2Bucket,
  groupId: string,
  path: string,
  content: string,
  etag: string,
): Promise<boolean> {
  const written = await bucket.put(groupPrefix(groupId) + path, content, {
    httpMetadata: { contentType: contentTypeFor(path) },
    onlyIf: { etagMatches: etag },
  });
  return written !== null;
}

/** Deletes only if the file is still the version that was voted on. */
export async function deleteFile(bucket: R2Bucket, groupId: string, path: string, etag: string): Promise<boolean> {
  if ((await fileEtag(bucket, groupId, path)) !== etag) return false;
  await bucket.delete(groupPrefix(groupId) + path);
  return true;
}

function contentTypeFor(path: string): string {
  if (path.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".csv")) return "text/csv; charset=utf-8";
  return "text/plain; charset=utf-8";
}
