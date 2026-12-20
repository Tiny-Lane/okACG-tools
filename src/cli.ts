import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { client } from "./client.ts";
import { inspect, download, digest } from "./source.ts";

import {
  assertWork,
  layout,
  safePath,
  web,
  type SourceWork,
  type Media,
} from "./manifest.ts";
const { api, login, logout, doctor, site } = client();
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
// Keep catalog matching separate from publication. A title match never chooses a release.
function catalogKey(value: string) {
  return value
    .normalize("NFKC")
    .trim()
    .toUpperCase()
    .replace(/^([A-Z]+)0+(?=\d+$)/, "$1");
}
async function candidates(input: string) {
  const { work } = await inspect(input);
  const queries = [
    ...new Set([work.catalogNumber, work.title].filter(Boolean)),
  ];
  const hits = new Map<string, any>();
  for (const q of queries) {
    const res = await api(
      "meta/works?limit=20&q=" + encodeURIComponent(String(q)),
    );
    for (const hit of res.items) hits.set(hit.id, hit);
  }
  return { source: work, candidates: [...hits.values()], next: "bindings" };
}
async function target(
  source: SourceWork,
  type: Media,
  workId: string,
  releaseId: string,
) {
  const user = await api("me");
  if (!user.canUpload) throw Error("站点未开放此账号投稿");
  if (type !== "audio" && !user.scope.split(" ").includes("upload.media"))
    throw Error("请执行 login --media 或 setup");
  const { work, releases } = await bindings(workId);
  const release = releases.find((r: { id: string }) => r.id === releaseId);
  if (work.id !== workId || !release)
    throw Error("请确认合并后的作品及其发行版");
  const catalog = String(release.catalogNumber || "").trim();
  const provided =
    source.catalogNumber ?? (source.source ? undefined : source.source_id);
  if (catalog && provided && catalogKey(catalog) !== catalogKey(provided))
    throw Error("发行品番与原档不一致");
  const { items } = await api("uploads?workId=" + workId);
  const existing = items.filter(
    (i: { releaseId: string; status: string; mediaType: string }) =>
      i.releaseId === releaseId &&
      i.mediaType === type &&
      !["failed", "rejected"].includes(i.status),
  );

  return { user, work, release, catalog, provided, existing };
}
function downloadOptions(options: string[]) {
  const root =
    options[0] && !options[0].startsWith("--") ? options.shift() : undefined;
  const policy: { origins: string[]; localRoot?: string } = { origins: [] };
  while (options.length) {
    const k = options.shift(),
      v = options.shift();
    if (!v) throw Error("缺少下载选项");
    if (k === "--origin") policy.origins.push(v);
    else if (k === "--local-root") policy.localRoot = v;
    else throw Error("未知下载选项");
  }

  return { root, policy };
}
// The trusted invocation supplies destination IDs and consent, never the source document.
async function run() {
  const workId = id(1),
    releaseId = id(2);
  const publish = args.at(-1) === "--submit";
  if (args.slice(3, -1).includes("--submit"))
    throw Error("--submit 必须放在命令末尾");
  const { root, policy } = downloadOptions(
    args.slice(3, publish ? -1 : undefined),
  );
  const auth = await doctor();
  if (!auth.ready) {
    process.exitCode = 3;
    return auth;
  }
  const { work, items } = await inspect(arg(0));
  const pre = await target(work, work.mediaType ?? "audio", workId, releaseId);
  if (pre.existing.length)
    return {
      skipped: true,
      reason: "existing",
      existing: pre.existing,
      site,
      workId,
      releaseId,
    };
  const local = await download(work, items, root, policy);
  console.error("原档已保存", local.dir);
  const result = await submit(
    local.dir,
    workId,
    releaseId,
    publish ? local.sha256 : undefined,
  );
  return { ...result, dir: local.dir };
}
async function submit(
  dir: string,
  workId: string,
  releaseId: string,
  confirmed?: string,
) {
  const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assertWork(meta.work);
  if (!Array.isArray(meta.files) || !meta.files.length)
    throw Error("清单缺少原档");
  for (const item of meta.files) safePath(item.path);
  const { type, artifact, fileName } = layout(meta.work, meta.files);
  const file = join(dir, artifact);
  const st = await lstat(file);
  if (
    !st.isFile() ||
    st.size !== meta.size ||
    (await digest(file)) !== meta.sha256
  )
    throw Error("原档或清单校验失败");
  const { user, work, release, catalog, provided, existing } = await target(
    meta.work,
    type,
    workId,
    releaseId,
  );
  const plan = {
    site,
    user,
    mediaType: type,
    fileName,
    sourcePage: meta.work.source,
    sourceCatalog: provided,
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
  if (confirmed === undefined) return plan;
  if (existing.length || confirmed !== plan.sha256)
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
      mediaType: type,
      mode: "file",
      fileName,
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
    const tracks = (asset.files || []).filter(
      (f: { role: string }) => f.role === "audio",
    );
    if (
      asset.id !== assetId ||
      asset.releaseId !== releaseId ||
      asset.workId !== workId ||
      asset.mediaType !== type ||
      (type === "audio" && !tracks.length)
    )
      throw Error("请人工复核上传结果");
    return {
      assetId,
      status: asset.status,
      mediaType: type,
      tracks: type === "audio" ? tracks.length : undefined,
      url: site + "/item/" + assetId,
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
          files: items.map(({ path, size, duration, url, local }) => ({
            path,
            origin: url ? web(url).origin : undefined,
            local: !!local,
            size,
            duration,
          })),
        };
      const { root, policy } = downloadOptions(args.slice(1));
      return download(work, items, root, policy);
    }
    case "login":
      return login(args.includes("--edit"), args.includes("--media"));
    case "setup":
    case "doctor": {
      let state = await doctor();
      if (cmd === "setup" && state.next.includes("setup")) {
        await login(true, true);
        state = await doctor();
      }
      if (!state.ready) process.exitCode = 3;
      return state;
    }
    case "candidates":
      return candidates(arg(0));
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
      const state = await doctor();
      if (state.metaEdit !== "ready")
        throw Error("MetaFusion 未就绪，请执行 doctor 核对授权");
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
    case "run":
      return run();
    case "plan":
      return submit(arg(0), id(1), id(2));
    case "upload":
      if (arg(3) !== "--confirm") throw Error("缺少 --confirm");
      return submit(arg(0), id(1), id(2), arg(4));
    default:
      return "inspect INPUT | download INPUT [root] [--origin HTTPS]... [--local-root DIR] | candidates INPUT | run INPUT workId releaseId [root] [--origin HTTPS]... [--local-root DIR] [--submit] | setup | doctor | login [--edit] [--media] | logout | whoami | search query | bindings workId | tracks mediumId | edit kind data.json --confirm [workId] | plan dir workId releaseId | upload dir workId releaseId --confirm sha256";
  }
}
main()
  .then((v) => console.log(JSON.stringify(v, null, 2)))
  .catch((e) => {
    console.error(e.message, e.cause?.code || "");
    process.exitCode = 1;
  });
