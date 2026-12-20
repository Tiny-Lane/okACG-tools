// ASMR.ONE adapter. The submission pipeline accepts any normalized source.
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
export async function inspectAsmr(input: string) {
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
  const work = {
    id: source_id,
    page: "https://asmr.one/work/" + source_id,
    title,
    nsfw,
    release,
    circle,
    vas,
    tags,
  };
  const items = flatten(tree);
  for (const item of items) {
    const url = new URL(item.url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.port ||
      !/(^|\.)(asmr\.one|kiko-play-niptan\.one)$/i.test(url.hostname)
    )
      throw Error("未知的原档服务 " + url.hostname);
  }
  return {
    work: { ...work, mediaType: "audio" as const, catalogNumber: source_id },
    items,
  };
}
