import { createWriteStream } from "node:fs";
import { lstat, realpath, rename } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { openPromise } from "yauzl";
import type { BrowserContext, Download, Page } from "playwright-core";
import {
  assertWork,
  isAudioMedia,
  media,
  safePath,
  type SourceFile,
  type SourceWork,
} from "./manifest.ts";
import { download } from "./source.ts";
import { withSiteBrowser } from "./site-browser.ts";
import { type Purchase, type SiteOptions } from "./sites.ts";

export async function inspectPurchase(
  ref: Purchase,
  source: SourceWork,
  o: SiteOptions,
) {
  if (o.title) return source;
  const res = await fetch(
    "https://www.dlsite.com/" +
      ref.shop +
      "/product/info/ajax?product_id=" +
      ref.number,
    {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!res.ok) throw Error("DLsite 商品资料 HTTP " + res.status);
  const item = (
    (await res.json()) as Record<
      string,
      { work_name: string; work_type: string; age_category: number | string }
    >
  )[ref.number];
  if (!item?.work_name) throw Error("商品编号不存在或与原站不符");
  const work = {
    ...source,
    title: item.work_name,
    nsfw: String(item.age_category) !== "0",
    productType: item.work_type,
  };
  assertWork(work);
  return work;
}

export function matchesPurchase(ref: Purchase, url: string, name: string) {
  const u = new URL(url);
  return (
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    !u.port &&
    /(^|\.)dlsite\.com$/.test(u.hostname) &&
    new RegExp("^" + ref.number + "(?:[_. -]|$)", "i").test(name) &&
    !/[\\/:]/.test(name)
  );
}

// The account owner chooses the download in the official library. No purchase or playback automation.
async function receive(ctx: BrowserContext, ref: Purchase, scratch: string) {
  const url = "https://www.dlsite.com/" + ref.shop + "/mypage/userbuy";
  console.error(
    "请在官方已购列表登录，选择 " +
      ref.number +
      " 的单文件原档下载。仅接收对应编号的文件。",
  );
  const page = ctx.pages()[0];
  let timer: NodeJS.Timeout | undefined;
  const result = await new Promise<Download>((resolve, reject) => {
    const watch = (p: Page) =>
      p.on("download", (d) => {
        if (matchesPurchase(ref, d.url(), d.suggestedFilename())) resolve(d);
        else {
          void d.cancel().catch(() => {});
          reject(
            Error("文件名或来源与目标品番不符。请人工核实后用 --archive 导入"),
          );
        }
      });
    ctx.on("page", watch);
    ctx.pages().forEach(watch);
    ctx.once("close", () => reject(Error("下载窗口已关闭")));
    timer = setTimeout(() => reject(Error("等待已购下载超时")), 15 * 60 * 1000);
    void page
      .goto(url, { waitUntil: "domcontentloaded" })
      .catch(() => reject(Error("无法打开官方已购列表")));
  }).finally(() => clearTimeout(timer));
  const path = join(scratch, safePath(result.suggestedFilename()));
  await result.saveAs(path).catch(() => {
    throw Error("官方文件下载未完成");
  });
  return path;
}

const audio = /\.(mp3|flac|wav|ogg|opus|aac|m4a|webm)$/i;
async function unpack(path: string, scratch: string, work: SourceWork) {
  const zip = await openPromise(path, { autoClose: false }).catch(() => {
    throw Error("需要完整、未加密的单卷 ZIP");
  });
  const files: SourceFile[] = [];
  const names = new Set<string>();
  let bytes = 0,
    stored = true,
    tracks = 0;
  try {
    if (zip.entryCount > 10000) throw Error("ZIP 条目过多");
    for await (const e of zip.eachEntry()) {
      const name = safePath(e.fileName.replace(/\/$/, ""));
      const kind = (e.externalFileAttributes >>> 16) & 0xf000;
      if (
        names.has(name) ||
        e.isEncrypted() ||
        (kind && kind !== (e.fileName.endsWith("/") ? 0x4000 : 0x8000))
      )
        throw Error("不接受重复路径、加密或特殊文件");
      names.add(name);
      if (e.fileName.endsWith("/")) continue;
      if (
        /\.(exe|dll|bat|cmd|msi|vbs|ps1|lnk|scr|iso|dlst|dlsite)$/i.test(name)
      )
        throw Error("不接受程序或受保护的发行包");
      bytes += e.uncompressedSize;
      if (bytes > 16 * 1024 ** 3) throw Error("展开后文件超出 16 GiB");
      if (audio.test(name)) {
        if (!e.uncompressedSize) throw Error("空音轨");
        tracks++;
        if (e.compressionMethod !== 0) stored = false;
      }
      // Never use a ZIP member name as a filesystem path. Verify every byte before packaging.
      const local = "member-" + files.length;
      let count = 0,
        sum = 0;
      await pipeline(
        await zip.openReadStreamPromise(e),
        async function* (stream) {
          for await (const chunk of stream) {
            count += chunk.length;
            if (count > e.uncompressedSize) throw Error("文件大小异常");
            sum = crc32(chunk, sum);
            yield chunk;
          }
        },
        createWriteStream(join(scratch, local), { mode: 0o600, flags: "wx" }),
      );
      if (count !== e.uncompressedSize || sum !== e.crc32)
        throw Error("ZIP 校验失败");
      files.push({ path: name, local, size: count });
    }
  } finally {
    zip.close();
  }
  if (isAudioMedia(work.mediaType)) {
    if (!tracks) throw Error("原档中没有支持的音轨");
    if (stored) return;
    return files;
  }
  if (
    work.mediaType === "manga" &&
    files.some((x) => /\.(png|webp|gif|avif|jpe?g)$/i.test(x.path)) &&
    !files.some((x) => /\.(pdf|epub|cbz)$/i.test(x.path))
  )
    return;
  const candidates = files.filter(
    (x) =>
      (media[work.mediaType] as readonly string[]).includes(
        extname(x.path).toLowerCase(),
      ) && extname(x.path).toLowerCase() !== ".zip",
  );
  if (candidates.length !== 1)
    throw Error("请核对卷次和格式，需选择单个可投稿的文件");
  return candidates;
}
export async function preparePurchase(
  ref: Purchase,
  source: SourceWork,
  o: SiteOptions,
  scratch: string,
) {
  const work = await inspectPurchase(ref, source, o);
  const file = o.archive
    ? resolve(o.archive)
    : await withSiteBrowser(ref, o, (ctx) => receive(ctx, ref, scratch));
  const name = basename(file),
    ext = extname(name).toLowerCase();
  const st = await lstat(file);
  if (!st.isFile() || !st.size || st.size > 16 * 1024 ** 3)
    throw Error("原档为空、过大或不是普通文件");
  if (
    /^[RBV]J\d+/i.test(name) &&
    name.match(/^[RBV]J\d+/i)![0].toUpperCase() !== ref.number
  )
    throw Error("本地文件品番不匹配");
  let files: SourceFile[] | undefined;
  if (ext === ".zip" || (work.mediaType === "manga" && ext === ".cbz"))
    files = await unpack(file, scratch, work);
  else if (
    !(media[work.mediaType] as readonly string[]).includes(ext) &&
    !(isAudioMedia(work.mediaType) && audio.test(name))
  )
    throw Error("不支持此格式、分卷包或受保护的下载");
  const result = await download(
    work,
    files ?? [{ path: name, local: name, size: st.size }],
    o.output,
    { localRoot: files ? scratch : await realpath(dirname(file)) },
  );
  // A persistent workspace keeps the vendor file when preparation changed the container.
  // Local inputs already exist outside scratch and should never be moved.
  if (
    !o.archive &&
    o.output !== undefined &&
    (files || ext !== extname(result.artifact))
  ) {
    const original = join(result.dir, "source" + ext);
    await rename(file, original);
    return { ...result, work, original };
  }
  return { ...result, work };
}
