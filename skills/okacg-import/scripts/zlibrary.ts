import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join, resolve, basename, dirname } from "node:path";
import { parse } from "node-html-parser";
import { openPromise } from "yauzl";
import { bookCid, boundedBody, fetchBook, gatewayOrigin } from "./ipfs.ts";
import { assertWork, type SourceWork } from "./manifest.ts";
import { download } from "./source.ts";
import { withSiteBrowser } from "./site-browser.ts";
import type { SiteOptions } from "./sites.ts";

export type Ebook =
  | { site: "zlibrary"; number: string; page: string }
  | { site: "ipfs"; number: string; page?: undefined };
type Details = {
  cid?: string;
  md5?: string;
  format?: string;
  authors?: string[];
  isbn?: string;
  language?: string;
  publisher?: string;
  year?: string;
};
type Work = SourceWork & { book: Details };

export function ebookLink(input: string): Ebook | undefined {
  // URL.hostname lowercases CIDv0, whose base58 representation is case sensitive.
  if (/^ipfs:\/\//i.test(input))
    return { site: "ipfs", number: bookCid(input.slice(7)).toString() };
  if (!/^https?:/i.test(input)) return;
  const u = new URL(input);
  if (!["z-lib.bz", "www.z-lib.bz"].includes(u.hostname)) return;
  const m =
    /^\/book\/([1-9]\d{0,14})\/([a-z0-9_-]{3,64})(?:\/[^/]+)?\/?$/i.exec(
      u.pathname,
    );
  if (
    !m ||
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    /[\\\x00-\x1f]/.test(input)
  )
    throw Error("请提供 https://z-lib.bz/book/编号/标识/书名 的书籍详情链接");
  return { site: "zlibrary", number: m[1], page: u.origin + u.pathname };
}

export function ebookIdentity(ref: Ebook, o: SiteOptions): Work {
  if (
    o.mediaType !== undefined &&
    o.mediaType !== "manga" &&
    o.mediaType !== "novel"
  )
    throw Error("电子书仅支持 novel 或 manga");
  if (o.rating !== undefined && !["all-ages", "r18"].includes(o.rating))
    throw Error("分级需要 --rating all-ages 或 r18");
  if (
    [o.pages, o.expectTags, o.translation, o.metadata, o.saveMetadata].some(
      (x) => x !== undefined,
    ) ||
    (o.siteDownload &&
      (ref.site !== "zlibrary" ||
        o.archive !== undefined ||
        o.ipfsGateway !== undefined)) ||
    (ref.site === "ipfs" &&
      (o.browser || o.keepLogin || o.archive !== undefined)) ||
    (ref.site === "zlibrary" && o.title !== undefined) ||
    (o.archive !== undefined && (!o.archive || o.ipfsGateway !== undefined))
  )
    throw Error("电子书来源参数不匹配");
  if (o.ipfsGateway !== undefined) gatewayOrigin(o.ipfsGateway);
  const work: Work = {
    id: ref.site + "-" + ref.number,
    page: ref.page,
    title: o.title ?? ref.number,
    nsfw: o.rating !== "all-ages",
    mediaType: o.mediaType ?? "novel",
    book: ref.site === "ipfs" ? { cid: ref.number } : {},
  };
  assertWork(work);
  return work;
}

const restricted =
  "书页需要登录或浏览器验证，请用 --browser 在专用窗口访问，或提供已核实的 ipfs://文件CID";
export function parseBook(html: string, work: Work) {
  if (
    /<title[^>]*>\s*(checking your browser|just a moment|access denied)|Try again later or contact us/i.test(
      html,
    )
  )
    throw Error(restricted);
  const doc = parse(html);
  const title = doc
    .querySelector('h1[itemprop="name"],h1')
    ?.text.trim()
    .replace(/\s+/g, " ");
  if (!title) throw Error("没有找到书名，请核对书籍详情页或使用 --browser");
  const canonical = doc
    .querySelector('link[rel="canonical"]')
    ?.getAttribute("href");
  if (
    canonical &&
    ebookLink(new URL(canonical, work.page).href)?.number !==
      work.id.slice("zlibrary-".length)
  )
    throw Error("书页编号不匹配");
  const field = (key: string) =>
    doc
      .querySelector(
        ".property_" +
          key +
          " .property_value, .property__" +
          key +
          " .property_value, [itemprop=" +
          key +
          "]",
      )
      ?.text.trim()
      .replace(/\s+/g, " ")
      .slice(0, 500);
  const authors = [
    ...new Set(
      doc
        .querySelectorAll(
          '.authors a, [itemprop="author"], a[href^="/author/"]',
        )
        .map((a) => a.text.trim())
        .filter(Boolean),
    ),
  ].slice(0, 30);
  // Restrict CID discovery to the book properties, excluding cover images,
  // related books, descriptions and arbitrary external gateway addresses.
  const candidates = new Set<string>();
  for (const el of doc.querySelectorAll(
    ".property_ipfs_cid, .property__ipfs_cid, .property_ipfs, .property__ipfs, [data-ipfs-cid], .bookProperty, .book-details-ipfs, .book-property, .book-info__ipfs",
  )) {
    if (
      !/ipfs/i.test(el.classNames + " " + el.text) &&
      !el.hasAttribute("data-ipfs-cid")
    )
      continue;
    const values = [
      el.text,
      el.getAttribute("href"),
      el.getAttribute("data-clipboard-text"),
      el.getAttribute("data-ipfs-cid"),
      ...el
        .querySelectorAll("a, [data-clipboard-text]")
        .flatMap((a) => [
          a.getAttribute("href"),
          a.getAttribute("data-clipboard-text"),
        ]),
    ];
    for (const value of values)
      for (const candidate of value?.match(
        /\b(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,99})\b/g,
      ) ?? [])
        candidates.add(bookCid(candidate).toString());
  }
  if (candidates.size > 1)
    throw Error("书页存在多个 IPFS 文件，请核对版本后使用 ipfs://文件CID");
  const file = field("file") ?? field("extension") ?? "";
  const book: Details = {
    cid: [...candidates][0],
    authors,
    md5: field("md5")
      ?.match(/\b[a-f0-9]{32}\b/i)?.[0]
      .toLowerCase(),
    format: file
      .match(/\b(epub|pdf|mobi|azw3|djvu|fb2|txt)\b/i)?.[1]
      .toLowerCase(),
    isbn: field("isbn13") ?? field("isbn") ?? field("isbn10"),
    language: field("language"),
    publisher: field("publisher"),
    year: field("year"),
  };
  const result = { ...work, title, book };
  assertWork(result);
  return result;
}

