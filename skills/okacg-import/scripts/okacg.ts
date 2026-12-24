import { inspectPaw, pawLink, selectPaw, preparePaw } from "./pawchive.ts";
import { siteLink, sourceIdentity, inspectSite, prepareSite } from "./sites.ts";
import { sendParts, parallelism, type Concurrency } from "./parts.ts";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { galleryLink, inspectGallery, prepareGallery } from "./gallery.ts";
import { bindTemporary, cleanTemporary, cleanCancelled } from "./temporary.ts";
import { outputRoot } from "./workspace.ts";
import { match } from "./catalog.ts";
import { client } from "./client.ts";
import { inspect, download, digest, preparedPath } from "./source.ts";

import {
  assertWork,
  isAudioMedia,
  media,
  layout,
  safePath,
  web,
  type SourceWork,
  type Media,
} from "./manifest.ts";
import {
  candidates,
  destination,
  entityId,
  sameSelection,
  validateSession,
  verifySelection,
  type Destination,
  type Upload,
} from "./submission.ts";
const { api, login, logout, status, site } = client();
const [cmd, ...args] = process.argv.slice(2);
function arg(n: number) {
  if (!args[n]) throw Error("参数不足，请查看 help");
  return args[n];
}
const id = (n: number) => entityId(arg(n));
const bindings = (work: string, release?: string) =>
  api(
    "meta/works/" +
      work +
      "/bindings" +
      (release ? "?releaseId=" + release : ""),
  );
