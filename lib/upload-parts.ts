import fs from "fs";
import path from "path";
import { inspectUploadTargets, type UploadConflictStrategy } from "./file-upload";

/**
 * Storage side of the part upload: a file too big for one request
 * (`?type=upload-part` / `upload-finalize` / `upload-abort`) arrives as parts
 * written into one hidden staging file in the destination directory, then
 * renamed into place. Every request stays far below what the proxy buffers and
 * what the route copies, so the assembled file is bounded by the disk only.
 */

/** The most one `?type=upload-part` request may carry; the client sends 8MB parts. */
export const UPLOAD_PART_MAX_BYTES = 16 * 1024 * 1024;
/** The largest file a part upload assembles. */
export const MAX_ASSEMBLED_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** An upload abandoned for this long is swept aside by the next one's first part. */
export const STALE_UPLOAD_PART_MS = 60 * 60 * 1000;

const UPLOAD_PART_PREFIX = ".pi-web-part-";
const UPLOAD_ID = /^[0-9a-f]{8,64}$/;

/** The staging file of one part upload lives beside its destination, so the final rename stays on one filesystem. */
export function uploadPartPath(directory: string, uploadId: string): string {
  return path.join(directory, `${UPLOAD_PART_PREFIX}${uploadId}`);
}

/** A client-minted id (`crypto.randomUUID()` without dashes): hex only, so it can never name another path. */
export function isUploadId(value: string | null): value is string {
  return typeof value === "string" && UPLOAD_ID.test(value);
}

function parseCount(value: string | null, min: number, max: number): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/** The byte position a part writes at; retrying the same part rewrites the same bytes. */
export function parseUploadOffset(value: string | null): number | null {
  return parseCount(value, 0, MAX_ASSEMBLED_UPLOAD_BYTES - 1);
}

/** The size the finished file must have, checked on finalize. */
export function parseUploadSize(value: string | null): number | null {
  return parseCount(value, 0, MAX_ASSEMBLED_UPLOAD_BYTES);
}

/**
 * Writes one part at its offset. Offset 0 starts the file over, so a retried
 * upload never appends to what a failed attempt left behind.
 */
export function writeUploadPart(directory: string, uploadId: string, offset: number, bytes: Buffer): void {
  const target = uploadPartPath(directory, uploadId);
  if (offset === 0) {
    // The umask decides the mode, as it does for the multipart upload.
    fs.writeFileSync(target, bytes);
    return;
  }

  let descriptor: number;
  try {
    descriptor = fs.openSync(target, "r+");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Upload part arrived out of order");
    }
    throw error;
  }
  try {
    let written = 0;
    while (written < bytes.length) {
      written += fs.writeSync(descriptor, bytes, written, bytes.length - written, offset + written);
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Drops staging files of uploads that stopped for good: a page reload, a closed laptop, a failed part. */
export function removeStaleUploadParts(
  directory: string,
  now = Date.now(),
  maxAgeMs = STALE_UPLOAD_PART_MS,
): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(UPLOAD_PART_PREFIX)) continue;
    const target = path.join(directory, entry);
    try {
      const stat = fs.lstatSync(target);
      // An upload still running touches its file with every part.
      if (stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs > maxAgeMs) {
        fs.rmSync(target, { force: true });
      }
    } catch {
      // Already gone, or not ours to clean up.
    }
  }
}

/** Forgets the parts of one upload: the client aborted, or the upload failed. */
export function discardUpload(directory: string, uploadId: string): void {
  try {
    fs.rmSync(uploadPartPath(directory, uploadId), { force: true });
  } catch {
    // A staging file that is already gone needs no cleanup.
  }
}

export type UploadFinalizeOutcome =
  | { kind: "uploaded" }
  | { kind: "skipped" }
  | { kind: "conflict"; conflicts: string[]; nonReplaceable: string[] }
  | { kind: "failed"; error: string };

/**
 * Turns the staged parts into the destination file, applying the same conflict
 * strategy as the multipart path. The staging file never outlives this call.
 */
export function finalizeUpload(
  directory: string,
  uploadId: string,
  name: string,
  size: number,
  strategy: UploadConflictStrategy,
): UploadFinalizeOutcome {
  const staged = uploadPartPath(directory, uploadId);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(staged);
  } catch {
    return { kind: "failed", error: "No uploaded parts found; upload the file again" };
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    discardUpload(directory, uploadId);
    return { kind: "failed", error: "No uploaded parts found; upload the file again" };
  }
  if (stat.size !== size) {
    discardUpload(directory, uploadId);
    return {
      kind: "failed",
      error: `The upload is incomplete: ${stat.size} of ${size} bytes arrived`,
    };
  }

  const inspection = inspectUploadTargets(directory, [name]);
  if (inspection.nonReplaceable.length > 0) {
    discardUpload(directory, uploadId);
    return { kind: "failed", error: "Cannot replace a directory or symbolic link" };
  }
  if (inspection.conflicts.length > 0 && strategy === "skip") {
    discardUpload(directory, uploadId);
    return { kind: "skipped" };
  }
  if (inspection.conflicts.length > 0 && strategy === "error") {
    discardUpload(directory, uploadId);
    return { kind: "conflict", conflicts: inspection.conflicts, nonReplaceable: inspection.nonReplaceable };
  }

  const destination = path.join(directory, name);
  try {
    if (path.dirname(destination) !== directory) {
      throw new Error("Invalid file name");
    }
    if (inspection.conflicts.length > 0) {
      // The destination may have become a link while the parts arrived.
      const current = fs.lstatSync(destination);
      if (!current.isFile() || current.isSymbolicLink()) {
        throw new Error("Cannot replace a directory or symbolic link");
      }
    }
    fs.renameSync(staged, destination);
  } catch (error) {
    discardUpload(directory, uploadId);
    return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
  }

  return { kind: "uploaded" };
}