export async function inspectEbook(
  ref: Ebook,
  o: SiteOptions,
  saveTo?: string,
) {
  const work = ebookIdentity(ref, o);
  if (ref.site === "ipfs") return work;
  if (o.browser || o.keepLogin || o.siteDownload)
    return withSiteBrowser(ref, o, async (ctx) => {
      const page = ctx.pages()[0];
      const res = await page.goto(ref.page, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      if (res?.status() === 403 || res?.status() === 429)
        throw Error("书页拒绝访问或限流，请稍后重试");
      if (
        !(await page.locator("h1").count()) ||
        !page.url().startsWith(new URL(ref.page).origin + "/book/")
      ) {
        console.error("请在专用窗口完成验证或登录并回到原书页");
        await page.waitForURL(
          (url) =>
            url.origin === new URL(ref.page).origin &&
            url.pathname.startsWith("/book/" + ref.number + "/"),
          { timeout: 90000 },
        );
        await page.locator("h1").first().waitFor({ timeout: 90000 });
      }
      if (ebookLink(page.url())?.number !== ref.number)
        throw Error("书页编号不匹配");
      const result = parseBook(await page.content(), work);
      // Never trigger a quota-consuming site download. Accept a user click
      // only for the same book ID or when the book's file hash can be checked.
      if (o.siteDownload && saveTo) {
        console.error(
          "请在书页选择原档下载，下载会使用站点额度。等待 5 分钟。",
        );
        const file = await page.waitForEvent("download", { timeout: 300000 });
        const url = new URL(file.url());
        if (
          url.protocol !== "https:" ||
          url.username ||
          url.password ||
          url.port ||
          (!result.book.md5 &&
            (url.origin !== new URL(ref.page).origin ||
              !url.pathname.startsWith("/dl/" + ref.number + "/")))
        ) {
          await file.cancel();
          throw Error("无法核实下载与当前书籍的关联");
        }
        await file.saveAs(saveTo);
      }
      return result;
    });
  const res = await fetch(ref.page, {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(20000),
  }).catch(() => {
    throw Error("无法连接书页，请检查网络或使用 --browser");
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    if (res.status === 429) throw Error("书页请求限流，请稍后重试");
    throw Error("HTTP " + res.status + " " + restricted);
  }
  return parseBook(
    (await boundedBody(res, 5 * 1024 ** 2)).toString("utf8"),
    work,
  );
}

async function bookFormat(path: string) {
  const file = await open(path, "r");
  try {
    const head = Buffer.alloc(64);
    await file.read(head, 0, head.length, 0);
    if (head.toString("ascii", 0, 5) === "%PDF-") {
      const size = (await file.stat()).size;
      const tail = Buffer.alloc(Math.min(size, 1024));
      await file.read(tail, 0, tail.length, size - tail.length);
      if (tail.includes("%%EOF")) return "pdf";
    }
    if (
      head.readUInt32LE(0) === 0x04034b50 &&
      head.toString("ascii", 30, 58) === "mimetypeapplication/epub+zip"
    ) {
      const zip = await openPromise(path, { autoClose: false });
      try {
        for await (const entry of zip.eachEntry())
          if (entry.fileName === "META-INF/container.xml") return "epub";
      } finally {
        zip.close();
      }
    }
    throw Error("原档不是完整的 PDF 或标准 EPUB");
  } finally {
    await file.close();
  }
}

export async function prepareEbook(
  ref: Ebook,
  o: SiteOptions,
  scratch: string,
) {
  const path = o.archive ? resolve(o.archive) : join(scratch, "book");
  const work = await inspectEbook(ref, o, path);
  const { cid, md5, format } = work.book;
  if (format && !["epub", "pdf"].includes(format))
    throw Error("暂不支持此书的格式 " + format);
  if (o.archive) {
    if (!md5) throw Error("书页未提供 MD5，无法核对已有文件");
    if (!(await stat(path)).isFile()) throw Error("请选择单个原档");
  } else if (!o.siteDownload) {
    if (!cid)
      throw Error(
        "书页未提供文件 CID，可用 --site-download 在原站下载，用 --archive 核对有 MD5 的原档或直接提供 ipfs://文件CID",
      );
    await fetchBook(cid, path, o.ipfsGateway);
  }
  const actual = await bookFormat(path);
  if (format && format !== actual) throw Error("原档格式与书页不符");
  work.book.format = actual;
  const sha = createHash("sha256"),
    check = createHash("md5");
  for await (const part of createReadStream(path)) {
    sha.update(part);
    check.update(part);
  }
  if (md5 && check.digest("hex") !== md5) throw Error("原档与书页 MD5 不符");
  const result = await download(
    work,
    [
      {
        path: work.id + "." + actual,
        local: basename(path),
        sha256: sha.digest("hex"),
      },
    ],
    o.output,
    { localRoot: dirname(path) },
  );
  return { ...result, work };
}