const tracks = (medium: string) => api("meta/mediums/" + medium + "/tracks");
const uploads = async (work: string): Promise<Upload[]> =>
  (await api("uploads?workId=" + work)).items;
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
  selection: Destination,
  sha256?: string,
) {
  const user = await api("me");
  if (!user.canUpload) throw Error("站点未开放此账号投稿");
  if (!isAudioMedia(type) && !user.scope.split(" ").includes("upload.media"))
    throw Error(
      "请先执行 auth --media-type " + type + " --connect 申请多媒体投稿权限",
    );
  const { work, releases, units } = await bindings(workId, releaseId);
  if (source.translation && !selection.translationLanguage)
    throw Error("请指定译文语言 --translated-to");
  const release = releases.find((r: { id: string }) => r.id === releaseId);
  if (work.id !== workId || !release)
    throw Error("请确认合并后的作品及其发行版");
  const catalog = String(release.catalogNumber || "").trim();
  const provided = source.catalogNumber;
  if (catalog && provided && catalogKey(catalog) !== catalogKey(provided))
    throw Error("发行品番与原档不一致");
  const selected = await verifySelection(
    selection,
    type,
    release.mediums || [],
    units || [],
    async (medium) => (await tracks(medium)).items,
  );
  return {
    user,
    work,
    release,
    catalog,
    provided,
    ...selected,
    ...candidates(await uploads(workId), releaseId, type, selection, sha256),
  };
}
// The local agent supplies grants, destination IDs and publication intent separately.
function options(start: number) {
  const { values } = parseArgs({
    args: args.slice(start),
    options: {
      "site-download": { type: "boolean" },
      "ipfs-gateway": { type: "string" },
      origin: { type: "string", multiple: true },
      "local-root": { type: "string" },
      output: { type: "string" },
      workspace: { type: "string" },
      temporary: { type: "boolean" },
      prepared: { type: "boolean" },
      submit: { type: "boolean" },
      concurrency: { type: "string" },
      "translated-to": { type: "string" },
      "translation-label": { type: "string" },
      "copy-source": { type: "string" },
      "expect-tag": { type: "string", multiple: true },
      translation: { type: "string" },
      medium: { type: "string" },
      volume: { type: "string" },
      unit: { type: "string" },
      track: { type: "string" },
      browser: { type: "boolean" },
      "keep-login": { type: "boolean" },
      archive: { type: "string" },
      title: { type: "string" },
      "media-type": { type: "string" },
      pages: { type: "string" },
      rating: { type: "string" },
      metadata: { type: "string" },
      "save-metadata": { type: "string" },
      file: { type: "string", multiple: true },
    },
  });
  const selection = destination(values);
  if (
    cmd !== "run" &&
    (values.submit ||
      values.prepared ||
      values.concurrency !== undefined ||
      Object.keys(selection).length)
  )
    throw Error("仅 run 支持投稿和关联");
  if (
    values.prepared &&
    (values.origin ||
      values["local-root"] ||
      values.output !== undefined ||
      values.workspace !== undefined ||
      values.temporary)
  )
    throw Error("已整理的原档无需指定来源");
  const ref = values.prepared ? undefined : galleryLink(arg(0));
  const paw = values.prepared ? undefined : pawLink(arg(0));
  if (!paw && values.file) throw Error("--file 仅适用于 Pawchive 帖子");
  const external = values.prepared ? undefined : siteLink(arg(0));
  if (
    values["ipfs-gateway"] !== undefined &&
    external?.site !== "ipfs" &&
    external?.site !== "zlibrary"
  )
    throw Error("--ipfs-gateway 仅用于 Z-Library 或 IPFS");
  if (
    values["site-download"] &&
    (cmd === "inspect" || external?.site !== "zlibrary")
  )
    throw Error("--site-download 仅用于下载 Z-Library 书籍");
  if (values["save-metadata"] !== undefined && cmd !== "inspect")
    throw Error("仅 inspect 可保存画廊资料");
  if (
    !external &&
    (values["expect-tag"] !== undefined ||
      values.translation !== undefined ||
      values.metadata !== undefined ||
      values["save-metadata"] !== undefined ||
      (!paw && values.rating !== undefined))
  )
    throw Error("请使用 nhentai 画廊链接");
  const gallery = {
    browser: values.browser,
    keepLogin: values["keep-login"],
    archive: values.archive,
    title: values.title,
    pages: values.pages,
  };
  if (
    ((ref || external || paw) && (values.origin || values["local-root"])) ||
    (!external && !paw && values["media-type"] !== undefined) ||
    (!ref && !external && Object.values(gallery).some((v) => v !== undefined))
  )
    throw Error("画廊与普通清单的来源参数不能混用");
  const root =
    values.prepared || cmd === "inspect" ? undefined : outputRoot(values);
  return {
    paw,
    fileIds: values.file,
    external,
    ref,
    gallery: {
      siteDownload: values["site-download"],
      ipfsGateway: values["ipfs-gateway"],
      expectTags: values["expect-tag"],
      translation: values.translation,
      metadata: values.metadata,
      saveMetadata: values["save-metadata"],
      rating: values.rating,
      mediaType: values["media-type"],
      ...gallery,
      output: root,
    },
    selection,
    publish: values.submit === true,
    concurrency: parallelism(values.concurrency),
    prepared: values.prepared,
    root,
    policy: { origins: values.origin, localRoot: values["local-root"] },
  };
}
async function run() {
  const workId = id(1),
    releaseId = id(2);
  const {
    root,
    policy,
    publish,
    prepared,
    selection,
    paw,
    fileIds,
    external,
    ref,
    gallery,
    concurrency,
  } = options(3);

  if (prepared)
    return submit(arg(0), workId, releaseId, selection, publish, concurrency);
  // A previous upload can finish remotely just before the CLI loses its
  // connection. Only remove a copy bound to that exact completed task.
  async function skip(work: SourceWork, existing: Upload[]) {
    let cleaned = false;
    if (publish && root === undefined) {
      for (const row of existing) {
        const dir = preparedPath(work);
        if (
          await cleanTemporary(dir, site + "/" + row.id).catch((e) => {
            console.error("临时文件清理失败", dir, e.message);
            return false;
          })
        ) {
          cleaned = true;
          break;
        }
      }
    }
    return {
      skipped: true,
      reason: "existing",
      existing,
      site,
      workId,
      releaseId,
      ...selection,
      cleaned,
    };
  }
  if (external || ref || paw) {
    const post = paw
      ? selectPaw(
          await inspectPaw(paw, gallery.rating),
          gallery.mediaType,
          fileIds,
        )
      : undefined;
    // Check the account and destination before opening a potentially paid download.
    const gallerySource: SourceWork = post
      ? post.work
      : external
        ? sourceIdentity(external, gallery)
        : {
            id: "gallery-" + ref!.gid,
            title: "gallery",
            mediaType: "manga",
            page: ref!.page,
          };
    const pre = await target(
      gallerySource,
      gallerySource.mediaType,
      workId,
      releaseId,
      selection,
    );
    if (pre.existing.length) return skip(gallerySource, pre.existing);
    if (pre.unfinished.length)
      throw Error("该目标有未完成的投稿，请先核对并用 --prepared 续传");
    const preparedGallery = post
      ? await preparePaw(post, root)
      : external
        ? await prepareSite(external, gallery)
        : await prepareGallery(ref!, gallery);
    return submit(
      preparedGallery.dir,
      workId,
      releaseId,
      selection,
      publish,
      concurrency,
    );
  }
  const { work, items } = await inspect(arg(0));
  const pre = await target(work, work.mediaType, workId, releaseId, selection);
  if (pre.existing.length && !pre.unfinished.length)
    return skip(work, pre.existing);
  // Re-running the original command may reuse only a verified archive that
  // already started uploading to this exact account and destination.
  const dir = preparedPath(work, root);
  const resumeHashes = pre.unfinished
    .filter((i) => i.sha256 && i.resumable)
    .map((i) => i.sha256);
  const exists = await lstat(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return undefined;
  });
  if (exists) {
    if (!exists.isDirectory() || !resumeHashes.length)
      throw Error(
        "原档目录已存在，请核准后使用 --prepared，或更换 --output 目录：" + dir,
      );
    const cached = JSON.parse(
      await readFile(join(dir, "original.json"), "utf8"),
    );
    if (
      !resumeHashes.includes(cached.artifact?.sha256) ||
      cached.work?.id !== work.id ||
      cached.work?.page !== work.page ||
      cached.work?.mediaType !== work.mediaType ||
      cached.work?.title !== work.title ||
      cached.work?.nsfw !== work.nsfw ||
      cached.files?.length !== items.length ||
      items.some(
        (it, i) =>
          it.path !== cached.files[i]?.path ||
          (it.size !== undefined && it.size !== cached.files[i].size) ||
          (it.sha256 && it.sha256.toLowerCase() !== cached.files[i].sha256),
      )
    )
      throw Error("本地原档与中断任务不匹配，请复核原档目录：" + dir);
    return submit(
      dir,
      workId,
      releaseId,
      selection,
      publish,
      concurrency,
      cached.artifact.sha256,
    );
  }
  const local = await download(work, items, root, policy);
  console.error("原档已保存", local.dir);
  return submit(local.dir, workId, releaseId, selection, publish, concurrency);
}
// Cleanup must run after the upload file handle closes on Windows. A failed
// cleanup must not turn a successful publication into a second submission.
async function submit(
  dir: string,
  workId: string,
  releaseId: string,
  selection: Destination,
  publish: boolean,
  concurrency: Concurrency,
  resumeHash?: string,
) {
  const result = await submitPrepared(
    dir,
    workId,
    releaseId,
    selection,
    publish,
    concurrency,
    resumeHash,
  );
  if (!publish) return result;
  try {
    if (await cleanTemporary(dir))
      return { ...result, dir: undefined, cleaned: true };
  } catch (error) {
    console.error(
      "投稿结果已确认，临时文件清理失败",
      dir,
      (error as Error).message,
    );
  }
  return result;
}

