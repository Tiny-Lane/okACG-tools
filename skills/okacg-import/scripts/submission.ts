import { createHash } from "node:crypto";
import { isAudioMedia, type Media } from "./manifest.ts";

// The local agent chooses the destination. A source manifest cannot change it.
type DestinationOptions = {
  expression?: string;
  medium?: string;
  volume?: string;
  unit?: string;
  track?: string;
};
export type Destination = {
  expressionId?: string;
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
  expressionId?: string;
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
  if (opts.expression !== undefined)
    target.expressionId = entityId(opts.expression);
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
    (item.expressionId || "") === (target.expressionId || "") &&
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
