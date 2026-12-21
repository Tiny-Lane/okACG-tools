import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright-core";
import {
  checkImage,
  imageHeader,
  validateArchive,
  type PageSpec,
} from "./gallery.ts";
import { assertWork, type SourceWork, type SourceFile } from "./manifest.ts";
import { digest, download } from "./source.ts";
import { withSiteBrowser } from "./site-browser.ts";
import type { Book, SiteOptions } from "./sites.ts";

type Tag = { type: string; name: string; id?: number; slug?: string };
type Titles = { japanese?: string; english?: string; pretty?: string };
type RecordV2 = {
  id: string | number;
  media_id: string;
  title: Titles;
  tags: Tag[];
  num_pages: number;
  pages: PageSpec[];
};
const cdn = "https://i.nhentai.net/";
const headers = {
  "User-Agent": "okACG-tools/1.0 (https://github.com/Tiny-Lane/okACG-tools)",
};
const api = (ref: Book) => "https://nhentai.net/api/v2/galleries/" + ref.number;
const clean = (s: unknown) =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";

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
    u.search ||
    u.hash ||
    !/^i\d*\.nhentai\.net$/.test(u.hostname) ||
    !match ||
    Number(match[2]) !== n
  )
    return;
  return { media: match[1], ext: "." + match[3].toLowerCase() };
}

function metadata(
  source: SourceWork,
  titles: Titles,
  pages: number,
  tags: Tag[],
  o: SiteOptions,
) {
  const searchTitles = [
    ...new Set(
      [titles.japanese, titles.pretty, titles.english]
        .map(clean)
        .filter(Boolean),
    ),
  ];
  if (!searchTitles.length || !Array.isArray(tags))
    throw Error("画廊缺少题名或标签");
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > 3000)
    throw Error("请核对画廊页数，支持 1 至 3000 页");
  // Never let a display label replace the original or become an MF alias.
  const key = (t: string) =>
    t
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\p{P}\s]+/gu, "");
  const matches = (v: string) =>
    searchTitles.some((t) => t === v || (key(t) !== "" && key(t) === key(v)));
  let translation = source.translation;
  if (o.title && !matches(clean(o.title))) {
    const t = clean(o.title).normalize("NFKC");
    const prefix =
      /^(?:\(([^()]{1,48})\)|\[([^\[\]]{1,48})\]|【([^【】]{1,48})】)\s*(.+)$/u.exec(
        t,
      );
    const suffix =
      /^(.+?)\s*(?:\(([^()]{1,48})\)|\[([^\[\]]{1,48})\]|【([^【】]{1,48})】)$/u.exec(
        t,
      );
    const note =
      prefix && matches(prefix[4])
        ? prefix.slice(1, 4).find(Boolean)
        : suffix && matches(suffix[1])
          ? suffix.slice(2).find(Boolean)
          : undefined;
    if (
      !note ||
      !/翻[訳译]|机翻|機翻|汉化|漢化|译本|譯本|中文版|translat/i.test(note) ||
      (translation && key(note) !== key(translation))
    )
      throw Error(
        "手填题名与画廊原题及别名不符，请用 --translation 单独填写译本说明",
      );
    translation = note.trim();
  }
  if (o.pages && Number(o.pages) !== pages)
    throw Error("手填页数与画廊页数不一致");
  const typed = tags.map((t) => {
    const type = clean(t?.type).toLowerCase(),
      name = clean(t?.name);
    if (!type || !name) throw Error("无效的画廊标签");
    return {
      type,
      name,
      id: Number.isSafeInteger(t.id) ? t.id : undefined,
      slug: clean(t.slug) || undefined,
    };
  });
  // Validate independent evidence without fabricating tags from filenames or pixels.
  for (const expected of o.expectTags ?? []) {
    const split = expected.indexOf("=");
    const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
    if (
      split < 1 ||
      !typed.some(
        (t) =>
          t.type === normalize(expected.slice(0, split)) &&
          normalize(t.name) === normalize(expected.slice(split + 1)),
      )
    )
      throw Error("画廊标签不符，请核对 --expect-tag 类型=名称");
  }
  // A missing rating is not evidence of an all-ages release. Explicit adult markers win.
  const labels = typed
    .filter((t) => t.type === "tag" || t.type === "category")
    .map((t) => t.name.toLowerCase().replace(/[-_ ]+/g, " "));
  const adult = labels.some((t) =>
    ["r18", "r 18", "r18g", "r 18g", "adult", "explicit", "18+"].includes(t),
  );
  const safe = labels.some((t) =>
    ["non h", "non hentai", "all ages", "全年齢", "全年龄"].includes(t),
  );
  if (o.rating === "all-ages" && adult)
    throw Error("明确的限制级标签与全龄设置冲突");
  const nsfw =
    adult || o.rating === "r18" || (!safe && o.rating !== "all-ages");
  const ratingSource = adult
    ? "adult-tag"
    : o.rating
      ? "explicit"
      : safe
        ? "all-ages-tag"
        : "unknown-restricted";
  const work = {
    ...source,
    title: searchTitles[0],
    translation,
    pages,
    searchTitles,
    tags: typed,
    nsfw,
    ratingSource,
  };
  assertWork(work);
  return work;
}

