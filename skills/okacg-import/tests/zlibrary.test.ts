import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { gatewayOrigin } from "../scripts/ipfs.ts";
import {
  siteLink,
  inspectSite,
  prepareSite,
  sourceIdentity,
} from "../scripts/sites.ts";
import { parseBook, ebookIdentity, ebookLink } from "../scripts/zlibrary.ts";
import yazl from "yazl";

const page = "https://z-lib.bz/book/123456/abc123/sample.html";
const ref = ebookLink(page)!;
const pdf = Buffer.from("%PDF-1.5\nfixture\n%%EOF\n");
const rawCid = async (b: Buffer) =>
  CID.createV1(0x55, await sha256.digest(b)).toString();
const cid = await rawCid(pdf);
const md5 = createHash("md5").update(pdf).digest("hex");
const html =
  '<h1>Book &amp; Test</h1><div class="authors"><a>Alice</a></div>' +
  '<div class="bookProperty property__file"><div class="property_value">PDF, 23 KB</div></div>' +
  '<div class="bookProperty property_md5"><div class="property_value">' +
  md5 +
  "</div></div>" +
  '<div class="property__isbn13"><span class="property_value">9781234567890</span></div>' +
  '<div class="bookProperty property_ipfs_cid"><a href="https://untrusted.invalid/ipfs/' +
  cid +
  '">Gateway</a></div>';
async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "book-qa-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("book identity strips signed parameters and preserves CIDv0 case", () => {
  assert.equal(siteLink(page + "?token=x#x")?.page, page);
  const v0 = "QmXQ8B8v6fSVRn5fukzst68vg2nqmwETT9aUoV9ENCAKeT";
  assert.equal(siteLink("ipfs://" + v0)?.number, v0);
  assert.throws(() => siteLink("ipfs://" + cid + "/other"));
  assert.throws(() => siteLink("http://z-lib.bz/book/1/abc/"));
  assert.throws(() => siteLink("https://z-lib.bz/dl/1/abc/"));
  assert.throws(() => sourceIdentity(ref, { mediaType: "audio" }));
  assert.throws(() =>
    sourceIdentity(ref, { archive: "x", siteDownload: true }),
  );
  assert.throws(() => gatewayOrigin("http://remote.example"));
  assert.throws(() => gatewayOrigin("https://user:token@example.com"));
  assert.throws(() => gatewayOrigin("http://127.0.0.1:5001/api/v0"));
  assert.equal(
    gatewayOrigin("http://127.0.0.1:8080/"),
    "http://127.0.0.1:8080",
  );
});

test("page to raw gateway to original PDF, no credentials or arbitrary embedded gateway", async (t) => {
  const output = await temp(t);
  const gateway = "https://chosen.example";
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    urls.push(url);
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "manual");
    return url === page ? new Response(html) : new Response(pdf);
  });
  const info = await inspectSite(ref, {});
  assert.equal(info.title, "Book & Test");
  assert.deepEqual(urls, [page]);
  const result = await prepareSite(ref, {
    ipfsGateway: gateway,
    output,
    mediaType: "manga",
    rating: "all-ages",
  });
  assert.deepEqual(urls, [
    page,
    page,
    gateway + "/ipfs/" + cid + "?format=raw",
  ]);
  assert.deepEqual(await readFile(join(result.dir, "original.pdf")), pdf);
  const json = JSON.parse(
    await readFile(join(result.dir, "original.json"), "utf8"),
  );
  assert.deepEqual(json.work.book, {
    cid,
    md5,
    authors: ["Alice"],
    format: "pdf",
    isbn: "9781234567890",
  });
  assert.equal(json.work.nsfw, false);
  assert.equal(json.work.mediaType, "manga");
  assert.equal(JSON.stringify(json).includes("chosen.example"), false);
});

test("challenge, wrong book and multiple CIDs stop without guessing", async (t) => {
  const work = ebookIdentity(ref, {});
  assert.throws(
    () => parseBook("<title>Checking your browser ...</title>", work),
    /验证/,
  );
  assert.throws(
    () => parseBook('<link rel="canonical" href="/book/77/abc/">' + html, work),
    /编号/,
  );
  const another = await rawCid(Buffer.from("other"));
  assert.throws(
    () => parseBook(html + '<div data-ipfs-cid="' + another + '"></div>', work),
    /多个/,
  );
  assert.equal(
    parseBook('<h1>A</h1><img src="/ipfs/' + cid + '">', work).book.cid,
    undefined,
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("challenge", { status: 403 }),
  );
  await assert.rejects(inspectSite(ref, {}), /403/);
});

