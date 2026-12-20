// This bridge only asks the installed official skill for identity candidates.
// Editing, review and publication stay with metafusion-curator and the agent.
type Candidate = {
  canonical_id: string;
  canonical_verified: boolean;
  entity: { title: string };
  assessment?: unknown;
  matched_reasons?: unknown;
};
type Report = {
  kind: string;
  decision: string;
  candidates: Candidate[];
  unknown: unknown[];
  errors: unknown[];
};
export function summarize(report: Report, kind: string) {
  if (
    report.kind !== kind ||
    !Array.isArray(report.candidates) ||
    report.errors?.length !== 0 ||
    report.unknown?.length !== 0 ||
    report.candidates.some((c) => !c.canonical_verified || !c.canonical_id) ||
    report.decision !==
      (report.candidates.length ? "needs_evidence" : "no_visible_candidate")
  )
    throw Error("MF 候选结果不完整，暂停创建和投稿");
  return {
    kind,
    skill: "metafusion-curator",
    decision: report.decision,
    identityConfirmed: false,
    next: report.candidates.length
      ? "review_details_and_relations"
      : "verify_other_titles_before_create",
    candidates: report.candidates.map((c) => ({
      id: c.canonical_id,
      title: c.entity.title,
      reasons: c.matched_reasons,
      assessment: c.assessment,
    })),
  };
}
export async function match(
  kind: string,
  titles: string[],
  publicOnly = false,
) {
  if (
    !["work", "release", "agent"].includes(kind) ||
    !titles.length ||
    titles.length > 12 ||
    titles.some((t) => !t.trim() || t.length > 500 || /^--|[\x00-\x1f]/.test(t))
  )
    throw Error("match work|release|agent 需提供 1 到 12 个已核对的检索词");
  const finder = new URL(
    "../../metafusion-curator/scripts/tools/mf-find-identity.ts",
    import.meta.url,
  );
  const { findIdentity } = await import(finder.href).catch(() => {
    throw Error("请在同级安装 metafusion-curator，或用 MF 官方 MCP 做近似查重");
  });
  // No subprocess, temporary report or auth token passes through the okACG API.
  const report = await findIdentity({
    kind,
    titles: Array.from(new Set(titles)),
    approximate: true,
    ...(publicOnly ? { requestFn: publicCandidates } : {}),
  }).catch(() => {
    throw Error("MF 近似查重失败，请用官方技能复核");
  });
  const c = report.coverage;
  if (
    !c?.complete ||
    !Number.isSafeInteger(c.total) ||
    c.total !== c.uniqueCount ||
    c.total !== c.rawCount ||
    c.pages < 1
  )
    throw Error(
      publicOnly
        ? "公开目录查询失败或覆盖不完整，请核对网络与候选范围"
        : "MF 查询失败或覆盖不完整，请检查官方技能授权与候选范围。查找公开资料可使用 match --public",
    );
  return {
    ...summarize(report, kind),
    catalog: publicOnly ? "https://findverse.cc" : "configured",
  };
}

// Explicit opt-in to the public catalog. Never retry a private query there.
export async function publicCandidates(
  path: string,
  req: {
    method: string;
    body: {
      kind: string;
      titles: string[];
      include_approximate: boolean;
      limit: number;
    };
  },
) {
  if (
    path !== "/api/catalog/entities/candidates" ||
    req.method !== "POST" ||
    !req.body.include_approximate
  )
    throw Error("仅允许公开目录查重");
  const { kind, titles, limit } = req.body;
  const response = await fetch("https://findverse.cc" + path, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind, titles, limit, include_approximate: true }),
  });
  return { status: response.status, body: await response.json() };
}
