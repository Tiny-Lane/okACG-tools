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
const v2 = (count = 2) => ({
  id: 1234,
  media_id: "55",
  title: { pretty: "Fixture", english: "Alias", japanese: "原題" },
  tags: [
    { type: "artist", name: "Artist" },
    { type: "tag", name: "non-h" },
  ],
  num_pages: count,
  pages: Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    path: "galleries/55/" + (i + 1) + ".png",
    width: 1,
    height: 1,
  })),
});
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
  assert.throws(() => sourceIdentity(book, { archive: "test", pages: "0" }));
  assert.equal(
    sourceIdentity(book, { archive: "test", title: "test" }).title,
    "test",
  );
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
    if (url === "https://nhentai.net/api/v2/galleries/1234")
      return Response.json(v2());
    assert.equal(
      url,
      "https://www.dlsite.com/home/product/info/ajax?product_id=RJ00123456",
    );
    return Response.json({
      RJ00123456: { work_name: "Test", work_type: "SOU", age_category: 0 },
    });
  });
  const work = await inspectSite(book, {});
  assert.equal(work.title, "原題");
  assert.equal(work.nsfw, false);
  assert.ok(
    "searchTitles" in work &&
      Array.isArray(work.searchTitles) &&
      work.searchTitles.includes("Alias"),
  );
  assert.equal((await inspectSite(book, { rating: "r18" })).nsfw, true);
  const purchase = await inspectSite(dl, { mediaType: "voice" });
  assert.equal(purchase.nsfw, false);
  assert.equal(purchase.catalogNumber, dl.number);
});
test("nhentai offline archive checks every page, skips network and preserves bytes", async (t) => {
  const opts = await fixture(t, "test.cbz", [
    ["001.png", sample],
    ["002.png", sample],
  ]);
  const metadata = join(opts.output, "v2.json");
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json(v2()),
  );
  await inspectSite(book, { saveMetadata: metadata });
  mock.mock.mockImplementation(async () => {
    throw Error("must be offline");
  });
  await assert.rejects(
    prepareSite(book, { ...opts, metadata, pages: "2", title: "unrelated" }),
    /题名/,
  );
  await assert.rejects(
    prepareSite(book, { ...opts, metadata, expectTags: ["group=Artist"] }),
    /标签不符/,
  );
  const checked = await inspectSite(book, {
    ...opts,
    metadata,
    expectTags: ["artist=Artist"],
    translation: "汉化版",
  });
  assert.equal(checked.title, "原題");
  assert.equal((checked as { translation?: string }).translation, "汉化版");
  const mismatched = v2();
  mismatched.pages[0].width = 100;
  await writeFile(metadata, JSON.stringify(mismatched));
  await assert.rejects(
    prepareSite(book, { ...opts, metadata, pages: "2" }),
    /尺寸/,
  );
  await writeFile(metadata, JSON.stringify(v2()));
  await assert.rejects(
    prepareSite(book, { ...opts, metadata, pages: "1" }),
    /页数不一致/,
  );
  const result = await prepareSite(book, {
    ...opts,
    metadata,
    title: "（中文机翻）Ｆｉｘ－ｔｕｒｅ",
  });
  assert.equal(mock.mock.callCount(), 1);
  const meta = JSON.parse(
    await readFile(join(result.dir, "original.json"), "utf8"),
  );
  assert.equal(meta.work.translation, "中文机翻");
  assert.equal(meta.work.title, "原題");
  assert.equal(meta.work.tags[0].type, "artist");
  assert.deepEqual(meta.work.searchTitles, ["原題", "Fixture", "Alias"]);
  assert.equal(meta.work.gallery.evidence, "snapshot");
  assert.deepEqual(
    await readFile(join(result.dir, result.artifact)),
    await readFile(opts.archive),
  );
  await assert.rejects(
    prepareSite(book, { ...opts, metadata, pages: "2" }),
    /已存在/,
  );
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
test("v2 uses one gallery request, 86 ordered full images, bounded parallelism and transient retry", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "v2-reader-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  let requests = 0,
    active = 0,
    peak = 0,
    retries = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, opts: RequestInit) => {
      requests++;
      assert.equal(opts.redirect, "error");
      assert.equal(opts.credentials, "omit");
      if (input === "https://nhentai.net/api/v2/galleries/1234") {
        const data = v2(86);
        data.pages.reverse();
        return Response.json(data);
      }
      assert.match(
        input,
        /^https:\/\/i\.nhentai\.net\/galleries\/55\/\d+\.png$/,
      );
      if (input.endsWith("/7.png") && !retries++)
        return new Response("", { status: 503 });
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      return new Response(sample);
    },
  );
  const result = await prepareSite(book, { output });
  const meta = JSON.parse(
    await readFile(join(result.dir, "original.json"), "utf8"),
  );
  assert.equal(requests, 88);
  assert.equal(peak, 3);
  assert.equal(meta.files.length, 86);
  assert.equal(meta.files[0].path, "0001.png");
  assert.equal(meta.files[85].path, "0086.png");
});
test("v2 rejects substituted pages and applies evidence-based ratings", async (t) => {
  const row = v2();
  row.tags = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(row));
  assert.equal((await inspectSite(book, {})).nsfw, true);
  assert.equal((await inspectSite(book, { rating: "all-ages" })).nsfw, false);
  row.tags = [{ type: "tag", name: "r-18" }];
  await assert.rejects(inspectSite(book, { rating: "all-ages" }), /冲突/);
  for (const path of [
    "galleries/56/1.png",
    "galleries/55/1t.png",
    "galleries/55/2.png",
    "https://example.org/1.png",
  ]) {
    row.pages[0].path = path;
    await assert.rejects(inspectSite(book, {}), /v2 图片路径/);
  }
});
