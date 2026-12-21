import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, rename } from "node:fs/promises";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  assertWork,
  checkFiles,
  isAudioMedia,
  layout,
  media,
  safePath,
  type Media,
  type SourceFile,
} from "./manifest.ts";
import { download, original, preparedPath } from "./source.ts";
import { temporaryRoot } from "./temporary.ts";
import { audio, unpack } from "./unpack.ts";

export type Post = {
  service: string;
  creator: string;
  number: string;
  page: string;
};
type Attachment = { name?: string; server?: string; path?: string };
type Entry = {
  id: string;
  service: string;
  user: string;
  title: string;
  published?: string;
  has_full?: boolean;
  file?: Attachment;
  attachments?: Attachment[];
};
const host = "https://pawchive.pw";
const image = /\.(jpe?g|png|webp|gif|avif)$/i;
export function pawLink(input: string): Post | undefined {
  if (!/^https?:/i.test(input)) return;
  const u = new URL(input);
  if (u.hostname !== "pawchive.pw") return;
  const m =
    /^\/([a-z][a-z0-9_-]{0,31})\/user\/([a-zA-Z0-9_-]{1,100})\/post\/([a-zA-Z0-9_-]{1,100})\/?$/.exec(
      u.pathname,
    );
  if (
    !m ||
    u.origin !== host ||
    u.username ||
    u.password ||
    /[\\\x00-\x1f]/.test(input)
  )
    throw Error("请提供 Pawchive 单篇帖子链接 /服务/user/作者/post/帖子");
  return {
    service: m[1],
    creator: m[2],
    number: m[3],
    page: host + u.pathname.replace(/\/$/, ""),
  };
}

// The public API lists content-addressed originals. Never follow links embedded in a post.
export async function inspectPaw(ref: Post, rating?: string) {
  if (rating !== undefined && !["all-ages", "r18"].includes(rating))
    throw Error("--rating 需要 all-ages 或 r18");
  const res = await fetch(host + "/api/v1" + new URL(ref.page).pathname, {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error("Pawchive 帖子 HTTP " + res.status);
  const row = (await res.json()) as Entry;
  if (
    row.service !== ref.service ||
    String(row.user) !== ref.creator ||
    String(row.id) !== ref.number ||
    !Array.isArray(row.attachments ?? [])
  )
    throw Error("帖子编号、服务或作者与链接不符");
  const seen = new Set<string>();
  const files = [];
  for (const f of [
    ...(row.file?.path ? [row.file] : []),
    ...(row.attachments ?? []),
  ]) {
    const m =
      /^\/[0-9a-f]{2,4}\/[0-9a-f]{2}\/([0-9a-f]{64})(\.[a-z0-9]{1,12})?$/i.exec(
        f?.path ?? "",
      );
    if (!m || !f.server || !/^https:\/\/n\d+\.pawchive\.pw\/?$/.test(f.server))
      throw Error("Pawchive 文件路径或原档域名异常");
    const sha256 = m[1].toLowerCase();
    if (seen.has(sha256)) continue;
    seen.add(sha256);
    const name = safePath(f.name?.trim() || sha256 + (m[2] ?? ""));
    if (name.includes("/") || /[. ]$/.test(name)) throw Error("无效的附件名称");
    const url = f.server.replace(/\/$/, "") + "/data" + f.path;
    files.push({ index: files.length + 1, name, sha256, url });
  }
  return {
    work: {
      id:
        "pawchive-" +
        createHash("sha256").update(ref.page).digest("hex").slice(0, 24),
      page: ref.page,
      title: row.title?.replace(/\s+/g, " ").trim() || "",
      service: ref.service,
      creatorId: ref.creator,
      postId: ref.number,
      published: row.published,
      previewOnly: row.has_full === false,
      nsfw: rating !== "all-ages",
      ratingSource: rating ? "explicit" : "unknown-restricted",
    },
    files,
  };
}
export function selectPaw(
  post: Awaited<ReturnType<typeof inspectPaw>>,
  type?: string,
  ids?: string[],
) {
  if (post.work.previewOnly) throw Error("帖子仅有预览，未提供完整原档");
  const selected = ids
    ? ids.map((v) => {
        if (!/^[1-9]\d*$/.test(v) || !post.files[Number(v) - 1])
          throw Error("无效的 --file 编号，请重新 inspect");
        return post.files[Number(v) - 1];
      })
    : post.files;
  if (!selected.length || new Set(selected).size !== selected.length)
    throw Error("没有可下载的附件，或选择了重复的文件");
  const names = selected.map((f) => f.name);
  const allImages = names.every((n) => image.test(n));
  const inferred = allImages
    ? "manga"
    : names.length === 1
      ? /\.(mp4|m4v)$/i.test(names[0])
        ? "video"
        : /\.(txt|md|markdown)$/i.test(names[0])
          ? "novel"
          : /\.cbz$/i.test(names[0])
            ? "manga"
            : undefined
      : undefined;
  const kind = type ?? inferred;
  if (!kind || !Object.hasOwn(media, kind))
    throw Error(
      "请用 --file 选择文件并指定 --media-type voice|audio|manga|novel|video",
    );
  const mediaType = kind as Media;
  const archive = names.length === 1 && /\.(zip|cbz)$/i.test(names[0]);
  if (
    !archive &&
    !(mediaType === "manga" && allImages) &&
    !(
      isAudioMedia(mediaType) &&
      names.every(
        (n) =>
          audio.test(n) || image.test(n) || /\.(txt|vtt|srt|lrc|pdf)$/i.test(n),
      )
    ) &&
    !(
      names.length === 1 &&
      (media[mediaType] as readonly string[]).includes(
        extname(names[0]).toLowerCase(),
      )
    )
  )
    throw Error("附件混有不支持的文件，请按 inspect 编号使用 --file 单独选择");
  const work = {
    ...post.work,
    mediaType,
    id:
      post.work.id +
      "-" +
      createHash("sha256")
        .update(JSON.stringify([mediaType, ...selected.map((f) => f.sha256)]))
        .digest("hex")
        .slice(0, 16),
    attachments: selected.map(({ index, name, sha256 }) => ({
      index,
      name,
      sha256,
    })),
  };
  const items: SourceFile[] = selected.map(({ name, url, sha256 }, i) => ({
    path:
      selected.length === 1
        ? name
        : String(i + 1).padStart(4, "0") + "-" + name,
    url,
    sha256,
  }));
  assertWork(work);
  checkFiles(items);
  if (!archive) layout(work, items);
  return { work, items, archive };
}

export async function preparePaw(
  input: ReturnType<typeof selectPaw>,
  root?: string,
) {
  const { work, items, archive } = input;
  if (!archive)
    return download(work, items, root, {
      origins: items.map((f) => new URL(f.url!).origin),
    });
  if (
    await lstat(preparedPath(work, root)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    })
  )
    throw Error("原档目录已存在，请核对后使用 --prepared 或更换输出目录");
  const base = root ?? temporaryRoot();
  await mkdir(base, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(base, ".pawchive-"));
  try {
    const item = items[0],
      file = join(scratch, "source" + extname(item.path));
    const control = new AbortController();
    await pipeline(
      original(item, control.signal, 16 * 1024 ** 3),
      createWriteStream(file, { flags: "wx", mode: 0o600 }),
    );
    const members = await unpack(file, scratch, work);
    const result = await download(
      work,
      members ?? [
        {
          path: item.path,
          local: "source" + extname(item.path),
          sha256: item.sha256,
        },
      ],
      root,
      { localRoot: scratch },
    );
    if (members && root !== undefined)
      await rename(file, join(result.dir, "source" + extname(item.path)));
    return result;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