test("raw CID mismatch and gateway redirects leave no prepared copy", async (t) => {
  const output = await temp(t);
  let res = new Response("wrong bytes");
  t.mock.method(globalThis, "fetch", async () => res);
  const direct = siteLink("ipfs://" + cid)!;
  await assert.rejects(prepareSite(direct, { output }), /CID/);
  res = Response.redirect("https://other.example");
  await assert.rejects(prepareSite(direct, { output }), /302/);
  res = new Response("login", { headers: { "Content-Type": "text/html" } });
  await assert.rejects(prepareSite(direct, { output }), /HTTP/);
  assert.deepEqual(await readdir(output), []);
});

test("book archive needs a matching page checksum even without a CID", async (t) => {
  const output = await temp(t),
    archive = join(output, "local.pdf");
  const noCid = html.split('<div class="bookProperty property_ipfs')[0];
  t.mock.method(globalThis, "fetch", async () => new Response(noCid));
  await assert.rejects(prepareSite(ref, { output }), /未提供文件 CID/);
  await writeFile(archive, Buffer.from("%PDF-1.4\nwrong\n%%EOF"));
  await assert.rejects(prepareSite(ref, { archive, output }), /MD5/);
  await writeFile(archive, pdf);
  const result = await prepareSite(ref, { archive, output });
  assert.equal(result.artifact, "original.pdf");
  assert.deepEqual(await readFile(archive), pdf);
});

// Real Kubo 0.39 output for the PDF fixture with --cid-version=0 --chunker=size-16.
test("UnixFS reconstructs a multi-block book and rejects a corrupt child", async (t) => {
  const output = await temp(t);
  const root = "QmNe97J3a7A5naZhh6NQ12rJs3kxFZgW7of6ms9cG7NcF2";
  const last = "QmPkF1eTjqr2PdmEFYMRmMsA1tjXNrPu3eFCAVQ5sYoePF";
  const blocks: Record<string, string> = {
    [root]:
      "EigKIhIgZpWU8ovqV9ZudDfigFGvj/3O6sKIMeB7JB8ChJEBsvUSABgYEigKIhIgFObU1pIbWrRS1U05PPTprZiG4rdMSqB65kvp4nCx6R4SABgPCggIAhgXIBAgBw==",
    QmVF6avKzfWbXJb64i6wUcisJSuPpFAKhuT4yV64cFf9yv:
      "ChYIAhIQJVBERi0xLjUKZml4dHVyZRgQ",
    [last]: "Cg0IAhIHCiUlRU9GChgH",
  };
  let corrupt = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const id = new URL(url).pathname.split("/")[2];
    return new Response(
      corrupt && id === last ? "broken" : Buffer.from(blocks[id], "base64"),
    );
  });
  const input = siteLink("ipfs://" + root)!;
  await assert.rejects(prepareSite(input, { output }), /CID/);
  assert.deepEqual(await readdir(output), []);
  corrupt = false;
  const result = await prepareSite(input, { output });
  assert.deepEqual(await readFile(join(result.dir, "original.pdf")), pdf);
});

test("direct EPUB preserves bytes and rejects a regular zip", async (t) => {
  const output = await temp(t);
  let bytes: Buffer;
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(new Uint8Array(bytes)),
  );
  for (const epub of [false, true]) {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from("application/epub+zip"), "mimetype", {
      compress: false,
    });
    if (epub)
      zip.addBuffer(Buffer.from("<container/>"), "META-INF/container.xml");
    zip.end();
    const chunks: Buffer[] = [];
    for await (const b of zip.outputStream) chunks.push(Buffer.from(b));
    bytes = Buffer.concat(chunks);
    const job = prepareSite(siteLink("ipfs://" + (await rawCid(bytes)))!, {
      output,
      title: "Example",
    });
    if (!epub) await assert.rejects(job, /EPUB/);
    else
      assert.deepEqual(
        await readFile(join((await job).dir, "original.epub")),
        bytes,
      );
  }
});