async function submitPrepared(
  dir: string,
  workId: string,
  releaseId: string,
  selection: Destination,
  publish: boolean,
  concurrency: Concurrency,
  resumeHash?: string,
) {
  const meta = JSON.parse(await readFile(join(dir, "original.json"), "utf8"));
  assertWork(meta.work);
  if (!Array.isArray(meta.files) || !meta.files.length)
    throw Error("清单缺少原档");
  for (const item of meta.files) safePath(item.path);
  const { type, artifact, fileName } = layout(meta.work, meta.files);
  const {
    user,
    work,
    release,
    catalog,
    provided,
    existing,
    unfinished,
    medium,
    unit,
  } = await target(
    meta.work,
    type,
    workId,
    releaseId,
    selection,
    meta.artifact.sha256,
  );
  const file = join(dir, artifact);
  const st = await lstat(file);
  if (
    !st.isFile() ||
    (resumeHash && meta.artifact.sha256 !== resumeHash) ||
    meta.artifact.name !== artifact ||
    st.size !== meta.artifact.size ||
    (await digest(file)) !== meta.artifact.sha256
  )
    throw Error("原档或清单校验失败");

  const plan = {
    dir,
    site,
    ...selection,
    medium: medium?.title,
    unit: unit?.title,
    unfinished,
    user,
    mediaType: type,
    fileName,
    sourcePage: meta.work.page,
    sourceCatalog: provided,
    source: meta.work.id,
    title: meta.work.translation
      ? `（${meta.work.translation}）${meta.work.title}`
      : meta.work.title,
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
  if (
    resumeHash &&
    !unfinished.some((i) => i.sha256 === resumeHash && i.resumable)
  )
    throw Error("待续传任务已变化，请重新核对账号和投稿状态");
  const input = await open(file, "r");
  let assetId = "";
  try {
    const init = await api("uploads/init", {
      workId,
      releaseId,
      ...selection,
      sha256: plan.sha256,
      workTitle: work.title,
      workCover: work.cover,
      workSummary: work.summary,
      creationForm: work.creationForm,
      releaseTitle: release.title,
      title: plan.title,
      mediaType: type,
      mode: "file",
      fileName,
      size: st.size,
      isR18: plan.isR18,
      tags: [],
    });
    // The server serializes init across processes and devices. An active
    // upload owned by another valid grant is blocked, never reported as done.
    if (Array.isArray(init.existing)) {
      const match = candidates(
        init.existing,
        releaseId,
        type,
        selection,
        plan.sha256,
      );
      if (match.existing.length)
        return { ...plan, ...match, skipped: true, reason: "existing" };
      throw Error(
        "此任务正在其他授权下上传或没有可验证的摘要，请在我的上传中核对",
      );
    }
    const done = validateSession(init, st.size, plan.sha256);
    assetId = init.assetId;
    await bindTemporary(dir, site, assetId);
    const reusedParts = await sendParts(
      input,
      st.size,
      init,
      done,
      concurrency,
      (n, block, timing) =>
        api("uploads/" + assetId + "/part/" + n, block, "PUT", timing),
    );
    const { asset } = await api("uploads/" + assetId + "/complete", {});
    const tracks = (asset.files || []).filter(
      (f: { role: string }) => f.role === "audio",
    );
    if (
      !["approved", "pending"].includes(asset.status) ||
      asset.id !== assetId ||
      (asset.releaseId || "") !== releaseId ||
      asset.workId !== workId ||
      asset.mediaType !== type ||
      !sameSelection(selection, asset) ||
      (isAudioMedia(type) && !tracks.length)
    )
      throw Error("请人工复核上传结果");
    return {
      assetId,
      dir,
      reusedParts,
      ...selection,
      status: asset.status,
      mediaType: type,
      tracks: isAudioMedia(type) ? tracks.length : undefined,
      url: site + "/item/" + assetId,
      workId,
      releaseId,
    };
  } catch (e) {
    // A concurrent identical submission may have completed between parts.
    // Re-read the exact record before treating a conflict as a success.
    if (
      assetId &&
      e instanceof Error &&
      /^(?:409\b|403 wrong_grant\b)/.test(e.message)
    ) {
      const rows = await uploads(workId).catch(() => []);
      const match = candidates(
        rows.filter((i) => i.id === assetId && i.sha256 === plan.sha256),
        releaseId,
        type,
        selection,
        plan.sha256,
      );
      if (match.existing.length)
        return { ...plan, ...match, skipped: true, reason: "existing" };
    }
    if (assetId) console.error("请核对任务后用 --prepared 续传", assetId, dir);
    throw e;
  } finally {
    await input.close();
  }
}
async function main() {
  switch (cmd) {
    case "match":
      return arg(0) === "--public"
        ? match(arg(1), args.slice(2), true)
        : match(arg(0), args.slice(1));
    case "inspect":
    case "prepare": {
      const { root, policy, ref, external, gallery, paw, fileIds } = options(1);
      if (paw) {
        const post = await inspectPaw(paw, gallery.rating);
        if (cmd === "inspect")
          return {
            work: post.work,
            files: post.files.map(({ index, name, url, sha256 }) => ({
              index,
              name,
              origin: new URL(url).origin,
              sha256,
            })),
          };
        return preparePaw(selectPaw(post, gallery.mediaType, fileIds), root);
      }
      if (external)
        return cmd === "inspect"
          ? { work: await inspectSite(external, gallery), files: [] }
          : prepareSite(external, gallery);
      if (ref) {
        if (cmd === "inspect")
          return {
            work: await inspectGallery(ref, gallery),
            files: [],
            archiveRequired: true,
          };
        return prepareGallery(ref, gallery);
      }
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
      return download(work, items, root, policy);
    }
    case "auth": {
      const { values: v } = parseArgs({
        args,
        options: {
          media: { type: "boolean" },
          "media-type": { type: "string" },
          manage: { type: "boolean" },
          connect: { type: "boolean" },
        },
      });
      const type = v["media-type"];
      if (type !== undefined && !Object.hasOwn(media, type))
        throw Error("无效的媒体类型");
      const multi = v.media || (!!type && !isAudioMedia(type as Media));
      let state = await status(multi, v.manage, v.connect);
      if (v.connect && state.next.includes("connect")) {
        await login(multi, v.manage, true);
        state = await status(multi, v.manage, true);
      }
      if (!state.ready) {
        if (state.next.includes("connect"))
          console.error(
            "请执行 auth" +
              (v.manage ? " --manage" : multi ? " --media" : "") +
              " --connect",
          );
        process.exitCode = 3;
      }
      return state;
    }
    case "logout":
      await logout();
      return { revoked: true };
    case "bindings":
      if (args.length > 2) throw Error("bindings WORK_ID [RELEASE_ID]");
      return bindings(id(0), args.length === 2 ? id(1) : undefined);
    case "tracks":
      return tracks(id(0));
    case "status": {
      const result = await api("uploads/" + id(0));
      return {
        site,
        assetId: result.assetId,
        sha256: result.sha256,
        partSize: result.partSize,
        maxConcurrency: result.maxConcurrency,
        totalParts: result.totalParts,
        completedParts: (result.parts ?? []).map(
          (p: { partNumber: number }) => p.partNumber,
        ),
      };
    }
    case "uploads":
      return uploads(id(0));
    case "asset":
    case "refresh":
    case "delete":
    case "rebind": {
      const assetId = id(0),
        path = "assets/" + assetId;
      if (cmd === "delete" && (args.length !== 2 || args[1] !== "--confirm"))
        throw Error("永久删除需 delete ASSET_ID --confirm");
      if (cmd === "asset" && args.length !== 1) throw Error("asset ASSET_ID");
      const state = await status(true, true);
      if (!state.ready) throw Error("管理员请先执行 auth --manage --connect");
      if (cmd === "asset") return api(path);
      if (cmd === "delete") return api(path, { confirm: assetId }, "DELETE");
      const { values: v } = parseArgs({
        args: args.slice(cmd === "refresh" ? 1 : 3),
        options: {
          title: { type: "string" },
          confirm: { type: "boolean" },
          "translated-to": { type: "string" },
          "translation-label": { type: "string" },
          "copy-source": { type: "string" },
          medium: { type: "string" },
          volume: { type: "string" },
          unit: { type: "string" },
          track: { type: "string" },
        },
      });
      if (cmd === "refresh") {
        if (Object.keys(v).some((k) => k !== "title"))
          throw Error("refresh ASSET_ID [--title TEXT]");
        return api(path + "/refresh", { title: v.title });
      }
      // Rebinding replaces every relationship. Show the full before/after first.
      const workId = id(1),
        releaseId = id(2);
      const next = { workId, releaseId, ...destination(v), title: v.title };

      if (!v.confirm)
        return {
          site,
          before: (await api(path)).asset,
          after: next,
          confirmRequired: true,
        };
      return api(path + "/rebind", next);
    }
    case "cancel": {
      if (args.length !== 2 || args[1] !== "--confirm")
        throw Error("取消未完成投稿需 cancel ASSET_ID --confirm");
      const assetId = id(0);
      const result = await api("uploads/" + assetId, undefined, "DELETE");
      if (!result.ok) throw Error("取消未确认，请核对未完成投稿");
      const cleaned = await cleanCancelled(site, assetId).catch((e) => {
        console.error("已取消投稿，临时文件清理失败", e.message);
        return false;
      });
      return { site, assetId, cancelled: true, cleaned };
    }
    case "clean": {
      if (args.length !== 1 || !(await cleanTemporary(arg(0))))
        throw Error("仅可清理本工具创建的临时原档目录");
      return { cleaned: true };
    }
    case "run":
      return run();
    case "help":
      return "inspect INPUT | prepare INPUT [--output DIR | --workspace DIR | --temporary] [--origin HTTPS]... [--local-root DIR] | z-lib.bz/book/ URL [--browser] [--site-download | --archive FILE] or ipfs://CID [--title TITLE] [--ipfs-gateway URL] [--media-type novel|manga] [--rating all-ages|r18] | Pawchive post URL [--file N]... [--rating all-ages|r18] [--media-type voice|audio|manga|novel|video] | DLsite product URL --media-type voice|audio|manga|novel|video [--keep-login | --archive FILE [--title TITLE]] | nhentai /g/ URL [--rating all-ages|r18] [inspect --save-metadata JSON | inspect --browser | --archive ZIP [--metadata JSON] [--translation NOTE] [--expect-tag TYPE=NAME]... [--title TITLE] [--pages N]] | Gallery INPUT: E-Hentai / ExHentai /g/ URL [--browser] [--keep-login] [--archive ZIP [--title TITLE --pages N]] | match [--public] work|release|agent TITLE [ALIAS ...] | auth [--connect] [--media | --media-type TYPE | --manage] | uploads WORK_ID | asset ID | refresh ID [--title TEXT] | rebind ID WORK_ID RELEASE_ID [--translated-to CODE] [--translation-label TEXT] [--copy-source scan|digital] [--unit ID | --volume LABEL | --medium ID --track ID] [--title TEXT] [--confirm] | delete ID --confirm | logout | bindings WORK_ID [RELEASE_ID] | tracks MEDIUM_ID | status ASSET_ID | cancel ASSET_ID --confirm | clean DIR | run INPUT WORK_ID RELEASE_ID [--translated-to CODE] [--translation-label TEXT] [--copy-source scan|digital] [--volume LABEL] [--unit ID | --medium ID --track ID] [--prepared] [--concurrency auto|1..24] [--output DIR | --workspace DIR | --temporary] [--origin HTTPS]... [--local-root DIR] [--submit]";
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
