import { imageSize } from "image-size";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { openPromise } from "yauzl";
import { assertWork, safePath, type SourceWork } from "./manifest.ts";
import { digest, download, preparedPath } from "./source.ts";

export type Gallery = {
  site: "E-Hentai" | "ExHentai";
  gid: number;
  token: string;
  page: string;
};
export type Evidence = {
  title: string;
  originalTitle?: string;
  pages: number;
  category?: string;
  tags?: string[];
};
export type GalleryWork = SourceWork & {
  gallery: Evidence & { site: Gallery["site"]; gid: number };
  searchTitles: string[];
};
export type GalleryOptions = {
  browser?: boolean;
  keepLogin?: boolean;
  archive?: string;
  title?: string;
  pages?: string;
  output?: string;
};

// A gallery URL is an identity, never an archive endpoint or an arbitrary redirect.
export function galleryLink(input: string): Gallery | undefined {
  if (!/^https?:/i.test(input)) return;
  const u = new URL(input);
  if (!["e-hentai.org", "exhentai.org"].includes(u.hostname)) return;
  const m = /^\/g\/([1-9]\d{0,14})\/([a-f0-9]{10})\/?$/i.exec(u.pathname);
  if (
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password ||
    !m ||
    /[\\\x00-\x1f]/.test(input)
  )
    throw Error("请提供 HTTPS 画廊链接 /g/编号/标识/，不要提供单页或下载地址");
  return {
    site: u.hostname === "exhentai.org" ? "ExHentai" : "E-Hentai",
    gid: Number(m[1]),
    token: m[2],
    page: u.origin + "/g/" + m[1] + "/" + m[2] + "/",
  };
}
function clean(value: unknown) {
  return typeof value === "string"
    ? value
        .replace(/[\x00-\x1f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}
export function galleryWork(ref: Gallery, e: Evidence): GalleryWork {
  const title = clean(e.title),
    originalTitle = clean(e.originalTitle);
  if (!title || !Number.isSafeInteger(e.pages) || e.pages <= 0)
    throw Error("缺少可信的画廊题名或总页数");
  // Preserve the original wording. A normalized search string is only a lookup hint.
  const titles = [originalTitle, title].filter(Boolean);
  const searchTitles = Array.from(
    new Set(
      [
        ...titles,
        ...titles.map((x) =>
          x
            .replace(/^(?:\([^)]*\)\s*|\[[^\]]*\]\s*)+/, "")
            .replace(/\s*\[[^\]]*\]\s*$/, "")
            .trim(),
        ),
      ].filter(Boolean),
    ),
  );
  const work: GalleryWork = {
    id: "gallery-" + ref.gid,
    title: originalTitle || title,
    mediaType: "manga",
    nsfw: true,
    page: ref.page,
    searchTitles,
    gallery: {
      site: ref.site,
      gid: ref.gid,
      title,
      originalTitle: originalTitle || undefined,
      pages: e.pages,
      category: clean(e.category) || undefined,
      tags: (e.tags || []).map(clean).filter(Boolean).slice(0, 250),
    },
  };
  assertWork(work);
  return work;
}

