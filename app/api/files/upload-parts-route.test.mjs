import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-upload-parts-route-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRoots = globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { POST } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");
const { NextRequest } = await jiti.import("next/server");

const UPLOAD_ID = "fedcba9876543210fedcba9876543210";

function fixture() {
  const directory = fs.mkdtempSync(path.join(base, "files-"));
  globalThis.__piAllowedRootsCache = { roots: new Set([directory]), expiresAt: Date.now() + 60_000 };
  return directory;
}

function stagingFiles(directory) {
  return fs.readdirSync(directory).filter((entry) => entry.startsWith(".pi-web-part-"));
}

async function request(directory, query, body) {
  const encoded = encodeFilePathForApi(directory);
  return POST(new NextRequest(`http://localhost/api/files/${encoded}?${query}`, {
    method: "POST",
    headers: { host: "localhost" },
    ...(body === undefined ? {} : { body: new Uint8Array(body) }),
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

function partQuery(name, offset, strategy = "overwrite", uploadId = UPLOAD_ID) {
  return `type=upload-part&uploadId=${uploadId}&name=${encodeURIComponent(name)}&offset=${offset}&conflict=${strategy}`;
}

test("parts sent one by one assemble a file far larger than one request", async () => {
  const directory = fixture();
  const first = Buffer.alloc(8 * 1024 * 1024, "a");
  const second = Buffer.alloc(8 * 1024 * 1024, "b");
  const tail = Buffer.from("tail");

  assert.equal((await request(directory, partQuery("archive.zip", 0), first)).status, 200);
  assert.equal((await request(directory, partQuery("archive.zip", first.length), second)).status, 200);
  assert.equal((await request(directory, partQuery("archive.zip", first.length + second.length), tail)).status, 200);
  assert.deepEqual(stagingFiles(directory), [`.pi-web-part-${UPLOAD_ID}`]);

  const total = first.length + second.length + tail.length;
  const response = await request(
    directory,
    `type=upload-finalize&uploadId=${UPLOAD_ID}&name=archive.zip&size=${total}&conflict=overwrite`,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: ["archive.zip"], skipped: [], errors: [] });
  const written = fs.readFileSync(path.join(directory, "archive.zip"));
  assert.equal(written.length, total);
  assert.equal(written.subarray(total - 4).toString(), "tail");
  assert.deepEqual(fs.readdirSync(directory), ["archive.zip"]);
});

test("the first part settles a skip before a byte of the file is sent", async () => {
  const directory = fixture();
  fs.writeFileSync(path.join(directory, "archive.zip"), "already here");
  const response = await request(directory, partQuery("archive.zip", 0, "skip"), Buffer.from("chunk"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { uploaded: [], skipped: ["archive.zip"], errors: [] });
  assert.equal(fs.readFileSync(path.join(directory, "archive.zip"), "utf8"), "already here");
  assert.deepEqual(stagingFiles(directory), []);
});

test("the first part reports a conflict the explorer asks about", async () => {
  const directory = fixture();
  fs.writeFileSync(path.join(directory, "archive.zip"), "already here");
  const response = await request(directory, partQuery("archive.zip", 0, "error"), Buffer.from("chunk"));
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.deepEqual(body.conflicts, ["archive.zip"]);
  assert.deepEqual(body.nonReplaceable, []);
  assert.deepEqual(stagingFiles(directory), []);
});

test("an aborted upload drops its parts", async () => {
  const directory = fixture();
  await request(directory, partQuery("archive.zip", 0), Buffer.from("chunk"));
  assert.deepEqual(stagingFiles(directory), [`.pi-web-part-${UPLOAD_ID}`]);
  const response = await request(directory, `type=upload-abort&uploadId=${UPLOAD_ID}`);
  assert.equal(response.status, 200);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("finalizing a file whose parts did not all arrive reports the failure", async () => {
  const directory = fixture();
  await request(directory, partQuery("archive.zip", 0), Buffer.from("chunk"));
  const response = await request(
    directory,
    `type=upload-finalize&uploadId=${UPLOAD_ID}&name=archive.zip&size=999999&conflict=overwrite`,
  );
  assert.equal(response.status, 207);
  const body = await response.json();
  assert.match(body.errors[0].error, /incomplete/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test("an upload id that could name another path is refused", async () => {
  const directory = fixture();
  const response = await request(directory, partQuery("archive.zip", 0, "overwrite", "..%2Fescape"), Buffer.from("x"));
  assert.equal(response.status, 400);
  assert.deepEqual(fs.readdirSync(directory), []);
});
