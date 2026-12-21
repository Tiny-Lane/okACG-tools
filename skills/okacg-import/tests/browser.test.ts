import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  siteLink,
  prepareSite,
  type Purchase,
  type Book,
} from "../scripts/sites.ts";
import yazl from "yazl";
import { validateArchive } from "../scripts/gallery.ts";

// The fixture browser has no account and every network request is handled locally.
test(
  "browser reads two gallery pages and saves an authorized library download",
  { skip: !process.env.GALLERY_BROWSER_TEST, timeout: 60000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "okacg-offline-browser-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const book = siteLink("https://nhentai.net/g/1234/") as Book;
    const purchase = siteLink(
      "https://www.dlsite.com/home/work/=/product_id/RJ00123456.html",
    ) as Purchase;
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=",
      "base64",
    );
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from("RIFFtestWAVE"), "01.wav", { compress: true });
    zip.end();
    const chunks: Buffer[] = [];
    for await (const v of zip.outputStream) chunks.push(Buffer.from(v));
    const vendor = Buffer.concat(chunks);
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(
        url,
        "https://www.dlsite.com/home/product/info/ajax?product_id=RJ00123456",
      );
      return Response.json({
        RJ00123456: { work_name: "Sample", age_category: 0, work_type: "SOU" },
      });
    });
    const launch = chromium.launchPersistentContext.bind(chromium);
    t.mock.method(
      chromium,
      "launchPersistentContext",
      async (profile: string, opts: Parameters<typeof launch>[1]) => {
        const ctx = await launch(profile, {
          ...opts,
          channel: process.env.GALLERY_BROWSER_TEST,
          headless: true,
          serviceWorkers: "block",
        });
        await ctx.route("**/*", (r) => {
          const u = new URL(r.request().url());
          const html = (body: string) =>
            r.fulfill({ body, contentType: "text/html; charset=utf-8" });
          if (u.href === book.page)
            return html(
              '<div id="info"><h1>Fixture</h1><h2>Other</h2></div><div id="tags"><div class="tag-container">Pages: <span class="name">2</span></div></div>',
            );
          if (u.href.startsWith(book.page))
            return html(
              '<div id="image-container"><img src="https://i2.nhentai.net/galleries/55/' +
                u.pathname.split("/")[3] +
                '.png"></div>',
            );
          if (u.hostname === "i2.nhentai.net")
            return r.fulfill({ body: png, contentType: "image/png" });
          if (u.pathname.endsWith("/userbuy"))
            return html('<a href="/file">Download</a>');
          if (u.pathname === "/file")
            return r.fulfill({
              headers: {
                "Content-Disposition": "attachment; filename=RJ00123456.zip",
              },
              contentType: "application/zip",
              body: vendor,
            });
          return r.abort();
        });
        const page = ctx.pages()[0];
        page.on("domcontentloaded", () => {
          if (page.url().endsWith("/userbuy"))
            void page
              .getByText("Download")
              .click()
              .catch(() => {});
        });
        return ctx;
      },
    );
    const result = await prepareSite(book, { output: dir });
    await validateArchive(join(result.dir, result.artifact), 2);
    const purchaseResult = await prepareSite(purchase, {
      output: dir,
      mediaType: "voice",
    });
    assert.equal(purchaseResult.work.catalogNumber, purchase.number);
    assert.deepEqual(
      await readFile(join(purchaseResult.dir, "source.zip")),
      vendor,
    );
    assert.notDeepEqual(
      await readFile(join(purchaseResult.dir, purchaseResult.artifact)),
      vendor,
    );
  },
);