// Public E-H metadata only. An ExHentai URL never goes to the public API.
export async function publicGallery(ref: Gallery): Promise<GalleryWork> {
  if (ref.site !== "E-Hentai")
    throw Error(
      "ExHentai 请使用 --browser 登录后读取，或提供本地归档和已核实的题名、页数",
    );
  const response = await fetch("https://api.e-hentai.org/api.php", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "omit",
    redirect: "error",
    body: JSON.stringify({
      method: "gdata",
      gidlist: [[ref.gid, ref.token]],
      namespace: 1,
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok)
    throw Error(
      "画廊公开资料不可用，HTTP " + response.status + "。请使用 --browser 核对",
    );
  const row = (
    (await response.json()) as { gmetadata?: Record<string, unknown>[] }
  ).gmetadata?.[0];
  if (
    !row ||
    row.error ||
    Number(row.gid) !== ref.gid ||
    row.token !== ref.token ||
    row.expunged ||
    !Array.isArray(row.tags)
  )
    throw Error("画廊不可用或标识不匹配，请在原站核对访问权限");
  return galleryWork(ref, {
    title: clean(row.title),
    originalTitle: clean(row.title_jpn),
    category: clean(row.category),
    pages: Number(row.filecount),
    tags: row.tags,
  });
}

// Read and checksum entries in place. Retain the original archive byte for byte.
export function imageHeader(ext: string, b: Buffer) {
  const sig = (start: number, end: number) => b.toString("latin1", start, end);
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return sig(0, 3) === "\xff\xd8\xff";
    case ".png":
      return sig(0, 8) === "\x89PNG\r\n\x1a\n";
    case ".gif":
      return ["GIF87a", "GIF89a"].includes(sig(0, 6));
    case ".webp":
      return sig(0, 4) === "RIFF" && sig(8, 12) === "WEBP";
    case ".avif":
      return sig(4, 8) === "ftyp" && ["avif", "avis"].includes(sig(8, 12));
    default:
      return false;
  }
}
export type PageSpec = {
  number: number;
  path: string;
  width: number;
  height: number;
};
export function checkImage(data: Buffer, ext: string, spec: PageSpec) {
  verifySize(imageSize(data), ext, spec);
}
function verifySize(
  size: { width: number; height: number },
  ext: string,
  spec: PageSpec,
) {
  const canonical = (v: string) => v.toLowerCase().replace(".jpeg", ".jpg");
  if (
    canonical(ext) !== canonical(extname(spec.path)) ||
    size.width !== spec.width ||
    size.height !== spec.height
  )
    throw Error("第 " + spec.number + " 页的格式或尺寸与画廊不一致");
}
export async function validateArchive(
  path: string,
  expected: number,
  specs?: PageSpec[],
) {
  const measurements: {
    name: string;
    ext: string;
    width: number;
    height: number;
  }[] = [];
  const st = await lstat(path);
  if (
    !st.isFile() ||
    !st.size ||
    st.size > 2048 * 1024 * 1024 ||
    !/\.(zip|cbz)$/i.test(path)
  )
    throw Error("需要原始 ZIP/CBZ，最大 2 GiB");
  if (!Number.isSafeInteger(expected) || expected < 1 || expected > 3000)
    throw Error("画廊页数超出站点范围");
  const zip = await openPromise(path, {
    autoClose: false,
    strictFileNames: true,
  }).catch(() => {
    throw Error("归档无法打开，请检查下载是否完整");
  });
  const names = new Set<string>();
  let pages = 0,
    total = 0;
  try {
    if (zip.entryCount > 10000) throw Error("归档内文件过多");
    for await (const entry of zip.eachEntry()) {
      const name = safePath(entry.fileName.replace(/\/$/, ""));
      if (
        entry.isEncrypted() ||
        names.has(name) ||
        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
      )
        throw Error("归档包含加密项、重复路径或符号链接");
      names.add(name);
      if (entry.fileName.endsWith("/")) continue;
      const image =
        /\.(jpe?g|png|gif|webp|avif)$/i.test(name) &&
        !basename(name).startsWith(".") &&
        !name.split("/").includes("__MACOSX");
      total += entry.uncompressedSize;
      if (
        total > 3000 * 1024 * 1024 ||
        (image && entry.uncompressedSize > 30 * 1024 * 1024)
      )
        throw Error("归档解压大小或单页大小超出站点限制");
      let size = 0,
        sum = 0,
        head = Buffer.alloc(0);
      const chunks: Buffer[] = [];
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        if (image && specs) chunks.push(chunk);
        size += chunk.length;
        sum = crc32(chunk, sum);
        if (head.length < 16)
          head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
      }
      if (size !== entry.uncompressedSize || sum !== entry.crc32)
        throw Error("归档校验失败");
      if (image) {
        if (!imageHeader(extname(name).toLowerCase(), head))
          throw Error("图片内容与扩展名不符");
        if (specs) {
          const { width, height } = imageSize(Buffer.concat(chunks));
          measurements.push({ name, ext: extname(name), width, height });
        }
        pages++;
      }
    }
  } finally {
    zip.close();
  }
  if (pages !== expected)
    throw Error(
      "页数不一致，画廊 " +
        expected +
        " 页，归档内可识别 " +
        pages +
        " 页。请核对版本和格式",
    );
  if (specs) {
    // Compare in the same natural filename order as the reader, not ZIP insertion order.
    measurements.sort((a, b) =>
      a.name.localeCompare(b.name, "en", { numeric: true }),
    );
    measurements.forEach((p, i) => {
      const spec = specs[i];
      if (!spec) throw Error("缺少画廊页资料");
      verifySize(p, p.ext, spec);
    });
  }
  return pages;
}

export async function saveGallery(
  work: GalleryWork,
  file: string,
  root?: string,
) {
  const path = resolve(file);
  const sha256 = await digestChecked(path, work.gallery.pages);
  const name = basename(path);
  const result = await download(
    work,
    [{ path: name, local: name, sha256 }],
    root,
    { localRoot: await realpath(dirname(path)) },
  );
  return { ...result, work, pages: work.gallery.pages };
}
async function digestChecked(path: string, pages: number) {
  await validateArchive(path, pages);
  return digest(path);
}

export async function inspectGallery(ref: Gallery, options: GalleryOptions) {
  if (options.title !== undefined || options.pages !== undefined) {
    if (
      !options.archive ||
      !options.title ||
      !options.pages ||
      !/^\d+$/.test(options.pages) ||
      options.browser ||
      options.keepLogin
    )
      throw Error("离线核对需同时传入 --archive、--title 和 --pages");
    return galleryWork(ref, {
      title: options.title,
      pages: Number(options.pages),
    });
  }
  if (options.browser || options.keepLogin || ref.site === "ExHentai") {
    const { browseGallery } = await import("./gallery-browser.ts");
    return browseGallery(ref, options, async (work) => work);
  }
  return publicGallery(ref);
}

export async function prepareGallery(ref: Gallery, options: GalleryOptions) {
  // Check before opening the paid archive window. Never overwrite a prepared original.
  const dir = preparedPath(
    {
      id: "gallery-" + ref.gid,
      page: ref.page,
      title: "gallery",
      mediaType: "manga",
    },
    options.output,
  );
  const exists = await lstat(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (exists)
    throw Error(
      "归档目录已存在，请核对 original.json 后改用 --prepared，或更换 --output：" +
        dir,
    );
  if (options.archive) {
    const work = await inspectGallery(ref, options);
    return saveGallery(work, options.archive, options.output);
  }
  if (options.title !== undefined || options.pages !== undefined)
    throw Error("只有离线导入才接受手填题名和页数");
  const { browseGallery } = await import("./gallery-browser.ts");
  return browseGallery(ref, options, async (work, receive) => {
    const file = await receive();
    return saveGallery(work, file, options.output);
  });
}
