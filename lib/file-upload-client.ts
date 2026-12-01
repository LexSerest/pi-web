import { buildAtMentionText } from "./file-fuzzy";
import { encodeFilePathForApi, joinFilePath } from "./file-paths";

/** Browser side of `POST /api/files/[...path]?type=upload`; mirrors `lib/file-upload.ts`. */
export type UploadConflictStrategy = "error" | "overwrite" | "skip";

export interface UploadError {
  name: string;
  error: string;
}

export interface UploadResponse {
  uploaded?: string[];
  skipped?: string[];
  errors?: UploadError[];
  conflicts?: string[];
  nonReplaceable?: string[];
  error?: string;
}

/**
 * Bytes one `?type=upload-part` request carries. Every part is its own request,
 * so a large file never crosses the body buffer the proxy holds for a route and
 * the upload reports progress as it goes instead of in one silent jump.
 */
export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
/** The largest file that still rides in a multipart request with the others. */
export const MULTIPART_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** How much one multipart request carries; the endpoint takes 100MB in total. */
export const MULTIPART_BATCH_MAX_BYTES = 40 * 1024 * 1024;
/** A part that fails in transit is sent once more before the upload gives up. */
const UPLOAD_ATTEMPTS = 2;

/** One request of an upload: small files together, a large one in parts. */
export type UploadStep =
  | { kind: "multipart"; files: File[] }
  | { kind: "parts"; file: File };

/**
 * Splits a drop into requests: files up to `MULTIPART_FILE_MAX_BYTES` share a
 * request of at most `MULTIPART_BATCH_MAX_BYTES`, larger ones are sent in parts
 * of their own. Order is kept, so the notices list the files as dropped.
 * @param files The files to upload
 * @returns The requests to send, in order
 */
export function planUploadSteps(files: File[]): UploadStep[] {
  const steps: UploadStep[] = [];
  let batch: File[] = [];
  let batchBytes = 0;

  const flush = () => {
    if (batch.length === 0) return;
    steps.push({ kind: "multipart", files: batch });
    batch = [];
    batchBytes = 0;
  };

  for (const file of files) {
    if (file.size > MULTIPART_FILE_MAX_BYTES) {
      flush();
      steps.push({ kind: "parts", file });
      continue;
    }
    if (batchBytes + file.size > MULTIPART_BATCH_MAX_BYTES) flush();
    batch.push(file);
    batchBytes += file.size;
  }
  flush();
  return steps;
}

interface UploadReply {
  status: number;
  data: UploadResponse;
}

function uploadId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * One request, through XHR because only it reports how many bytes the browser
 * has handed to the network.
 * @returns The HTTP status and the parsed body
 */
function sendUpload(
  url: string,
  body: XMLHttpRequestBodyInit | null,
  onLoaded: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<UploadReply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Upload cancelled"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    const cancel = () => xhr.abort();
    signal?.addEventListener("abort", cancel);
    const release = () => signal?.removeEventListener("abort", cancel);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onLoaded(event.loaded);
    };
    xhr.onerror = () => {
      release();
      reject(new Error("Network error while uploading files"));
    };
    xhr.onabort = () => {
      release();
      reject(new Error("Upload cancelled"));
    };
    xhr.onload = () => {
      release();
      let data: UploadResponse = {};
      try {
        data = JSON.parse(xhr.responseText) as UploadResponse;
      } catch {
        if (xhr.responseText) data.error = xhr.responseText;
      }
      resolve({ status: xhr.status, data });
    };
    xhr.send(body);
  });
}

/**
 * Sends a part again after a network failure or a server error: a dropped
 * connection mid-file is the normal case on a slow link, and the server writes
 * every part at its own offset, so a repeat changes nothing.
 */
async function sendPartWithRetry(
  run: () => Promise<UploadReply>,
  signal?: AbortSignal,
): Promise<UploadReply> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await run();
      if (reply.status < 500 || attempt >= UPLOAD_ATTEMPTS) return reply;
    } catch (error) {
      if (signal?.aborted || attempt >= UPLOAD_ATTEMPTS) throw error;
    }
  }
}

/** A file too big for one request: 8MB parts, then the request that puts them in place. */
async function uploadInParts(
  directory: string,
  file: File,
  strategy: UploadConflictStrategy,
  onLoaded: (loaded: number) => void,
  signal?: AbortSignal,
): Promise<UploadReply> {
  const id = uploadId();
  const path = encodeFilePathForApi(directory);
  const encodedName = encodeURIComponent(file.name);
  // Every request of this upload carries the same id, name and strategy.
  const upload = `uploadId=${id}&name=${encodedName}&conflict=${strategy}`;

  const abort = () => {
    // A cancelled or failed upload leaves its parts behind otherwise.
    void fetch(`/api/files/${path}?type=upload-abort&uploadId=${id}`, { method: "POST" }).catch(() => {});
  };

  try {
    let offset = 0;
    while (offset < file.size) {
      const end = Math.min(offset + UPLOAD_PART_BYTES, file.size);
      const start = offset;
      const reply = await sendPartWithRetry(
        () => sendUpload(
          `/api/files/${path}?type=upload-part&${upload}&offset=${start}`,
          file.slice(start, end),
          (loaded) => onLoaded(start + loaded),
          signal,
        ),
        signal,
      );
      // The first part settles a skip or a conflict before anything is sent.
      if (reply.data.conflicts?.length || reply.data.skipped?.length) return reply;
      if (reply.status < 200 || reply.status >= 300) {
        abort();
        return reply;
      }
      offset = end;
      onLoaded(offset);
    }

    return await sendUpload(
      `/api/files/${path}?type=upload-finalize&${upload}&size=${file.size}`,
      null,
      () => {},
      signal,
    );
  } catch (error) {
    abort();
    throw error;
  }
}

