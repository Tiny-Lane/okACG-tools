import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import {
  galleryLink,
  publicGallery,
  prepareGallery,
  validateArchive,
} from "../scripts/gallery.ts";
import { matchingArchive } from "../scripts/gallery-browser.ts";
import { publicCandidates, summarize } from "../scripts/catalog.ts";

const eh = galleryLink("https://e-hentai.org/g/123/abcdef1234/?p=1#page")!;
const ex = galleryLink("https://exhentai.org/g/123/abcdef1234/")!;
test("public MF lookup forwards only the approved title query", async (t) => {
  const body = {
    kind: "work",
    titles: ["Test"],
    limit: 100,
    include_approximate: true,
  };
  const get = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(url, "https://findverse.cc/api/catalog/entities/candidates");
      assert.deepEqual(JSON.parse(String(options.body)), body);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(new Headers(options.headers).has("Authorization"), false);
      return Response.json({ complete: true });
    },
  );
  const request = { method: "POST", body: { ...body, gallery: ex.page } };
  await assert.rejects(publicCandidates("/api/catalog/workspaces", request));
  assert.equal(
    (await publicCandidates("/api/catalog/entities/candidates", request))
      .status,
    200,
  );
  assert.equal(get.mock.callCount(), 1);
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=",
  "base64",
);
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "galleries-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "original.cbz");
  const zip = new yazl.ZipFile();
  const out = pipeline(zip.outputStream, createWriteStream(file));
  for (const page of ["卷/01.png", "卷/02.png"])
    zip.addBuffer(png, page, { compress: false });
  zip.addBuffer(Buffer.from("notes"), "info.txt");
  zip.end();
  await out;
  return { file, home, bytes: await readFile(file) };
}
test("gallery identity is exact, archiver tab is bound to one ID and host", () => {
  assert.equal(eh.page, "https://e-hentai.org/g/123/abcdef1234/");
  assert.equal(ex.site, "ExHentai");
  assert.throws(() => galleryLink("http://exhentai.org/g/123/abcdef1234/"));
  assert.throws(() => galleryLink("https://e-hentai.org/s/abcdef1234/123-1"));
  assert.equal(
    galleryLink("https://e-hentai.org.example/g/123/abcdef1234/"),
    undefined,
  );
  const url = "https://exhentai.org/archiver.php?gid=123&token=abcdef1234";
  assert.ok(matchingArchive(url, ex));
  assert.ok(!matchingArchive(url, eh));
  assert.ok(!matchingArchive(url.replace("gid=123", "gid=1"), ex));
});
test("only public E-H metadata goes to gdata; search hints are not catalog fields", async (t) => {
  const get = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, options: RequestInit) => {
      assert.equal(url, "https://api.e-hentai.org/api.php");
      assert.equal(options.credentials, "omit");
      assert.deepEqual(JSON.parse(String(options.body)).gidlist, [
        [123, eh.token],
      ]);
      return Response.json({
        gmetadata: [
          {
            gid: 123,
            token: eh.token,
            title: "[Circle] An Example [English]",
            title_jpn: "(Event) [Circle] 例題",
            category: "Manga",
            tags: ["language:english"],
            filecount: "2",
            posted: 12345,
          },
        ],
      });
    },
  );
  const work = await publicGallery(eh);
  assert.equal(work.gallery.pages, 2);
  assert.ok(work.searchTitles.includes("例題"));
  assert.equal(work.release, undefined);
  assert.equal(work.catalogNumber, undefined);
  assert.equal(work.nsfw, true);
  await assert.rejects(publicGallery(ex), /ExHentai/);
  assert.equal(get.mock.callCount(), 1);
});
test("reject missing pages, corrupt CRC and HTML before creating a submission", async (t) => {
  const { file, bytes, home } = await fixture(t);
  assert.equal(await validateArchive(file, 2), 2);
  await assert.rejects(validateArchive(file, 3), /页数/);
  bytes[bytes.indexOf(png) + 20] ^= 1;
  await writeFile(file, bytes);
  await assert.rejects(validateArchive(file, 2), /校验/);
  await writeFile(file, "<html>sign in</html>");
  await assert.rejects(
    prepareGallery(ex, {
      archive: file,
      title: "Example",
      pages: "2",
      output: home,
    }),
    /归档/,
  );
});
test("no MF result is a review step; partial results never authorize creation", () => {
  const blank = {
    kind: "work",
    decision: "no_visible_candidate",
    errors: [],
    unknown: [],
    candidates: [],
  };
  assert.equal(
    summarize(blank, "work").next,
    "verify_other_titles_before_create",
  );
  assert.throws(() => summarize({ ...blank, unknown: [{}] }, "work"));
  assert.equal(
    summarize(
      {
        ...blank,
        decision: "needs_evidence",
        candidates: [
          {
            canonical_id: "one",
            canonical_verified: true,
            entity: { title: "Example" },
          },
        ],
      },
      "work",
    ).identityConfirmed,
    false,
  );
});
test("gallery archive -> unchanged CBZ -> exact volume via CLI -> duplicate skip", async (t) => {
  const { home, bytes, file } = await fixture(t);
  const w = randomUUID(),
    r = randomUUID(),
    assetId = randomUUID(),
    sha256 = createHash("sha256").update(bytes).digest("hex");
  let completed = false,
    received = Buffer.alloc(0),
    initCount = 0;
  const row = {
    id: assetId,
    workId: w,
    releaseId: r,
    mediaType: "manga",
    unitKind: "volume",
    unitLabel: "第 2 卷",
    sha256,
    status: "approved",
  };
  const api = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const send = (x: unknown) => res.end(JSON.stringify(x));
    const endpoint = req.url?.split("/api/v1/tools/")[1];
    const chunks: Buffer[] = [];
    for await (const b of req) chunks.push(b);
    const body = Buffer.concat(chunks);
    if (endpoint === "me")
      return send({ canUpload: true, scope: "meta.read upload upload.media" });
    if (endpoint === "meta/works/" + w + "/bindings?releaseId=" + r)
      return send({
        work: { id: w, title: "Test" },
        releases: [{ id: r, title: "Book" }],
      });
    if (endpoint === "uploads?workId=" + w)
      return send({ items: completed ? [row] : [] });
    if (endpoint === "uploads/init") {
      initCount++;
      const init = JSON.parse(body.toString());
      assert.equal(init.sha256, sha256);
      assert.equal(init.unitLabel, row.unitLabel);
      assert.equal(init.isR18, true);
      assert.equal(init.mediaType, "manga");
      assert.equal(init.workId, w);
      assert.equal(init.releaseId, r);
      assert.ok(!body.toString().includes(ex.token));
      return send({
        assetId,
        sha256,
        totalParts: 1,
        partSize: 1024 * 1024,
        parts: [],
      });
    }
    if (endpoint === "uploads/" + assetId + "/part/1") {
      received = body;
      return send({
        partNumber: 1,
        size: bytes.length,
        etag: "accepted",
        sha256,
      });
    }
    if (endpoint === "uploads/" + assetId + "/complete") {
      completed = true;
      return send({ asset: { ...row, files: [] } });
    }
    res.statusCode = 404;
    send({ error: "unexpected" });
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  t.after(() => {
    api.close();
  });
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const site = "http://127.0.0.1:" + address.port;
  const auth = join(
    home,
    ".okacg-import",
    createHash("sha256").update(site).digest("hex"),
  );
  await mkdir(auth, { recursive: true });
  await writeFile(join(auth, "access"), "synthetic-test");
  const run = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          [resolve(import.meta.dirname, "../scripts/okacg.ts"), ...args],
          {
            cwd: home,
            env: {
              ...process.env,
              TMP: home,
              TEMP: home,
              TMPDIR: home,
              OKACG_WORKSPACE: undefined,
              HOME: home,
              USERPROFILE: home,
              OKACG_URL: site,
            },
          },
        )
      ).stdout,
    );
  const options = ["--archive", file, "--pages", "2", "--title", "A book"];
  const prepared = await run("prepare", ex.page, ...options);
  assert.equal(prepared.sha256, sha256);
  assert.deepEqual(
    await readFile(join(prepared.dir, prepared.artifact)),
    bytes,
  );
  const args = [
    "run",
    prepared.dir,
    w,
    r,
    "--prepared",
    "--volume",
    "2",
    "--submit",
  ];
  assert.equal(prepared.temporary, true);
  assert.ok(prepared.dir.startsWith(tmpdir()));
  const posted = await run(...args);
  assert.equal(posted.status, "approved");
  assert.equal(posted.cleaned, true);
  await assert.rejects(readFile(join(prepared.dir, prepared.artifact)), {
    code: "ENOENT",
  });
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(received, bytes);
  const again = await run("prepare", ex.page, ...options);
  const duplicate = await run("run", again.dir, ...args.slice(2));
  assert.equal(duplicate.skipped, true);
  assert.equal(duplicate.cleaned, true);
  await assert.rejects(readFile(join(again.dir, "original.json")), {
    code: "ENOENT",
  });
  assert.equal(
    (await run("run", ex.page, w, r, ...options, "--volume", "2", "--submit"))
      .skipped,
    true,
  );
  assert.equal(initCount, 1);
});

