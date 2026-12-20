import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { flatten, workNumber, download, digest } from "../scripts/source.ts";
import { inspectAsmr } from "../scripts/asmr.ts";
import { client } from "../scripts/client.ts";

const work = {
  id: "RJ000123",
  title: "Synthetic",
  page: "https://asmr.one/work/RJ000123",
  mediaType: "voice" as const,
};
const url = "https://raw.kiko-play-niptan.one/audio?private=secret";
test("ASMR.ONE maps to voice while source file roles remain audio", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string) =>
    Response.json(
      input.includes("/work/")
        ? { id: 123, source_id: work.id, title: work.title }
        : [{ type: "audio", title: "01.wav", size: 4, mediaDownloadUrl: url }],
    ),
  );
  const source = await inspectAsmr(work.page);
  assert.equal(source.work.mediaType, "voice");
  assert.equal(source.items[0].path, "01.wav");
});
test("IDs, untrusted paths, duplicate members and insecure origins", () => {
  assert.equal(workNumber("https://asmr.one/work/RJ000123"), 123);
  assert.throws(() => workNumber("https://example.org/work/123"));
  assert.throws(() => client("http://example.org"));
  const item = {
    type: "audio",
    title: "a.wav",
    size: 4,
    mediaDownloadUrl: url,
  };
  for (const title of ["..", "a/b", "C:bad", "a\\b", ""])
    assert.throws(() => flatten([{ ...item, title }]));
  assert.throws(() => flatten([item, item]));
  assert.throws(() => flatten([{ ...item, mediaDownloadUrl: undefined }]));
});
test("preserve original bytes, variants and attachments, omit download URLs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "original-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = Buffer.from([255, 0, 2, 3]);
  const get = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(data),
  );
  const items = ["原档/01.wav", "MP3/01.mp3", "封面.png"].map((path) => ({
    path,
    size: data.length,
    url,
  }));
  const { dir, sha256 } = await download(work, items, root, {
    origins: [new URL(url).origin],
  });
  assert.equal(get.mock.calls.length, 3);
  // Repack in a different directory, even after the system clock changes.
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 4, 5) });
  const second = await download(work, items, join(root, "second"), {
    origins: [new URL(url).origin],
  });
  assert.equal(second.sha256, sha256);
  const file = join(dir, "original.zip");
  assert.equal(await digest(file), sha256);
  const zip = await readFile(file);
  for (const entry of items) {
    const i = zip.indexOf(Buffer.from(entry.path)) - 30;
    assert.equal(zip.readUInt32LE(i), 0x04034b50);
    assert.equal(zip.readUInt16LE(i + 8), 0);
    const start = i + 30 + zip.readUInt16LE(i + 26) + zip.readUInt16LE(i + 28);
    assert.deepEqual(zip.subarray(start, start + 4), data);
  }
  assert.ok(
    !(await readFile(join(dir, "original.json"), "utf8")).includes("secret"),
  );
  await assert.rejects(
    download(work, items, root, { origins: [new URL(url).origin] }),
  );
});
test("a truncated source cannot produce a finished ZIP", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "partial-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("x"));
  await assert.rejects(
    download(work, [{ path: "01.wav", size: 4, url }], root, {
      origins: [new URL(url).origin],
    }),
  );
  assert.deepEqual(await readdir(root), []);
});
