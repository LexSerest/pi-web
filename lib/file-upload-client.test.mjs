import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  MULTIPART_BATCH_MAX_BYTES,
  MULTIPART_FILE_MAX_BYTES,
  UPLOAD_PART_BYTES,
  dropMentionText,
  loadUploadsDir,
  planUploadSteps,
  splitDroppedItems,
  uploadFiles,
} = await jiti.import("./file-upload-client.ts");

const file = (name, type = "") => new File(["x"], name, { type });
const sizedFile = (name, size) => ({ name, size, slice: (start, end) => ({ size: end - start }) });

test("a chat drop attaches images, uploads other files, and leaves folders out", () => {
  const photo = file("photo.png", "image/png");
  const notes = file("notes.md", "text/markdown");
  const data = file("data.bin");
  const result = splitDroppedItems([
    { kind: "file", file: photo },
    { kind: "file", file: notes },
    { kind: "folder", name: "src" },
    { kind: "file", file: data },
  ]);
  assert.deepEqual(result.images, [photo]);
  assert.deepEqual(result.files, [notes, data]);
  assert.deepEqual(result.folders, ["src"]);
});

test("mentions follow the drop order and only name files now in the working directory", () => {
  const files = [file("b.txt"), file("my notes.md"), file("failed.log"), file("a.txt")];
  assert.equal(
    dropMentionText(files, ["a.txt", "my notes.md", "b.txt"]),
    '@b.txt @"my notes.md" @a.txt ',
  );
  assert.equal(dropMentionText(files, []), "");
});

test("files uploaded outside the working directory are mentioned by absolute path", () => {
  const files = [file("b.txt"), file("my notes.md"), file("failed.log")];
  assert.equal(
    dropMentionText(files, ["b.txt", "my notes.md"], "/tmp/pi uploads"),
    '@"/tmp/pi uploads/b.txt" @"/tmp/pi uploads/my notes.md" ',
  );
});

test("the uploads folder is asked for once per page", async (t) => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { json: async () => ({ uploadsDir: "/tmp/pi-uploads" }) };
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  assert.equal(await loadUploadsDir(), "/tmp/pi-uploads");
  assert.equal(await loadUploadsDir(), "/tmp/pi-uploads");
  assert.equal(calls, 1);
});

test("small files share a request, a large one gets parts of its own", () => {
  const small = sizedFile("a.txt", 1024);
  const large = sizedFile("archive.zip", UPLOAD_PART_BYTES * 3);
  const other = sizedFile("b.txt", 1024);
  const steps = planUploadSteps([small, large, other]);
  assert.deepEqual(steps.map((step) => step.kind), ["multipart", "parts", "multipart"]);
  assert.deepEqual(steps[0].files, [small]);
  assert.equal(steps[1].file, large);
  assert.deepEqual(steps[2].files, [other]);

  // A drop of many medium files is split so one request never grows past the batch budget.
  const medium = Array.from({ length: 5 }, (_, index) => sizedFile(`m${index}.bin`, MULTIPART_BATCH_MAX_BYTES / 2));
  const batches = planUploadSteps(medium);
  assert.deepEqual(batches.map((step) => step.kind), ["multipart", "multipart", "multipart"]);
  for (const batch of batches) {
    const bytes = batch.files.reduce((sum, entry) => sum + entry.size, 0);
    assert.ok(bytes <= MULTIPART_BATCH_MAX_BYTES, `${bytes} over budget`);
  }
  assert.deepEqual(batches.flatMap((step) => step.files), medium);
});

/** Answers like the route: parts acknowledge their bytes, the finalize puts the file in place. */
class FakeXhr {
  static script = () => ({ status: 200, data: {} });
  static requests = [];

  constructor() {
    this.upload = {};
    this.status = 0;
    this.responseText = "";
  }

  open(_method, url) {
    this.url = url;
  }

