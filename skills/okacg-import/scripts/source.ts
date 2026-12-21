import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rmdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { markTemporary, temporaryRoot } from "./temporary.ts";
import {
  assertWork,
  checkFiles,
  layout,
  localFile,
  web,
  type SourceWork,
  type SourceFile,
} from "./manifest.ts";

export { inspect } from "./manifest.ts";
export { flatten, workNumber } from "./asmr.ts";

export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file)) hash.update(block);
  return hash.digest("hex");
}
export type InputPolicy = { origins?: string[]; localRoot?: string };

// Stream source bytes without passing site credentials or following redirects.
// Persist actual lengths and hashes, never paths into the host or temporary URLs.
export async function* original(
  item: SourceFile,
  signal: AbortSignal,
  maxBytes = Infinity,
) {
  let stream;
  if (item.url) {
    const res = await fetch(web(item.url), {
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(3600000)]),
    });
    if (
      res.status !== 200 ||
      !res.body ||
      /text\/html/i.test(res.headers.get("content-type") || "")
    ) {
      await res.body?.cancel();
      throw Error(item.path + " HTTP " + res.status);
    }
    if (
      item.size === undefined &&
      !res.headers.has("content-encoding") &&
      res.headers.has("content-length")
    )
      item.size = Number(res.headers.get("content-length"));
    stream = Readable.fromWeb(
      res.body as import("node:stream/web").ReadableStream<Uint8Array>,
    );
  } else stream = createReadStream(item.local!, { signal });
  let count = 0;
  const hash = createHash("sha256");
  for await (const data of stream) {
    count += data.length;
    if (count > maxBytes) throw Error("原档超出允许的大小");
    if (item.size !== undefined && count > item.size)
      throw Error("文件超出预期大小 " + item.path);
    hash.update(data);
    yield data;
  }
  const actual = hash.digest("hex");
  if (
    (item.size !== undefined && item.size !== count) ||
    (item.sha256 && item.sha256.toLowerCase() !== actual)
  )
    throw Error("文件校验失败 " + item.path);
  item.size = count;
  item.sha256 = actual;
}

// The stable output path allows an interrupted upload to find its own verified copy.
export function preparedPath(work: SourceWork, root = temporaryRoot()) {
  const folder =
    createHash("sha256")
      .update(work.page ?? "local")
      .digest("hex")
      .slice(0, 12) +
    "-" +
    work.id;
  return join(root, folder);
}

export async function download(
  work: SourceWork,
  files: SourceFile[],
  root?: string,
  policy: InputPolicy = {},
) {
  assertWork(work);
  checkFiles(files);
  const items = files.map((x) => ({ ...x }));
  const { single, artifact, fileName, type } = layout(work, items);
  const allowed = new Set((policy.origins ?? []).map((x) => web(x).origin));
  for (const item of items) {
    if (item.local !== undefined) {
      if (!policy.localRoot) throw Error("请显式选择 --local-root");
      item.local = await localFile(policy.localRoot, item.local);
    } else if (!allowed.has(web(item.url!).origin))
      throw Error("请核对来源并传入 --origin " + web(item.url!).origin);
  }
  if (root !== undefined) await mkdir(root, { recursive: true });
  const dir = preparedPath(work, root);
  await mkdir(dir, { mode: 0o700 });
  const target = join(dir, artifact);
  let renamed = false;
  let wroteMeta = false;
  const temp = target + ".part";
  const abort = new AbortController();
  const output = createWriteStream(temp, { flags: "wx", mode: 0o600 });
  try {
    if (single) {
      await pipeline(original(items[0], abort.signal), output);
    } else {
      const zip = new yazl.ZipFile();
      zip.on("error", (err) => output.destroy(err));
      const done = pipeline(zip.outputStream, output);
      try {
        for (const item of items) {
          zip.addReadStreamLazy(
            item.path,
            {
              compress: false,
              size: item.size,
              // A ZIP rebuilt from identical files must keep the same digest.
              mtime: new Date(2000, 0, 1, 0, 0, 0),
              forceDosTimestamp: true,
            },
            (cb) => {
              const stream = Readable.from(original(item, abort.signal), {
                objectMode: false,
              });
              stream.on("error", (err) => output.destroy(err));
              cb(null, stream);
            },
          );
        }
        zip.end();
        await done;
      } catch (e) {
        output.destroy();
        await done.catch(() => {});
        throw e;
      }
    }
    const meta = {
      work,
      files: items.map(({ path, size, duration, sha256 }) => ({
        path,
        size,
        duration,
        sha256,
      })),
      artifact: {
        name: artifact,
        size: (await stat(temp)).size,
        sha256: await digest(temp),
      },
    };
    if (!meta.artifact.size) throw Error("空文件");
    await rename(temp, target);
    renamed = true;
    await writeFile(join(dir, "original.json"), JSON.stringify(meta, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
    wroteMeta = true;
    if (root === undefined) await markTemporary(dir, artifact);
    return {
      dir,
      temporary: root === undefined,
      mediaType: type,
      artifact,
      fileName,
      size: meta.artifact.size,
      sha256: meta.artifact.sha256,
    };
  } catch (err) {
    abort.abort();
    output.destroy();
    await rm(temp, { force: true });
    if (renamed) {
      await rm(target, { force: true });
      if (wroteMeta) await rm(join(dir, "original.json"), { force: true });
    }
    await rmdir(dir).catch(() => {});
    throw err;
  }
}