async function readGallery(
  page: Page,
  ref: Book,
  source: SourceWork,
  o: SiteOptions,
) {
  const response = await page.goto(ref.page, {
    waitUntil: "domcontentloaded",
    timeout: 20000,
  });
  const challenge =
    "原站要求 Cloudflare 验证或拒绝访问，请关闭 --browser 使用公开 v2，或使用已保存的资料和归档";
  if (
    [403, 429].includes(response?.status() ?? 0) ||
    response?.headers()["cf-mitigated"] === "challenge"
  )
    throw Error(challenge);
  if (!response?.ok()) throw Error("画廊页面 HTTP " + response?.status());
  const state = await page
    .waitForFunction(
      () => {
        if (
          /just a moment|attention required|security verification|请稍候/i.test(
            document.title,
          ) ||
          document.querySelector(
            '#challenge-form,#challenge-running,iframe[src*="challenges.cloudflare.com"]',
          )
        )
          return "challenge";
        if (document.querySelector("#info h1")) return "ready";
      },
      undefined,
      { timeout: 8000 },
    )
    .catch(() => {
      throw Error("无法识别画廊页面，请用公开 v2 核对");
    });
  if ((await state.jsonValue()) === "challenge") throw Error(challenge);
  const u = new URL(page.url());
  if (u.origin + u.pathname.replace(/\/?$/, "/") !== ref.page)
    throw Error("画廊地址不匹配");
  const data = await page.evaluate(() => {
    const text = (s: string) =>
      document.querySelector(s)?.textContent?.trim() || "";
    const lines = [...document.querySelectorAll("#tags .tag-container")];
    const count = lines
      .find((x) => /^\s*Pages\s*:/i.test(x.textContent ?? ""))
      ?.querySelector(".name")?.textContent;
    const tags = [
      ...document.querySelectorAll<HTMLAnchorElement>("#tags a.tag"),
    ].flatMap((a) => {
      const [, type, slug] = a.pathname.split("/");
      const name = a.querySelector(".name")?.textContent?.trim();
      return type && slug && name ? [{ type, slug, name }] : [];
    });
    return {
      title: { english: text("#info h1"), japanese: text("#info h2") },
      pages: Number(count?.replace(/,/g, "")),
      tags,
    };
  });
  return metadata(source, data.title, data.pages, data.tags, o);
}

