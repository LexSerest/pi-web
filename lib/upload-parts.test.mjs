import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  MAX_ASSEMBLED_UPLOAD_BYTES,
  discardUpload,
  finalizeUpload,
  isUploadId,
  parseUploadOffset,
  parseUploadSize,
  removeStaleUploadParts,
  uploadPartPath,
  writeUploadPart,
} = await jiti.import("./upload-parts.ts");

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-parts-")));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));

const ID = "0123456789abcdef0123456789abcdef";

function fixture() {
  return fs.mkdtempSync(path.join(base, "parts-"));
}

function stagingFiles(directory) {
  return fs.readdirSync(directory).filter((entry) => entry.startsWith(".pi-web-part-"));
}

test("an upload id can never name a path outside the destination", () => {
  assert.equal(isUploadId(ID), true);
  assert.equal(isUploadId("abcdef12"), true);
  assert.equal(isUploadId("../etc/passwd"), false);
  assert.equal(isUploadId(".."), false);
  assert.equal(isUploadId(".pi-web-part-x"), false);
  assert.equal(isUploadId("0123456789ABCDEF0123456789ABCDEF"), false);
  assert.equal(isUploadId("01234567"), true);
  assert.equal(isUploadId(""), false);
  assert.equal(isUploadId(null), false);
});

test("offsets and sizes are plain integers inside the assembled limit", () => {
  assert.equal(parseUploadOffset("0"), 0);
  assert.equal(parseUploadOffset("8388608"), 8388608);
  assert.equal(parseUploadOffset("-1"), null);
  assert.equal(parseUploadOffset("1.5"), null);
  assert.equal(parseUploadOffset("1e6"), null);
  assert.equal(parseUploadOffset(""), null);
  assert.equal(parseUploadOffset(null), null);
  assert.equal(parseUploadOffset(String(MAX_ASSEMBLED_UPLOAD_BYTES)), null);
  assert.equal(parseUploadSize("0"), 0);
  assert.equal(parseUploadSize(String(MAX_ASSEMBLED_UPLOAD_BYTES)), MAX_ASSEMBLED_UPLOAD_BYTES);
  assert.equal(parseUploadSize(String(MAX_ASSEMBLED_UPLOAD_BYTES + 1)), null);
});

test("parts written at their offsets assemble the file and leave no staging file", () => {
  const directory = fixture();
  writeUploadPart(directory, ID, 0, Buffer.from("hello "));
  writeUploadPart(directory, ID, 6, Buffer.from("world"));
  assert.deepEqual(stagingFiles(directory), [`.pi-web-part-${ID}`]);

  const outcome = finalizeUpload(directory, ID, "note.txt", 11, "error");
  assert.deepEqual(outcome, { kind: "uploaded" });
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "hello world");
  assert.deepEqual(fs.readdirSync(directory), ["note.txt"]);
});

test("offset zero starts the file over, so a retried upload does not append", () => {
  const directory = fixture();
  writeUploadPart(directory, ID, 0, Buffer.from("first attempt"));
  writeUploadPart(directory, ID, 0, Buffer.from("second"));
  assert.equal(fs.readFileSync(uploadPartPath(directory, ID), "utf8"), "second");
});

test("a part without the first one is refused instead of writing a hole", () => {
  const directory = fixture();
  assert.throws(() => writeUploadPart(directory, ID, 8, Buffer.from("tail")), /out of order/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("an incomplete upload is refused and its parts are dropped", () => {
  const directory = fixture();
  writeUploadPart(directory, ID, 0, Buffer.from("half"));
  const outcome = finalizeUpload(directory, ID, "note.txt", 4096, "overwrite");
  assert.equal(outcome.kind, "failed");
  assert.match(outcome.error, /incomplete/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("the conflict strategy decides what a finished upload does with an existing file", () => {
  const directory = fixture();
  fs.writeFileSync(path.join(directory, "note.txt"), "original");

  writeUploadPart(directory, ID, 0, Buffer.from("new"));
  assert.deepEqual(finalizeUpload(directory, ID, "note.txt", 3, "error").kind, "conflict");
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "original");
  assert.deepEqual(stagingFiles(directory), []);

  writeUploadPart(directory, ID, 0, Buffer.from("new"));
  assert.deepEqual(finalizeUpload(directory, ID, "note.txt", 3, "skip"), { kind: "skipped" });
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "original");
  assert.deepEqual(stagingFiles(directory), []);

  writeUploadPart(directory, ID, 0, Buffer.from("new"));
  assert.deepEqual(finalizeUpload(directory, ID, "note.txt", 3, "overwrite"), { kind: "uploaded" });
  assert.equal(fs.readFileSync(path.join(directory, "note.txt"), "utf8"), "new");
  assert.deepEqual(fs.readdirSync(directory), ["note.txt"]);
});

test("a directory or link in the way is never replaced", () => {
  const directory = fixture();
  fs.mkdirSync(path.join(directory, "folder"));
  writeUploadPart(directory, ID, 0, Buffer.from("new"));
  const outcome = finalizeUpload(directory, ID, "folder", 3, "overwrite");
  assert.equal(outcome.kind, "failed");
  assert.match(outcome.error, /directory or symbolic link/);
  assert.equal(fs.statSync(path.join(directory, "folder")).isDirectory(), true);
  assert.deepEqual(stagingFiles(directory), []);
});

test("an abandoned upload is swept once its parts stop moving, an active one is kept", () => {
  const now = Date.now();
  const directory = fixture();
  const stale = "a".repeat(32);
  const active = "b".repeat(32);
  writeUploadPart(directory, stale, 0, Buffer.from("old"));
  writeUploadPart(directory, active, 0, Buffer.from("running"));
  const old = new Date(now - 2 * 60 * 60 * 1000);
  fs.utimesSync(uploadPartPath(directory, stale), old, old);

  removeStaleUploadParts(directory, now);
  assert.deepEqual(stagingFiles(directory), [`.pi-web-part-${active}`]);
});

test("an aborted upload leaves nothing behind", () => {
  const directory = fixture();
  writeUploadPart(directory, ID, 0, Buffer.from("part"));
  discardUpload(directory, ID);
  assert.deepEqual(fs.readdirSync(directory), []);
  discardUpload(directory, ID);
  assert.deepEqual(fs.readdirSync(directory), []);
});
