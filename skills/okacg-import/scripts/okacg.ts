import { createHash } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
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
const { api, login, logout, status, site } = client();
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
async function target(
  source: SourceWork,
  type: Media,
  workId: string,
  releaseId: string,
) {
  const user = await api("me");
  if (!user.canUpload) throw Error("站点未开放此账号投稿");
  if (type !== "audio" && !user.scope.split(" ").includes("upload.media"))
    throw Error("请申请多媒体投稿权限");
  const { work, releases } = await bindings(workId);
  const release = releases.find((r: { id: string }) => r.id === releaseId);
  if (work.id !== workId || !release)
    throw Error("请确认合并后的作品及其发行版");
  const catalog = String(release.catalogNumber || "").trim();
  const provided = source.catalogNumber;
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
// The local agent supplies grants, destination IDs and publication intent separately.
function options(start: number) {
  const { values } = parseArgs({
    args: args.slice(start),
    options: {
      origin: { type: "string", multiple: true },
      "local-root": { type: "string" },
      output: { type: "string" },
      prepared: { type: "boolean" },
      submit: { type: "boolean" },
    },
  });
  if (cmd !== "run" && (values.submit || values.prepared))
    throw Error("仅 run 支持投稿");
  if (
    values.prepared &&
    (values.origin || values["local-root"] || values.output)
  )
    throw Error("已整理的原档无需指定来源");
  return {
    publish: values.submit === true,
    prepared: values.prepared,
    root: values.output,
    policy: { origins: values.origin, localRoot: values["local-root"] },
  };
}
async function run() {
  const workId = id(1),
    releaseId = id(2);
  const { root, policy, publish, prepared } = options(3);
  if (prepared) return submit(arg(0), workId, releaseId, publish);
  const { work, items } = await inspect(arg(0));
  const pre = await target(work, work.mediaType, workId, releaseId);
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
  const result = await submit(local.dir, workId, releaseId, publish);
  return { ...result, dir: local.dir };
}
async function submit(
  dir: string,
  workId: string,
  releaseId: string,
  publish: boolean,
) {
  const meta = JSON.parse(await readFile(join(dir, "original.json"), "utf8"));
  assertWork(meta.work);
  if (!Array.isArray(meta.files) || !meta.files.length)
    throw Error("清单缺少原档");
  for (const item of meta.files) safePath(item.path);
  const { type, artifact, fileName } = layout(meta.work, meta.files);
  const file = join(dir, artifact);
  const st = await lstat(file);
  if (
    !st.isFile() ||
    meta.artifact.name !== artifact ||
    st.size !== meta.artifact.size ||
    (await digest(file)) !== meta.artifact.sha256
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
    sourcePage: meta.work.page,
    sourceCatalog: provided,
    source: meta.work.id,
    title: meta.work.title,
    work: work.title,
    workId,
    release: release.title,
    releaseId,
    catalog,
    date: release.date,
    files: meta.files.length,
    size: st.size,
    sha256: meta.artifact.sha256,
    isR18: meta.work.nsfw !== false,
    existing,
  };
  if (existing.length) return { ...plan, skipped: true, reason: "existing" };
  if (!publish) return plan;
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
    if (
      (await input.stat()).size !== st.size ||
      sent.digest("hex") !== plan.sha256
    )
      throw Error("上传期间原档发生变化");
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
    case "prepare": {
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
      const { root, policy } = options(1);
      return download(work, items, root, policy);
    }
    case "auth": {
      const { values: v } = parseArgs({
        args,
        options: { media: { type: "boolean" }, connect: { type: "boolean" } },
      });
      let state = await status(v.media);
      if (v.connect && state.next.includes("connect")) {
        await login(v.media);
        state = await status(v.media);
      }
      if (!state.ready) process.exitCode = 3;
      return state;
    }
    case "logout":
      await logout();
      return { revoked: true };
    case "bindings":
      return bindings(id(0));
    case "run":
      return run();
    case "help":
      return "inspect INPUT | prepare INPUT [--output DIR] [--origin HTTPS]... [--local-root DIR] | auth [--connect] [--media] | logout | bindings WORK_ID | run INPUT WORK_ID RELEASE_ID [--prepared] [--output DIR] [--origin HTTPS]... [--local-root DIR] [--submit]";
    default:
      throw Error("未知命令。编目请使用 metafusion-curator，投稿命令见 help。");
  }
}
main()
  .then((v) => console.log(JSON.stringify(v, null, 2)))
  .catch((e) => {
    console.error(e.message, e.cause?.code || "");
    process.exitCode = 1;
  });
