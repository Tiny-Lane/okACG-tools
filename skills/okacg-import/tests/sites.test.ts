import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { openPromise } from "yauzl";
import {
  inspectSite,
  prepareSite,
  siteLink,
  sourceIdentity,
  type Purchase,
} from "../scripts/sites.ts";
import { pageImage } from "../scripts/nhentai.ts";
import { matchesPurchase } from "../scripts/dlsite.ts";

const book = siteLink("https://nhentai.net/g/1234/?ref=foo")!;
const dl = siteLink(
  "https://www.dlsite.com/home/work/=/product_id/RJ00123456.html?locale=ja_JP",
) as Purchase;
const sample = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=",
  "base64",
);
const audio = Buffer.from("RIFF0000WAVEexample");
async function fixture(
  t: TestContext,
  name: string,
  entries: [string, Buffer][],
  compress = true,
) {
  const output = await mkdtemp(join(tmpdir(), "okacg-site-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const archive = join(output, name);
  const zip = new yazl.ZipFile();
  const out = pipeline(zip.outputStream, createWriteStream(archive));
  for (const [file, b] of entries) zip.addBuffer(b, file, { compress });
  zip.end();
  await out;
  return { archive, output, title: "Fixture" };
}
test("source identities and download hosts cannot be substituted", () => {
  assert.equal(siteLink("RJ00123456"), undefined);
  assert.equal(book.page, "https://nhentai.net/g/1234/");
  assert.equal(dl.number, "RJ00123456");
  assert.throws(() => siteLink("http://nhentai.net/g/1234/"));
  assert.throws(() => siteLink(book.page + "1/"));
  assert.throws(() => sourceIdentity(dl, {}));
  assert.throws(() => sourceIdentity(book, { mediaType: "voice" }));
  assert.throws(() => sourceIdentity(book, { archive: "test", title: "test" }));
  assert.ok(
    matchesPurchase(dl, "https://download.dlsite.com/path", "RJ00123456.zip"),
  );
  for (const [url, name] of [
    ["https://dlsite.com.example.org/", "RJ00123456.zip"],
    ["https://www.dlsite.com/", "RJ001234567.zip"],
    ["https://www.dlsite.com/", "RJ00123456/../x"],
  ])
    assert.ok(!matchesPurchase(dl, url, name));
  assert.deepEqual(
    pageImage("https://i3.nhentai.net/galleries/600/5.webp", 5),
    { media: "600", ext: ".webp" },
  );
  for (const url of [
    "https://t.nhentai.net/galleries/600/5t.jpg",
    "https://i.nhentai.net/galleries/600/4.jpg",
    "https://i.nhentai.net.example.com/galleries/600/5.jpg",
  ])
    assert.equal(pageImage(url, 5), undefined);
});
test("public lookup sends no credentials and checks source identifiers", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "error");
    if (url === "https://nhentai.net/api/gallery/1234")
      return Response.json({
        id: 1234,
        title: { pretty: "Title", english: "Alias" },
        images: { pages: [{}, {}] },
        num_pages: 2,
      });
    assert.equal(
      url,
      "https://www.dlsite.com/home/product/info/ajax?product_id=RJ00123456",
    );
    return Response.json({
      RJ00123456: { work_name: "Test", work_type: "SOU", age_category: 0 },
    });
  });
  const work = await inspectSite(book, {});
  assert.equal(work.title, "Title");
  const purchase = await inspectSite(dl, { mediaType: "voice" });
  assert.equal(purchase.nsfw, false);
  assert.equal(purchase.catalogNumber, dl.number);
});
test("nhentai offline archive checks every page, skips network and preserves bytes", async (t) => {
  const opts = await fixture(t, "test.cbz", [
    ["001.png", sample],
    ["002.png", sample],
  ]);
  await assert.rejects(
    prepareSite(book, { ...opts, pages: "1" }),
    /页数不一致/,
  );
  const result = await prepareSite(book, { ...opts, pages: "2" });
  assert.deepEqual(
    await readFile(join(result.dir, result.artifact)),
    await readFile(opts.archive),
  );
  await assert.rejects(prepareSite(book, { ...opts, pages: "2" }), /已存在/);
});
for (const compress of [true, false])
  test(
    "DLsite audio tracks retain bytes, paths and STORE mode, compressed=" +
      compress,
    async (t) => {
      const opts = await fixture(
        t,
        dl.number + ".zip",
        [
          ["音声/01.wav", audio],
          ["notes.txt", sample],
        ],
        compress,
      );
      const result = await prepareSite(dl, { ...opts, mediaType: "voice" });
      const file = join(result.dir, result.artifact);
      if (!compress)
        assert.deepEqual(await readFile(file), await readFile(opts.archive));
      const zip = await openPromise(file, { autoClose: false });
      try {
        const data: Buffer[] = [];
        for await (const item of zip.eachEntry()) {
          assert.equal(item.compressionMethod, 0);
          assert.equal(
            item.fileName,
            data.length ? "notes.txt" : "音声/01.wav",
          );
          data.push(
            Buffer.concat(
              await (await zip.openReadStreamPromise(item)).toArray(),
            ),
          );
        }
        assert.deepEqual(data, [audio, sample]);
      } finally {
        zip.close();
      }
      assert.equal((await readdir(opts.output)).length, 2);
    },
  );
test("DLsite rejects wrong purchases, unsafe archives and corrupt files", async (t) => {
  const opts = await fixture(
    t,
    "RJ999999.zip",
    [["example.wav", audio]],
    false,
  );
  await assert.rejects(
    prepareSite(dl, { ...opts, mediaType: "voice" }),
    /品番/,
  );
  const exe = await fixture(t, "sample.zip", [["play.exe", sample]]);
  await assert.rejects(prepareSite(dl, { ...exe, mediaType: "voice" }), /程序/);
  const bad = await fixture(t, "bad.zip", [["test.wav", audio]], false);
  const bytes = await readFile(bad.archive);
  bytes[bytes.indexOf(audio)] ^= 1;
  await writeFile(bad.archive, bytes);
  await assert.rejects(prepareSite(dl, { ...bad, mediaType: "voice" }), /校验/);
  assert.deepEqual(await readdir(bad.output), ["bad.zip"]);
});