// A saved snapshot contains public gallery facts only, without related galleries or comments.
async function details(ref: Book, source: SourceWork, o: SiteOptions) {
  let row: RecordV2;
  if (o.metadata) {
    const st = await lstat(o.metadata);
    if (!st.isFile() || st.size > 8 * 1024 ** 2)
      throw Error("需要本地 v2 资料 JSON");
    row = JSON.parse(
      (await readFile(o.metadata, "utf8")).replace(/^\uFEFF/, ""),
    );
  } else {
    const res = await fetch(api(ref), {
      credentials: "omit",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok)
      throw Error(
        "nhentai v2 HTTP " +
          res.status +
          "，请检查访问权限或稍后重试，也可使用已保存的 --metadata",
      );
    row = (await res.json()) as RecordV2;
  }
  if (
    String(row?.id) !== ref.number ||
    !/^[1-9]\d*$/.test(String(row.media_id)) ||
    !Array.isArray(row.pages) ||
    row.pages.length !== row.num_pages ||
    !row.title
  )
    throw Error("v2 画廊编号或页数不一致");
  const work = metadata(source, row.title, row.num_pages, row.tags, o);
  const pages = [...row.pages]
    .sort((a, b) => a.number - b.number)
    .map((p, i) => {
      const path = String(p.path).replace(/^\//, "");
      if (
        p.number !== i + 1 ||
        !/^galleries\/\d+\/\d+\.[a-z]+$/i.test(path) ||
        pageImage(cdn + path, i + 1)?.media !== String(row.media_id) ||
        ![p.width, p.height].every((n) => Number.isSafeInteger(n) && n > 0)
      )
        throw Error("无效的 v2 图片路径、页码或尺寸，第 " + (i + 1) + " 页");
      return { number: p.number, path, width: p.width, height: p.height };
    });
  const { japanese, english, pretty } = row.title;
  const snapshot = {
    id: row.id,
    media_id: row.media_id,
    title: {
      japanese: clean(japanese),
      english: clean(english),
      pretty: clean(pretty),
    },
    num_pages: pages.length,
    tags: work.tags,
    pages,
  };
  if (o.saveMetadata)
    await writeFile(o.saveMetadata, JSON.stringify(snapshot, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  return {
    ...work,
    gallery: {
      api: api(ref),
      evidence: o.metadata ? "snapshot" : "v2",
      mediaId: String(row.media_id),
      titles: snapshot.title,
      pages,
    },
  };
}

export async function inspectBook(
  ref: Book,
  source: SourceWork,
  o: SiteOptions,
) {
  if (o.browser || o.keepLogin)
    return withSiteBrowser(ref, o, (ctx) =>
      readGallery(ctx.pages()[0], ref, source, o),
    );
  return details(ref, source, o);
}

async function fetchPage(spec: PageSpec, stop: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(45000)]);
    try {
      const res = await fetch(cdn + spec.path, {
        credentials: "omit",
        redirect: "error",
        headers,
        signal,
      });
      const max = 30 * 1024 ** 2;
      if (
        res.status !== 200 ||
        !res.body ||
        Number(res.headers.get("content-length")) > max
      ) {
        await res.body?.cancel();
        if (res.status >= 500 && attempt < 2) {
          await sleep(500 * 2 ** attempt, undefined, { signal: stop });
          continue;
        }
        throw Error(
          "第 " + spec.number + " 页无法下载或过大，HTTP " + res.status,
        );
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > max) throw Error("单页超过 30 MiB");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const ext = extname(spec.path).toLowerCase();
      if (!imageHeader(ext, body))
        throw Error("第 " + spec.number + " 页图片格式不符");
      checkImage(body, ext, spec);
      return body;
    } catch (err) {
      if (
        stop.aborted ||
        attempt >= 2 ||
        !(err instanceof TypeError || signal.aborted)
      )
        throw err;
      await sleep(500 * 2 ** attempt, undefined, { signal: stop });
    }
  }
}
export async function prepareBook(
  ref: Book,
  source: SourceWork,
  o: SiteOptions,
  scratch: string,
) {
  const browser =
    o.browser || o.keepLogin
      ? await withSiteBrowser(ref, o, (ctx) =>
          readGallery(ctx.pages()[0], ref, source, o),
        )
      : undefined;
  const work = await details(ref, source, o);
  if (
    browser &&
    (browser.pages !== work.pages ||
      !browser.searchTitles.some((t) => work.searchTitles.includes(t)))
  )
    throw Error("画廊页面与 v2 提供的题名或页数不符");
  if (o.archive) {
    const file = resolve(o.archive),
      name = basename(file);
    const st = await lstat(file);
    if (!st.isFile() || !st.size || st.size > 2048 * 1024 ** 2)
      throw Error("需要普通 ZIP/CBZ 文件，最大 2 GiB");
    const hash = await digest(file);
    await validateArchive(file, work.pages, work.gallery.pages);
    return {
      ...(await download(
        work,
        [{ path: name, local: name, sha256: hash }],
        o.output,
        { localRoot: await realpath(dirname(file)) },
      )),
      work,
    };
  }
  // Reserve indices synchronously. Workers complete out of order but archive order stays stable.
  const items: SourceFile[] = [];
  const cancel = new AbortController();
  let cursor = 0,
    total = 0;
  async function worker() {
    while (cursor < work.pages && !cancel.signal.aborted) {
      const i = cursor++,
        spec = work.gallery.pages[i];
      const body = await fetchPage(spec, cancel.signal);
      total += body.length;
      if (total + work.pages * 256 > 2048 * 1024 ** 2)
        throw Error("画廊超过 2 GiB");
      const path =
        String(i + 1).padStart(4, "0") + extname(spec.path).toLowerCase();
      await writeFile(join(scratch, path), body, { flag: "wx", mode: 0o600 });
      items[i] = { path, local: path, size: body.length };
    }
  }
  const tasks = Array.from({ length: Math.min(work.pages, 3) }, worker);
  try {
    await Promise.all(tasks);
  } catch (error) {
    cancel.abort();
    await Promise.allSettled(tasks);
    throw error;
  }
  return {
    ...(await download(work, items, o.output, { localRoot: scratch })),
    work,
  };
}
