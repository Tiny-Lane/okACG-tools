import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { client } from "./client.ts";
import { inspect, download, digest, workNumber } from "./source.ts";

const { api, login, logout } = client();
const [cmd, ...args] = process.argv.slice(2);
function arg(n: number) {
  if (!args[n]) throw Error("参数不足，请查看 help");
  return args[n];
}
function id(n: number) {
  const value = arg(n);
  if (!/^[a-f0-9-]{8,64}$/i.test(value)) throw Error("无效的 MF ID");
  return value;
}
const bindings = (work: string) => api("meta/works/" + work + "/bindings");
async function submit() {
  const dir = arg(0),
    workId = id(1),
    releaseId = id(2);
  const file = join(dir, "original.zip");
  const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  const st = await lstat(file);
  if (
    !st.isFile() ||
    st.size !== meta.size ||
    (await digest(file)) !== meta.sha256 ||
    workNumber(meta.work.source_id) !== meta.work.id
  )
    throw Error("原档或清单校验失败");
  const user = await api("me");
  const { work, releases } = await bindings(workId);
  const release = releases.find((r: { id: string }) => r.id === releaseId);
  if (work.id !== workId || !release)
    throw Error("请确认合并后的作品及其发行版");
  const catalog = String(release.catalogNumber || "").trim();
  if (/^RJ\d+$/i.test(catalog) && workNumber(catalog) !== meta.work.id)
    throw Error("发行品番与原档不一致");
  const { items } = await api("uploads?workId=" + workId);
  const existing = items.filter(
    (i: { releaseId: string; status: string }) =>
      i.releaseId === releaseId && !["failed", "rejected"].includes(i.status),
  );
  const plan = {
    user,
    source: meta.work.source_id,
    title: meta.work.title,
    work: work.title,
    workId,
    release: release.title,
    releaseId,
    catalog,
    date: release.date,
    files: meta.files.length,
    size: st.size,
    sha256: meta.sha256,
    isR18: meta.work.nsfw !== false,
    existing,
  };
  if (cmd === "plan") return plan;
  if (existing.length || arg(3) !== "--confirm" || arg(4) !== plan.sha256)
    throw Error("有重复投稿或缺少 plan 中的 SHA-256 确认");
  const input = await open(file, "r");
  let assetId = "";
  try {
    const init = await api("uploads/init", {
      workId,
      releaseId,
      workTitle: work.title,
      workCover: work.cover,
      workSummary: work.summary,
      creationForm: work.creationForm,
      releaseTitle: release.title,
      title: meta.work.title,
      mediaType: "audio",
      mode: "file",
      fileName: /^RJ\d+$/i.test(meta.work.source_id)
        ? meta.work.source_id + ".zip"
        : meta.work.id + ".zip",
      mime: "application/zip",
      size: st.size,
      isR18: plan.isR18,
      tags: [],
    });
    assetId = init.assetId;
    const { partSize, totalParts } = init;
    if (
      !Number.isSafeInteger(partSize) ||
      partSize < 1 ||
      partSize > 256 * 1024 * 1024 ||
      totalParts !== Math.ceil(st.size / partSize) ||
      !/^[a-f0-9-]+$/i.test(assetId)
    )
      throw Error("分片参数异常");
    // Finish in order. A failed part must never finalize an incomplete ZIP.
    const sent = createHash("sha256");
    for (let i = 1; i <= totalParts; i++) {
      const start = (i - 1) * partSize;
      const block = Buffer.alloc(Math.min(st.size - start, partSize));
      const { bytesRead } = await input.read(block, 0, block.length, start);
      if (bytesRead !== block.length) throw Error("读取不完整");
      sent.update(block);
      const result = await api(
        "uploads/" + assetId + "/part/" + i,
        block,
        "PUT",
      );
      if (result.partNumber !== i || !result.etag) throw Error("分片未确认");
      console.error(i + "/" + totalParts);
    }
    if (sent.digest("hex") !== plan.sha256) throw Error("上传期间原档发生变化");
    const { asset } = await api("uploads/" + assetId + "/complete", {});
    const tracks = asset.files.filter(
      (f: { role: string }) => f.role === "audio",
    );
    if (
      asset.id !== assetId ||
      asset.releaseId !== releaseId ||
      asset.workId !== workId ||
      !tracks.length
    )
      throw Error("请人工复核上传结果");
    return {
      assetId,
      status: asset.status,
      tracks: tracks.length,
      workId,
      releaseId,
    };
  } catch (e) {
    if (assetId) console.error("请在我的上传中检查", assetId);
    throw e;
  } finally {
    await input.close();
  }
}
async function main() {
  switch (cmd) {
    case "inspect":
    case "download": {
      const { work, items } = await inspect(arg(0));
      if (cmd === "inspect")
        return {
          work,
          files: items.map(({ path, size, duration }) => ({
            path,
            size,
            duration,
          })),
        };
      return download(work, items, args[1]);
    }
    case "login":
      return login(args[0] === "--edit");
    case "logout":
      await logout();
      return { revoked: true };
    case "whoami":
      return api("me");
    case "search":
      return api("meta/works?limit=20&q=" + encodeURIComponent(arg(0)));
    case "bindings":
      return bindings(id(0));
    case "tracks":
      return api("meta/mediums/" + id(0) + "/tracks");
    case "edit": {
      const kind = arg(0);
      if (
        !["work", "release", "medium", "track", "patch"].includes(kind) ||
        arg(2) !== "--confirm"
      )
        throw Error("请核准编辑内容");
      const patch = kind === "patch";
      const result = await api(
        "meta/edit/" + (patch ? "work/" + id(3) : kind),
        JSON.parse(await readFile(arg(1), "utf8")),
        patch ? "PATCH" : "POST",
      );
      if (result.applied !== true) {
        console.error("等待审核，停止后续操作");
        process.exitCode = 2;
      }
      return result;
    }
    case "plan":
    case "upload":
      return submit();
    default:
      return "inspect RJ | download RJ [root] | login [--edit] | logout | whoami | search query | bindings workId | tracks mediumId | edit kind data.json --confirm [workId] | plan dir workId releaseId | upload dir workId releaseId --confirm sha256";
  }
}
main()
  .then((v) => console.log(JSON.stringify(v, null, 2)))
  .catch((e) => {
    console.error(e.message, e.cause?.code || "");
    process.exitCode = 1;
  });
