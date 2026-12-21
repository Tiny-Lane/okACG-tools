import { realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Page } from "playwright-core";
import { imageHeader, validateArchive } from "./gallery.ts";
import { assertWork, type SourceWork, type SourceFile } from "./manifest.ts";
import { digest, download } from "./source.ts";
import { withSiteBrowser } from "./site-browser.ts";
import { type Book, type SiteOptions } from "./sites.ts";

function metadata(
  source: SourceWork,
  title: string,
  pages: number,
  aliases: string[] = [],
  tags: string[] = [],
) {
  if (typeof title !== "string" || !title.trim()) throw Error("未找到画廊标题");
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > 3000)
    throw Error("请核对画廊页数，支持 1 至 3000 页");
  const work = {
    ...source,
    title: title.trim(),
    pages,
    searchTitles: [...new Set([title, ...aliases].filter(Boolean))],
    tags,
  };
  assertWork(work);
  return work;
}
async function readGallery(page: Page, ref: Book, source: SourceWork) {
  console.error("请在专用窗口完成原站要求的操作并返回目标画廊。");
  await page.goto(ref.page, { waitUntil: "domcontentloaded" });
  await page.locator("#info h1").waitFor({ timeout: 180000 });
  if (new URL(page.url()).origin + new URL(page.url()).pathname !== ref.page)
    throw Error("画廊地址不匹配");
  const data = await page.evaluate(() => {
    const text = (s: string) =>
      document.querySelector(s)?.textContent?.trim() || "";
    const lines = [...document.querySelectorAll("#tags .tag-container")];
    const pages = lines
      .find((x) => /^\s*Pages\s*:/i.test(x.textContent ?? ""))
      ?.querySelector(".name")?.textContent;
    return {
      title: text("#info h1"),
      original: text("#info h2"),
      pages: Number(pages?.replace(/,/g, "")),
      tags: [...document.querySelectorAll("#tags a.tag .name")].map(
        (el) => el.textContent?.trim() || "",
      ),
    };
  });
  return metadata(source, data.title, data.pages, [data.original], data.tags);
}
export async function inspectBook(
  ref: Book,
  source: SourceWork,
  o: SiteOptions,
) {
  if (o.title) return metadata(source, source.title, Number(o.pages));
  if (o.browser || o.keepLogin)
    return withSiteBrowser(ref, o, (ctx) =>
      readGallery(ctx.pages()[0], ref, source),
    );
  const res = await fetch("https://nhentai.net/api/gallery/" + ref.number, {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok)
    throw Error("画廊资料 HTTP " + res.status + "，请使用 --browser 核对");
  const row = (await res.json()) as {
    id: number;
    num_pages: number;
    title: { pretty: string; japanese: string; english: string };
    images: { pages: unknown[] };
    tags?: { name: string }[];
  };
  if (
    String(row.id) !== ref.number ||
    row.images?.pages?.length !== row.num_pages ||
    !row.title
  )
    throw Error("画廊编号或页数不一致");
  const { pretty, japanese, english } = row.title;
  return metadata(
    source,
    pretty || english || japanese,
    row.num_pages,
    [japanese, english],
    row.tags?.map((t) => t.name),
  );
}

// Read only the actual full-page image displayed by the requested reader, never a thumbnail.
export function pageImage(url: string, n: number) {
  const u = new URL(url);
  const match = /^\/galleries\/(\d+)\/(\d+)\.(jpe?g|png|gif|webp|avif)$/i.exec(
    u.pathname,
  );
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    !/^i\d*\.nhentai\.net$/.test(u.hostname) ||
    !match ||
    Number(match[2]) !== n
  )
    return;
  return { media: match[1], ext: "." + match[3].toLowerCase() };
}
async function collectPages(
  page: Page,
  ref: Book,
  work: ReturnType<typeof metadata>,
  scratch: string,
  output?: string,
) {
  const items: SourceFile[] = [];
  let media: string | undefined,
    total = 0;
  for (let n = 1; n <= work.pages; n++) {
    const address = ref.page + n + "/";
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) =>
          r.status() === 200 &&
          r.request().resourceType() === "image" &&
          !!pageImage(r.url(), n),
        { timeout: 45000 },
      ),
      page.goto(address, { waitUntil: "domcontentloaded", timeout: 45000 }),
    ]);
    const src = await page
      .locator("#image-container img")
      .evaluate((el: HTMLImageElement) => el.currentSrc || el.src);
    const image = pageImage(res.url(), n)!;
    media ??= image.media;
    if (page.url() !== address || src !== res.url() || image.media !== media)
      throw Error("阅读页与图片来源不一致，第 " + n + " 页");
    if (Number(res.headers()["content-length"]) > 30 * 1024 ** 2)
      throw Error("图片超过 30 MiB");
    const body = await res.body();
    total += body.length;
    if (
      !imageHeader(image.ext, body) ||
      body.length > 30 * 1024 ** 2 ||
      total + work.pages * 256 > 2048 * 1024 ** 2
    )
      throw Error("第 " + n + " 页内容或大小异常");
    const path = String(n).padStart(4, "0") + image.ext;
    await writeFile(join(scratch, path), body, { flag: "wx", mode: 0o600 });
    items.push({ path, local: path, size: body.length });
    if (n % 10 === 0) console.error("画廊", n + "/" + work.pages);
  }
  return {
    ...(await download(work, items, output, { localRoot: scratch })),
    work,
  };
}
export async function prepareBook(
  ref: Book,
  source: SourceWork,
  o: SiteOptions,
  scratch: string,
) {
  if (o.archive) {
    const work = await inspectBook(ref, source, o);
    const path = resolve(o.archive),
      name = basename(path);
    await validateArchive(path, work.pages);
    return {
      ...(await download(
        work,
        [{ path: name, local: name, sha256: await digest(path) }],
        o.output,
        { localRoot: await realpath(dirname(path)) },
      )),
      work,
    };
  }
  return withSiteBrowser(ref, o, async (ctx) => {
    const page = ctx.pages()[0];
    const work = await readGallery(page, ref, source);
    return collectPages(page, ref, work, scratch, o.output);
  });
}
