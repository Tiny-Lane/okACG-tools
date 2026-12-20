import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rmdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";

export function workNumber(input: string) {
  const match =
    /^(?:https:\/\/(?:www\.)?asmr\.one\/work\/)?(?:RJ)?0*(\d{1,10})(?:\/?(?:[?#].*)?)$/i.exec(
      input,
    );
  if (!match || !Number(match[1]))
    throw Error("需要 ASMR.ONE 作品链接、RJ 号或数字编号");
  return Number(match[1]);
}
type Entry = {
  type: string;
  title: string;
  size: number;
  duration?: number;
  mediaDownloadUrl?: string;
  children?: Entry[];
};
export type Item = {
  path: string;
  size: number;
  duration?: number;
  url: string;
};
export type Work = {
  id: number;
  source_id: string;
  title: string;
  nsfw?: boolean;
  release?: string;
  circle?: unknown;
  vas?: unknown;
  tags?: unknown;
};
export function flatten(
  tree: Entry[],
  prefix = "",
  seen = new Set<string>(),
): Item[] {
  return tree.flatMap((entry): Item[] => {
    const name = entry.title;
    if (
      typeof name !== "string" ||
      !name ||
      name === "." ||
      name === ".." ||
      /[/\\\x00-\x1f]|^[a-z]:/i.test(name)
    )
      throw Error("无法原样保存的路径");
    const path = prefix + name;
    if (seen.has(path) || Buffer.byteLength(path) > 2048)
      throw Error("重复或过长的路径 " + path);
    seen.add(path);
    if (entry.type === "folder" && entry.children?.length)
      return flatten(entry.children, path + "/", seen);
    if (
      !entry.mediaDownloadUrl ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0
    )
      throw Error("缺少原档下载信息 " + path);
    return [
      {
        path,
        size: entry.size,
        duration: entry.duration,
        url: entry.mediaDownloadUrl,
      },
    ];
  });
}
export async function inspect(input: string) {
  const id = workNumber(input);
  async function get(kind: string) {
    const res = await fetch("https://api.asmr.one/api/" + kind + "/" + id, {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    if (!res.ok) throw Error("ASMR.ONE " + kind + " HTTP " + res.status);
    return res.json();
  }
  const [raw, tree] = await Promise.all([get("work"), get("tracks")]);
  const { source_id, title, nsfw, release, circle, vas, tags } = raw as Work;
  if (raw.id !== id || workNumber(source_id) !== id || !tree.length)
    throw Error("来源编号不一致或目录为空");
  const work = { id, source_id, title, nsfw, release, circle, vas, tags };
  return { work, items: flatten(tree) };
}
export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest("hex");
}
// Never use the streaming/transcoded URL. Keep source names inside ZIP only,
// so filesystem normalization cannot collapse two distinct original paths.
export async function download(work: Work, items: Item[], root = "downloads") {
  await mkdir(root, { recursive: true });
  const dir = join(root, String(work.id));
  await mkdir(dir);
  const archive = join(dir, "original.zip");
  const zip = new yazl.ZipFile();
  const output = createWriteStream(archive + ".part", { flags: "wx" });
  zip.on("error", (err) => output.destroy(err));
  const done = pipeline(zip.outputStream, output);
  done.catch(() => {});
  const abort = new AbortController();
  output.on("error", () => abort.abort());
  try {
    for (const item of items) {
      const url = new URL(item.url);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !/(^|\.)(asmr\.one|kiko-play-niptan\.one)$/i.test(url.hostname)
      )
        throw Error("未知的原档服务 " + url.hostname);
      zip.addReadStreamLazy(
        item.path,
        { compress: false, size: item.size },
        (cb) => {
          // Open one file at a time. Refuse redirects and short/error responses.
          import("node:stream")
            .then(async ({ Readable }) => {
              const res = await fetch(url, {
                redirect: "error",
                signal: AbortSignal.any([
                  abort.signal,
                  AbortSignal.timeout(3600000),
                ]),
              });
              if (
                res.status !== 200 ||
                !res.body ||
                /text\/html/i.test(res.headers.get("content-type") || "")
              )
                throw Error(item.path + " HTTP " + res.status);
              const stream = Readable.fromWeb(
                res.body as import("node:stream/web").ReadableStream<Uint8Array>,
              );
              stream.on("error", (err) => output.destroy(err));
              cb(null, stream);
            })
            .catch((err) => output.destroy(err));
        },
      );
    }
    zip.end();
    await done;
    const meta = {
      work,
      files: items.map(({ path, size, duration }) => ({
        path,
        size,
        duration,
      })),
      size: (await stat(archive + ".part")).size,
      sha256: await digest(archive + ".part"),
    };
    await rename(archive + ".part", archive);
    await writeFile(join(dir, "manifest.json"), JSON.stringify(meta, null, 2), {
      flag: "wx",
    });
    return { dir, size: meta.size, sha256: meta.sha256 };
  } catch (err) {
    abort.abort();
    output.destroy();
    await done.catch(() => {});
    await rm(archive + ".part", { force: true });
    await rmdir(dir).catch(() => {}); // Only remove an empty failed attempt.
    throw err;
  }
}
