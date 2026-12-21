import { readFile, realpath, lstat } from "node:fs/promises";
import { resolve, relative, isAbsolute, extname, basename } from "node:path";
import { inspectAsmr } from "./asmr.ts";

export const media = {
  audio: [".zip"],
  voice: [".zip"],
  manga: [".zip", ".cbz", ".epub", ".pdf"],
  novel: [".txt", ".md", ".markdown", ".epub", ".pdf"],
  video: [".mp4", ".m4v", ".webm"],
} as const;
export type Media = keyof typeof media;
// Both catalog categories use the same original ZIP and audio upload scope.
export function isAudioMedia(type: Media) {
  return type === "audio" || type === "voice";
}

export type SourceWork = {
  id: string;
  title: string;
  translation?: string;
  nsfw?: boolean;
  mediaType: Media;
  catalogNumber?: string;
  page?: string;
  release?: string;
};
export type SourceFile = {
  path: string;
  url?: string;
  local?: string;
  size?: number;
  duration?: number;
  sha256?: string;
};
export type Source = { work: SourceWork; items: SourceFile[] };

function clean(value: unknown, label: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 500 ||
    /[\x00-\x1f]/.test(value)
  )
    throw Error("无效的 " + label);
  return value.trim();
}
export function web(value: string) {
  if (!URL.canParse(value) || /[\\\x00-\x1f]/.test(value))
    throw Error("无效的来源地址");
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password || u.hash)
    throw Error("来源必须为不含账号密码的 HTTPS 地址");
  return u;
}
export function safePath(name: string) {
  if (
    typeof name !== "string" ||
    Buffer.byteLength(name) > 2048 ||
    /[:\\\x00-\x1f]/.test(name) ||
    name.split("/").some((x) => !x || x === "." || x === "..")
  )
    throw Error("文件路径无效");
  return name;
}
export function assertWork(work: SourceWork) {
  if (
    !/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(String(work.id)) ||
    typeof work.id !== "string" ||
    /[.]$/.test(String(work.id))
  )
    throw Error("无效的作品 ID");
  clean(work.title, "title");
  if (
    work.translation !== undefined &&
    Array.from(clean(work.translation, "译本说明")).length > 48
  )
    throw Error("译本说明最多 48 字");
  if (work.page !== undefined && web(work.page).search)
    throw Error("作品页不能含查询串");
  if (!Object.hasOwn(media, work.mediaType)) throw Error("未知投稿类型");
  if (work.nsfw !== undefined && typeof work.nsfw !== "boolean")
    throw Error("nsfw 必须为布尔值");
}
export function checkFiles(items: SourceFile[]) {
  if (!items.length || items.length > 10000)
    throw Error("文件数量须在 1 到 10000 之间");
  const seen = new Set<string>();
  for (const item of items) {
    safePath(item.path);
    if (seen.has(item.path)) throw Error("重复路径 " + item.path);
    seen.add(item.path);
    if (
      item.size !== undefined &&
      (!Number.isSafeInteger(item.size) || item.size < 0)
    )
      throw Error("文件大小无效");
    if (item.sha256 !== undefined && !/^[a-f0-9]{64}$/i.test(item.sha256))
      throw Error("文件 sha256 无效");
    if ((item.url !== undefined) === (item.local !== undefined))
      throw Error("每个文件只填写 url 或 local 之一");
    if (item.url !== undefined) web(item.url);
    if (item.local !== undefined) safePath(item.local);
  }
}
// An input document describes data only. Its origin or local root must be
// independently approved by the caller. Do not run scripts from the document.
export async function inspect(input: string): Promise<Source> {
  if (!input.toLowerCase().endsWith(".json")) {
    if (
      /^https?:/i.test(input) &&
      !/^https:\/\/(www\.)?asmr\.one\/work\//i.test(input)
    )
      throw Error("请由 Agent 按 Skill 生成来源清单，传入本地 JSON 文件");
    return inspectAsmr(input);
  }
  const { work: raw, files } = JSON.parse(
    (await readFile(input, "utf8")).replace(/^\uFEFF/, ""),
  );
  if (!raw || !Array.isArray(files)) throw Error("缺少 work 或 files");
  const work: SourceWork = {
    id: clean(raw.id, "id"),
    page:
      raw.page === undefined ? undefined : web(clean(raw.page, "page")).href,
    title: clean(raw.title, "title"),
    mediaType: raw.mediaType,
    nsfw: raw.nsfw,
    catalogNumber:
      raw.catalogNumber === undefined
        ? undefined
        : clean(raw.catalogNumber, "catalogNumber"),
    release:
      raw.release === undefined ? undefined : clean(raw.release, "release"),
  };
  assertWork(work);
  const items = files.map(({ path, url, local, size, sha256 }: SourceFile) => ({
    path,
    url,
    local,
    size,
    sha256,
  }));
  checkFiles(items);
  if (!work.page && items.some((item: SourceFile) => item.url))
    throw Error("远程来源需要作品页");
  layout(work, items);
  return { work, items };
}
export function layout(work: SourceWork, items: Pick<SourceFile, "path">[]) {
  const type = work.mediaType;
  const ext = extname(items[0].path).toLowerCase();
  const single =
    items.length === 1 && (media[type] as readonly string[]).includes(ext);
  if (!single && !isAudioMedia(type) && type !== "manga")
    throw Error("此类型要求单份受支持的原档");
  if (
    !single &&
    type === "manga" &&
    !items.some((x) => /\.(jpg|jpeg|png|webp|gif|avif)$/i.test(x.path))
  )
    throw Error("漫画文件列表缺少图片");
  if (
    !single &&
    isAudioMedia(type) &&
    !items.some((x) => /\.(wav|mp3|flac|ogg|opus|aac|webm|m4a)$/i.test(x.path))
  )
    throw Error("音频文件列表缺少音轨");
  return {
    single,
    type,
    artifact: "original" + (single ? ext : ".zip"),
    fileName: single ? basename(items[0].path) : work.id + ".zip",
  };
}
export async function localFile(root: string, name: string) {
  safePath(name);
  const base = await realpath(root);
  const file = resolve(base, name);
  const actual = await realpath(file);
  if (
    relative(file, actual) !== "" ||
    isAbsolute(relative(base, actual)) ||
    relative(base, actual).startsWith("..") ||
    !(await lstat(file)).isFile()
  )
    throw Error("不允许使用外部路径或符号链接");
  return file;
}