// Optional real-browser integration. Intercept all traffic, with no accounts,
// external services or chargeable requests. Use an installed Chrome or Edge.
for (const ref of [eh, ex])
  test(
    "browser original archive: " + ref.site,
    { skip: !process.env.GALLERY_BROWSER_TEST, timeout: 30000 },
    async (t) => {
      const { chromium } = await import("playwright-core");
      const { bytes, home } = await fixture(t);
      const start = chromium.launchPersistentContext.bind(chromium);
      t.mock.method(
        chromium,
        "launchPersistentContext",
        async (profile: string, opts: Parameters<typeof start>[1]) => {
          const ctx = await start(profile, {
            ...opts,
            headless: true,
            channel: process.env.GALLERY_BROWSER_TEST,
          });
          t.after(async () => {
            await ctx.close();
          });
          const origin = new URL(ref.page).origin;
          await ctx.route("**/*", async (route) => {
            const url = route.request().url();
            if (url === ref.page)
              return route.fulfill({
                contentType: "text/html",
                body: '<h1 id="gn">Example</h1><table id="gdd"><tr><td>Length:</td><td>2 pages</td></tr></table><a target="_blank" href="/archiver.php?gid=123&amp;token=abcdef1234">Archive Download</a>',
              });
            if (matchingArchive(url, ref))
              return route.fulfill({
                contentType: "text/html",
                body: '<a id="original" href="/fixture.zip">Original</a>',
              });
            if (url === origin + "/fixture.zip")
              return route.fulfill({
                contentType: "application/zip",
                headers: {
                  "content-disposition": "attachment; filename=fixture.zip",
                },
                body: bytes,
              });
            return route.abort();
          });
          ctx.on("page", (p) => {
            void p
              .waitForURL((url) => matchingArchive(url.href, ref), {
                timeout: 10000,
              })
              .then(() => p.locator("#original").click())
              .catch(() => {});
          });
          return ctx;
        },
      );
      const result = await prepareGallery(ref, { output: home });
      assert.deepEqual(
        await readFile(join(result.dir, result.artifact)),
        bytes,
      );
      assert.equal(result.work.gallery.site, ref.site);
    },
  );