function mergeUploadReply(target: UploadResponse, reply: UploadResponse): void {
  target.uploaded = [...(target.uploaded ?? []), ...(reply.uploaded ?? [])];
  target.skipped = [...(target.skipped ?? []), ...(reply.skipped ?? [])];
  target.errors = [...(target.errors ?? []), ...(reply.errors ?? [])];
  if (reply.conflicts?.length) target.conflicts = [...(target.conflicts ?? []), ...reply.conflicts];
  if (reply.nonReplaceable?.length) {
    target.nonReplaceable = [...(target.nonReplaceable ?? []), ...reply.nonReplaceable];
  }
  if (reply.error) target.error = reply.error;
}

/**
 * Uploads files into one directory through the file API.
 * @param targetDirectory The directory the files are written to
 * @param files The files, written under their own names
 * @param strategy What the server does with a name that already exists
 * @param onProgress Upload progress in percent, when the browser reports it
 * @param signal Cancels the upload, dropping the parts already sent
 * @returns The HTTP status and the parsed response body
 */
export async function uploadFiles(
  targetDirectory: string,
  files: File[],
  strategy: UploadConflictStrategy,
  onProgress?: (progress: number) => void,
  signal?: AbortSignal,
): Promise<{ status: number; data: UploadResponse }> {
  const steps = planUploadSteps(files);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const data: UploadResponse = { uploaded: [], skipped: [], errors: [] };
  let sentBefore = 0;
  let status = 200;

  const report = (sent: number) => {
    if (!onProgress) return;
    onProgress(total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 100);
  };

  let finished = false;
  for (const step of steps) {
    if (signal?.aborted) throw new Error("Upload cancelled");
    const stepFiles = step.kind === "multipart" ? step.files : [step.file];
    const stepBytes = stepFiles.reduce((sum, file) => sum + file.size, 0);
    const reportStep = (loaded: number) => report(sentBefore + Math.min(loaded, stepBytes));
    report(sentBefore);

    let reply: UploadReply;
    if (step.kind === "multipart") {
      const formData = new FormData();
      for (const file of stepFiles) formData.append("files", file, file.name);
      reply = await sendUpload(
        `/api/files/${encodeFilePathForApi(targetDirectory)}?type=upload&conflict=${strategy}`,
        formData,
        reportStep,
        signal,
      );
    } else {
      reply = await uploadInParts(targetDirectory, step.file, strategy, reportStep, signal);
    }

    mergeUploadReply(data, reply.data);
    if (reply.data.conflicts?.length) {
      // A conflict stops the run: the explorer asks what to do with those names.
      status = 409;
      finished = true;
      break;
    }
    if (reply.status < 200 || reply.status >= 300) {
      status = reply.status;
      finished = true;
      break;
    }
    if (reply.status === 207) status = 207;
    sentBefore += stepBytes;
    report(sentBefore);
  }

  if (!finished) report(total);
  return { status, data };
}

/**
 * The operator's chat uploads folder (PI_WEB_UPLOADS_DIR), asked for once per
 * page from `/api/home`. Null means uploads go to the working directory.
 */
let uploadsDirRequest: Promise<string | null> | null = null;

export function loadUploadsDir(): Promise<string | null> {
  uploadsDirRequest ??= fetch("/api/home")
    .then((response) => response.json())
    .then((data: { uploadsDir?: string | null }) => data.uploadsDir ?? null)
    .catch(() => {
      // A failed lookup falls back to the working directory; ask again on the
      // next drop rather than pinning the page to that answer.
      uploadsDirRequest = null;
      return null;
    });
  return uploadsDirRequest;
}

/** One file or folder dropped onto the chat. */
export type DroppedItem = { kind: "file"; file: File } | { kind: "folder"; name: string };

/**
 * Sorts a chat drop: images are attached to the prompt as before, other files
 * are uploaded into the working directory and mentioned, and folders are left
 * out because the upload endpoint takes files only.
 * @param items The dropped items, in drop order
 * @returns The images, the files to upload, and the names of skipped folders
 */
export function splitDroppedItems(items: DroppedItem[]): { images: File[]; files: File[]; folders: string[] } {
  const images: File[] = [];
  const files: File[] = [];
  const folders: string[] = [];
  for (const item of items) {
    if (item.kind === "folder") folders.push(item.name);
    else if (item.file.type.startsWith("image/")) images.push(item.file);
    else files.push(item.file);
  }
  return { images, files, folders };
}

/**
 * The `@` mentions for files the upload reports as written or already there,
 * in drop order. Without `directory` the files are in the working directory and
 * are mentioned by name; with it (PI_WEB_UPLOADS_DIR) the mention carries the
 * absolute path, since the file is not under the session's cwd.
 * @param files The dropped files
 * @param present Names the upload reports as written or already there
 * @param directory Where the upload landed, when it is not the working directory
 * @returns Mentions ready to insert, or an empty string
 */
export function dropMentionText(files: File[], present: string[], directory?: string): string {
  const names = new Set(present);
  return files
    .filter((file) => names.has(file.name))
    .map((file) => buildAtMentionText(directory ? joinFilePath(directory, file.name) : file.name, false))
    .join("");
}
