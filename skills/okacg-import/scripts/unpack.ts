import { createWriteStream } from "node:fs";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { crc32 } from "node:zlib";
import { openPromise } from "yauzl";
import {
  isAudioMedia,
  media,
  safePath,
  type SourceFile,
  type SourceWork,
} from "./manifest.ts";

// Both the purchased library and public post adapters validate archives before reuse.
export const audio = /\.(mp3|flac|wav|ogg|opus|aac|m4a|webm)$/i;
export async function unpack(path: string, scratch: string, work: SourceWork) {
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
