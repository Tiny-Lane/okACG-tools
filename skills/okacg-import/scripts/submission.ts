import { createHash } from "node:crypto";
import { isAudioMedia, type Media } from "./manifest.ts";

// The local agent chooses the destination. A source manifest cannot change it.
type DestinationOptions = {
  "translated-to"?: string;
  "translation-label"?: string;
  "copy-source"?: string;
  medium?: string;
  volume?: string;
  unit?: string;
  track?: string;
};
export type Destination = {
  translationLanguage?: string;
  translationLabel?: string;
  copySource?: string;
  mediumId?: string;
  unitId?: string;
  unitKind?: "track" | "content_unit" | "volume";
  unitLabel?: string;
};
export type Upload = {
  id: string;
  releaseId: string;
  mediaType: Media;
  status: string;
  translationLanguage?: string;
  translationLabel?: string;
  copySource?: string;
  mediumId?: string;
  unitId?: string;
  unitKind?: string;
  unitLabel?: string;
  sha256?: string;
  resumable?: boolean;
};

export function entityId(input: string) {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      input,
    )
  )
    throw Error("无效的实体 ID");
  return input.toLowerCase();
}

function volumeLabel(value: string) {
  const text = value.trim();
  if (!text || /[\x00-\x1f]/.test(text) || Array.from(text).length > 60)
    throw Error("卷标应为 1 到 60 个字符");
  const n = /^(?:第\s*)?(\d+(?:\.\d+)?)\s*卷?$/.exec(text)?.[1];
  return n ? "第 " + n + " 卷" : text;
}

export function destination(opts: DestinationOptions): Destination {
  const target: Destination = {};
  // A translated file belongs to its source release, regardless of the
  // language and the presence of other translations in the catalog.
  if (opts["translated-to"] !== undefined) {
    const code = opts["translated-to"].trim().toLowerCase();
    if (code.length > 48 || !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(code))
      throw Error("译文语言代码无效");
    target.translationLanguage = code;
  }
  if (opts["translation-label"] !== undefined) {
    const label = opts["translation-label"].trim();
    if (
      !target.translationLanguage ||
      !label ||
      /[\r\n\0]/.test(label) ||
      Array.from(label).length > 80
    )
      throw Error("翻译说明须同时指定 --translated-to，最多 80 字");
    target.translationLabel = label;
  }
  if (opts["copy-source"] !== undefined) {
    if (!["scan", "digital"].includes(opts["copy-source"]))
      throw Error("原档来源仅支持 scan 或 digital");
    target.copySource = opts["copy-source"];
  }
  if (opts.medium !== undefined && !opts.track)
    throw Error("整版只需发行版 ID，单曲须同时指定 --track");
  if (opts.medium !== undefined) target.mediumId = entityId(opts.medium);
  if (opts.track !== undefined) {
    if (
      !target.mediumId ||
      opts.unit !== undefined ||
      opts.volume !== undefined
    )
      throw Error("单曲须指定 --medium，且不能与章节或卷号混用");
    target.unitKind = "track";
    target.unitId = entityId(opts.track);
  }
  if (opts.volume !== undefined) {
    target.unitKind = "volume";
    target.unitLabel = volumeLabel(opts.volume);
  }
  if (opts.unit !== undefined) {
    target.unitKind = "content_unit";
    target.unitId = entityId(opts.unit);
  }
  return target;
}

type Named = { id: string; title?: string; number?: string };
export async function verifySelection(
  target: Destination,
  type: Media,
  mediums: Named[],
  units: Named[],
  tracks: (medium: string) => Promise<Named[]>,
) {
  if (target.copySource && type !== "manga" && type !== "novel")
    throw Error("只有漫画和小说可以指定原档来源");
  if (target.unitLabel && type !== "manga" && type !== "novel")
    throw Error("只有小说和漫画可以指定卷号");
  const medium = mediums.find((m) => m.id === target.mediumId);
  if (target.mediumId && !medium) throw Error("载体不属于所选发行版");
  if (!target.unitId) return { medium };
  if (target.unitKind === "track" && !isAudioMedia(type))
    throw Error("只有音乐和声音作品可以指定音轨");
  const choices =
    target.unitKind === "track" ? await tracks(medium!.id) : units;
  const unit = choices.find((u) => u.id === target.unitId);
  if (!unit) throw Error("未在对应作品或载体中找到所选章节或曲目");
  return { medium, unit };
}

// A textual volume has no MF unit ID. Chapter and track IDs override their
// human-facing labels, which may vary across clients and languages.
export function sameSelection(target: Destination, item: Destination | Upload) {
  return (
    (item.translationLanguage || "") === (target.translationLanguage || "") &&
    (item.translationLabel || "") === (target.translationLabel || "") &&
    (item.copySource || "") === (target.copySource || "") &&
    (item.mediumId || "") === (target.mediumId || "") &&
    (item.unitId || "") === (target.unitId || "") &&
    (item.unitKind || "") === (target.unitKind || "") &&
    (target.unitKind !== "volume" ||
      (!!item.unitLabel?.trim() &&
        volumeLabel(item.unitLabel) === target.unitLabel))
  );
}

export function candidates(
  items: Upload[],
  releaseId: string,
  type: Media,
  selection: Destination,
  sha256?: string,
) {
  const rows = items.filter(
    (row) =>
      (row.releaseId || "") === releaseId &&
      row.mediaType === type &&
      sameSelection(selection, row) &&
      !["failed", "rejected"].includes(row.status) &&
      (!sha256 || !row.sha256 || row.sha256 === sha256),
  );
  return {
    existing: rows.filter((row) => row.status !== "uploading"),
    unfinished: rows.filter((row) => row.status === "uploading"),
  };
}

type Part = { partNumber: number; etag: string; size: number; sha256?: string };
type Session = {
  assetId: string;
  partSize: number;
  maxConcurrency?: number;
  totalParts: number;
  sha256: string;
  parts: Part[] | null;
};
export function validateSession(session: Session, size: number, hash: string) {
  const { partSize, totalParts, assetId } = session;
  if (
    !Number.isSafeInteger(partSize) ||
    partSize < 1 ||
    partSize > 256 * 1024 * 1024 ||
    totalParts !== Math.ceil(size / partSize) ||
    session.sha256 !== hash ||
    !assetId ||
    entityId(assetId) !== assetId
  )
    throw Error("分片参数或原档摘要不一致");
  const done = new Map<number, Part>();
  for (const part of session.parts ?? []) {
    const i = part.partNumber;
    if (!Number.isSafeInteger(i) || i < 1 || i > totalParts || done.has(i))
      throw Error("服务器返回的分片编号异常");
    done.set(i, part);
  }
  return done;
}

// Size or an opaque object-store ETag alone cannot prove a part is identical.
// Retransmit unknown or changed parts, then recheck the entire local file.
export function confirmed(part: Part | undefined, block: Buffer) {
  return (
    !!part?.etag &&
    part.size === block.length &&
    !!part.sha256 &&
    part.sha256 === createHash("sha256").update(block).digest("hex")
  );
}
