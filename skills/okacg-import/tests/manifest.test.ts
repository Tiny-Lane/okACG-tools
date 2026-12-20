import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, download } from "../scripts/source.ts";
import { layout, type SourceWork } from "../scripts/manifest.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const load = async (files: object[], mediaType = "novel") => {
    const f = join(root, "input.json");
    await writeFile(
      f,
      JSON.stringify({
        work: {
          page: "https://books.example/work/7",
          id: "book-7",
          title: "七",
          mediaType,
          nsfw: false,
        },
        files,
      }),
    );
    return inspect(f);
  };
  return { root, load };
}
test("independent HTTPS origins, original PDF, no credentials in output", async (t) => {
  const { root, load } = await fixture(t);
  const { work, items } = await load([
    { path: "原版.pdf", url: "https://media.example/1?signature=private" },
  ]);
  const get = t.mock.method(
    globalThis,
    "fetch",
    async (_: URL, init: RequestInit) => {
      assert.equal(init.credentials, "omit");
      assert.equal(init.headers, undefined);
      assert.equal(init.redirect, "error");
      return new Response("%PDF-example");
    },
  );
  await assert.rejects(
    download(work, items, root, { origins: ["https://books.example"] }),
  );
  assert.equal(get.mock.calls.length, 0);
  const result = await download(work, items, root, {
    origins: ["https://media.example"],
  });
  assert.equal(result.fileName, "原版.pdf");
  assert.equal(
    await readFile(join(result.dir, result.artifact), "utf8"),
    "%PDF-example",
  );
  const meta = await readFile(join(result.dir, "original.json"), "utf8");
  assert.ok(!meta.includes("signature"));
  assert.equal(JSON.parse(meta).files[0].size, 12);
});
test("local files must be inside the explicit root, manga pages form one archive", async (t) => {
  const { root, load } = await fixture(t);
  const { work, items } = await load(
    [
      { path: "卷一/1.png", local: "first.png" },
      { path: "卷一/2.png", local: "second.png" },
    ],
    "manga",
  );
  await writeFile(join(root, "first.png"), "first");
  await writeFile(join(root, "second.png"), "second");
  await assert.rejects(download(work, items, root));
  await assert.rejects(
    download(work, [{ ...items[0], local: "../outside" }], root, {
      localRoot: root,
    }),
  );
  const { dir, artifact } = await download(work, items, root, {
    localRoot: root,
  });
  assert.equal(artifact, "original.zip");
  assert.ok((await readFile(join(dir, artifact))).includes("卷一/2.png"));
});
test("multi-CDN inputs and missing sizes, preserve source-specific files", async (t) => {
  const { root, load } = await fixture(t);
  const { work, items } = await load(
    [
      { path: "Disc/1.wav", url: "https://cdn.example/1" },
      { path: "notes.txt", url: "https://files.example/2" },
    ],
    "audio",
  );
  t.mock.method(globalThis, "fetch", async () => new Response("fixture"));
  const origins = ["https://cdn.example", "https://files.example"];
  const out = await download(work, items, root, { origins });
  const meta = JSON.parse(
    await readFile(join(out.dir, "original.json"), "utf8"),
  );
  assert.deepEqual(
    meta.files.map((x: { size: number }) => x.size),
    [7, 7],
  );
});
test("reject wrong digest and malformed files", async (t) => {
  const { root, load } = await fixture(t);
  const { work, items } = await load([
    { path: "1.epub", url: "https://a.example/1", sha256: "0".repeat(64) },
  ]);
  t.mock.method(globalThis, "fetch", async () => new Response("sample"));
  await assert.rejects(
    download(work, items, root, { origins: ["https://a.example"] }),
    /校验失败/,
  );
  await assert.rejects(load([{ path: "1.pdf", url: "http://a.example" }]));
  await assert.rejects(
    load([{ path: "1.pdf", url: "https://a.example", local: "1.pdf" }]),
  );
  await assert.rejects(load([{ path: "1.pdf", local: "1.pdf" }], "video"));
  for (const [mediaType, path] of [
    ["novel", "1.epub"],
    ["audio", "1.zip"],
    ["voice", "1.zip"],
    ["video", "1.mp4"],
    ["manga", "1.cbz"],
  ] as const) {
    assert.ok(layout({ ...work, mediaType } as SourceWork, [{ path }]).single);
  }
});
