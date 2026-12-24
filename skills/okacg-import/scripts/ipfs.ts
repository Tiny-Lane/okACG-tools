import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { exporter } from "ipfs-unixfs-exporter";
import { CID } from "multiformats/cid";

export function bookCid(value: string) {
  try {
    const cid = CID.parse(value);
    if (
      [0x55, 0x70].includes(cid.code) &&
      cid.multihash.code === 0x12 &&
      cid.multihash.size === 32
    )
      return cid;
  } catch {
    /* Report invalid input without echoing a URL or token. */
  }
  throw Error("需要有效的 IPFS 文件 CID（UnixFS 或 raw，SHA-256）");
}

// Only the operator selects a gateway. A link embedded in a book page supplies
// the CID, never a host, path, credentials, local RPC endpoint or redirect.
export function gatewayOrigin(
  value = process.env.OKACG_IPFS_GATEWAY ?? "https://ipfs.io",
) {
  const u = new URL(value);
  const local = ["127.0.0.1", "[::1]", "localhost"].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    u.pathname !== "/" ||
    u.search ||
    u.hash ||
    !(u.protocol === "https:" || (local && u.protocol === "http:"))
  )
    throw Error("请指定 HTTPS 网关根地址，本机可使用 http://127.0.0.1:8080");
  return u.origin;
}

export async function boundedBody(res: Response, limit: number) {
  if (!res.body) throw Error("响应缺少正文");
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of res.body) {
    length += chunk.length;
    if (length > limit) throw Error("响应超出大小限制");
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts, length);
}

// A UnixFS root CID hashes the root block, not the reassembled file. Authenticate
// every block before the exporter uses its links, then check the total length.
export async function fetchBook(
  cidText: string,
  path: string,
  gateway?: string,
) {
  const root = bookCid(cidText);
  const base = gatewayOrigin(gateway);
  const controller = new AbortController();
  const budget = 2 * 1024 ** 3;
  let blocks = 0,
    bytes = 0;
  try {
    const entry = await exporter(root, {
      async *get(cid) {
        bookCid(cid.toString());
        if (++blocks > 32768) throw Error("IPFS 文件分块过多");
        const res = await fetch(base + "/ipfs/" + cid + "?format=raw", {
          headers: { Accept: "application/vnd.ipld.raw" },
          credentials: "omit",
          redirect: "manual",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(60000),
          ]),
        }).catch(() => {
          throw Error(
            "IPFS 网关连接失败，请检查网关或用 --ipfs-gateway 指定其他网关",
          );
        });
        if (
          res.status !== 200 ||
          /text\/html/i.test(res.headers.get("content-type") ?? "")
        ) {
          await res.body?.cancel();
          throw Error(
            "IPFS 网关 HTTP " +
              res.status +
              "，请检查可用性及 raw 分块支持，或用 --ipfs-gateway 指定其他网关",
          );
        }
        const block = await boundedBody(res, 4 * 1024 ** 2);
        bytes += block.length;
        if (bytes > budget + 16 * 1024 ** 2) throw Error("IPFS 数据量超出限制");
        if (
          !createHash("sha256")
            .update(block)
            .digest()
            .equals(cid.multihash.digest)
        )
          throw Error("IPFS 分块与 CID 不符，请更换网关");
        yield block;
      },
    });
    if (
      entry.type !== "raw" &&
      (entry.type !== "file" || !["raw", "file"].includes(entry.unixfs.type))
    )
      throw Error("需要单本书的文件 CID，不支持目录或链接");
    if (entry.size < 1n || entry.size > BigInt(budget))
      throw Error("IPFS 文件为空或超过 2 GiB");
    const size = Number(entry.size);
    let written = 0;
    await pipeline(
      entry.content({ blockReadConcurrency: 4, signal: controller.signal }),
      async function* (chunks) {
        for await (const chunk of chunks) {
          written += chunk.length;
          if (written > size) throw Error("IPFS 文件超出预期长度");
          yield chunk;
        }
      },
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
    );
    if (written !== size) throw Error("IPFS 文件不完整");
  } finally {
    controller.abort();
  }
}
