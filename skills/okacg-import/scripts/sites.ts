import {
  ebookLink,
  ebookIdentity,
  inspectEbook,
  prepareEbook,
  type Ebook,
} from "./zlibrary.ts";
import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertWork, media, type Media, type SourceWork } from "./manifest.ts";
import type { GalleryOptions } from "./gallery.ts";
import { preparedPath } from "./source.ts";
import { temporaryRoot } from "./temporary.ts";
import { inspectBook, prepareBook } from "./nhentai.ts";
import { inspectPurchase, preparePurchase } from "./dlsite.ts";

export type SiteOptions = GalleryOptions & {
  ipfsGateway?: string;
  siteDownload?: boolean;
  expectTags?: string[];
  translation?: string;
  mediaType?: string;
  rating?: string;
  metadata?: string;
  saveMetadata?: string;
};
export type Book = { site: "nhentai"; number: string; page: string };
export type Purchase = {
  site: "dlsite";
  shop: string;
  number: string;
  page: string;
};
export type Site = Book | Purchase | Ebook;

// Keep bare RJ numbers assigned to ASMR.ONE. Never persist referral or signed query strings.
export function siteLink(input: string): Site | undefined {
  const ebook = ebookLink(input);
  if (ebook) return ebook;
  if (!/^https?:/i.test(input)) return;
  const u = new URL(input);
  if (!["nhentai.net", "www.dlsite.com", "dlsite.com"].includes(u.hostname))
    return;
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    /[\\\x00-\x1f]/.test(input)
  )
    throw Error("请使用原站 HTTPS 作品链接");
  if (u.hostname === "nhentai.net") {
    const m = /^\/g\/([1-9]\d{0,11})\/?$/.exec(u.pathname);
    if (!m) throw Error("请提供 nhentai 画廊链接 /g/编号/");
    return {
      site: "nhentai",
      number: m[1],
      page: "https://nhentai.net/g/" + m[1] + "/",
    };
  }
  const m =
    /^\/([a-z0-9_-]+)\/work\/=\/product_id\/([RBV]J\d{6,10})\.html\/?$/i.exec(
      u.pathname,
    );
  if (!m) throw Error("请提供 DLsite 商品页链接，勿传下载链接");
  const shop = m[1].toLowerCase(),
    number = m[2].toUpperCase();
  return {
    site: "dlsite",
    shop,
    number,
    page:
      "https://www.dlsite.com/" +
      shop +
      "/work/=/product_id/" +
      number +
      ".html",
  };
}
export function sourceIdentity(ref: Site, o: SiteOptions): SourceWork {
  if (ref.site === "ipfs" || ref.site === "zlibrary")
    return ebookIdentity(ref, o);
  const dl = ref.site === "dlsite";
  if (
    dl &&
    (o.expectTags !== undefined ||
      o.translation !== undefined ||
      o.metadata !== undefined ||
      o.saveMetadata !== undefined ||
      o.rating !== undefined)
  )
    throw Error("画廊资料和分级参数不适用于 DLsite");
  if (o.rating !== undefined && !["all-ages", "r18"].includes(o.rating))
    throw Error("分级需要 --rating all-ages 或 r18");
  if (
    o.metadata !== undefined &&
    (!o.metadata || !o.archive || o.saveMetadata !== undefined)
  )
    throw Error("离线资料 --metadata 需要 --archive");
  if (
    o.saveMetadata !== undefined &&
    (!o.saveMetadata || o.keepLogin || o.browser)
  )
    throw Error("保存 v2 资料需要指定 JSON 路径，不可使用浏览器");
  if (dl && (!o.mediaType || !Object.hasOwn(media, o.mediaType)))
    throw Error("DLsite 需指定 --media-type voice|audio|manga|novel|video");
  if ((!dl && o.mediaType !== undefined) || (dl && o.pages !== undefined))
    throw Error("来源参数不匹配");
  if (o.archive !== undefined && (!o.archive || o.keepLogin || o.browser))
    throw Error("请单独选择本地文件或浏览器");
  if (o.title !== undefined || o.pages !== undefined) {
    if (
      !o.archive ||
      (o.title !== undefined && !o.title.trim()) ||
      (o.pages !== undefined && !/^[1-9]\d{0,3}$/.test(o.pages))
    )
      throw Error("题名和页数仅用于核验 --archive，请检查参数");
  }
  const work: SourceWork = {
    id: ref.site + "-" + ref.number,
    translation: o.translation?.trim(),
    title: o.title?.trim() || ref.number,
    page: ref.page,
    mediaType: dl ? (o.mediaType as Media) : "manga",
    nsfw: dl ? true : undefined,
    catalogNumber: dl ? ref.number : undefined,
  };
  assertWork(work);
  return work;
}

export async function inspectSite(ref: Site, o: SiteOptions) {
  if (ref.site === "ipfs" || ref.site === "zlibrary")
    return inspectEbook(ref, o);
  const source = sourceIdentity(ref, o);
  return ref.site === "nhentai"
    ? inspectBook(ref, source, o)
    : inspectPurchase(ref, source, o);
}
export async function prepareSite(ref: Site, o: SiteOptions) {
  const source = sourceIdentity(ref, o);
  const dir = preparedPath(source, o.output);
  if (
    await lstat(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    })
  )
    throw Error(
      "原档目录已存在，请核对后使用 --prepared 或更换输出目录 " + dir,
    );
  const root = o.output ?? temporaryRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(root, ".prepare-" + source.id + "-"));
  try {
    if (ref.site === "ipfs" || ref.site === "zlibrary")
      return await prepareEbook(ref, o, scratch);
    return ref.site === "nhentai"
      ? await prepareBook(ref, source, o, scratch)
      : await preparePurchase(ref, source, o, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