  send(body) {
    FakeXhr.requests.push({ url: this.url, body });
    const reply = FakeXhr.script(this.url, body);
    queueMicrotask(() => {
      this.status = reply.status;
      this.responseText = JSON.stringify(reply.data ?? {});
      if (body && typeof body.size === "number") {
        this.upload.onprogress?.({ lengthComputable: true, loaded: body.size, total: body.size });
      }
      this.onload?.();
    });
  }

  abort() {
    this.onabort?.();
  }
}

test("a large file goes in 8MB parts with rising progress, then one finalize", async (t) => {
  const original = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr;
  FakeXhr.requests = [];
  FakeXhr.script = (url, body) => (url.includes("type=upload-part")
    ? { status: 200, data: { received: body.size, offset: 0 } }
    : { status: 200, data: { uploaded: ["archive.zip"], skipped: [], errors: [] } });
  t.after(() => { globalThis.XMLHttpRequest = original; });

  // Too big for one request, so it goes in parts; the last part is short.
  const size = MULTIPART_FILE_MAX_BYTES + UPLOAD_PART_BYTES * 2 + 5;
  const expectedOffsets = [];
  const expectedSizes = [];
  for (let offset = 0; offset < size;) {
    const end = Math.min(offset + UPLOAD_PART_BYTES, size);
    expectedOffsets.push(String(offset));
    expectedSizes.push(end - offset);
    offset = end;
  }

  const progress = [];
  const { status, data } = await uploadFiles(
    "/project",
    [sizedFile("archive.zip", size)],
    "skip",
    (percent) => progress.push(percent),
  );

  const partUrls = FakeXhr.requests.filter((request) => request.url.includes("type=upload-part"));
  assert.deepEqual(partUrls.map((request) => request.url.split("offset=")[1]), expectedOffsets);
  assert.deepEqual(partUrls.map((request) => request.body.size), expectedSizes);
  assert.equal(FakeXhr.requests.at(-1).url.includes("type=upload-finalize&uploadId="), true);
  assert.equal(FakeXhr.requests.at(-1).url.includes(`size=${size}`), true);
  assert.equal(status, 200);
  assert.deepEqual(data.uploaded, ["archive.zip"]);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.at(-1), 100);
});

test("a file already there stops the parts after the first request", async (t) => {
  const original = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr;
  FakeXhr.requests = [];
  FakeXhr.script = () => ({ status: 200, data: { uploaded: [], skipped: ["archive.zip"], errors: [] } });
  t.after(() => { globalThis.XMLHttpRequest = original; });

  const size = MULTIPART_FILE_MAX_BYTES + 1;
  const { status, data } = await uploadFiles("/project", [sizedFile("archive.zip", size)], "skip");
  assert.equal(status, 200);
  assert.deepEqual(data.skipped, ["archive.zip"]);
  assert.equal(FakeXhr.requests.length, 1);
  assert.equal(FakeXhr.requests[0].url.includes("type=upload-part"), true);
});

test("small files still go as one multipart request", async (t) => {
  const original = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr;
  FakeXhr.requests = [];
  FakeXhr.script = () => ({ status: 200, data: { uploaded: ["a.txt", "b.txt"], skipped: [], errors: [] } });
  t.after(() => { globalThis.XMLHttpRequest = original; });

  const response = await uploadFiles("/project", [file("a.txt"), file("b.txt")], "skip", undefined);
  assert.equal(FakeXhr.requests.length, 1);
  assert.equal(FakeXhr.requests[0].url, "/api/files/project?type=upload&conflict=skip");
  assert.ok(FakeXhr.requests[0].body instanceof FormData);
  assert.deepEqual(response.data.uploaded, ["a.txt", "b.txt"]);
});

test("a cancelled upload sends nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    uploadFiles("/project", [sizedFile("archive.zip", MULTIPART_FILE_MAX_BYTES + 1)], "skip", undefined, controller.signal),
    /cancelled/,
  );
});
