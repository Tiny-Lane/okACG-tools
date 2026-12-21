import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { rename, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export class RequestError extends Error {
  status: number;
  retryAfterMs: number;
  constructor(status: number, message: string, retryAfterMs = 0) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function client(
  site = process.env.OKACG_URL || "https://okacg.cc",
  home = homedir(),
) {
  const url = new URL(site);
  if (
    url.username ||
    url.password ||
    url.origin + "/" !== url.href ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("站点需要 HTTPS 根地址");
  const base = url.origin + "/api/v1";
  const dir = join(
    home,
    ".okacg-import",
    createHash("sha256").update(url.origin).digest("hex"),
  );
  const key = join(dir, "access");
  type Grant = {
    access: string;
    refresh?: string;
    expires: number;
    scope: string;
    session: string;
  };
  const read = async (): Promise<Grant> =>
    readFile(key, "utf8")
      .then((raw) =>
        raw.startsWith("{")
          ? JSON.parse(raw)
          : { access: raw, expires: 0, scope: "", session: "" },
      )
      .catch(() => {
        throw Error("需要 okACG 设备授权");
      });
  async function oauth(path: string, fields: Record<string, string>) {
    const res = await fetch(base + "/oauth/" + path, {
      method: "POST",
      body: new URLSearchParams({ client_id: "okacg-tools", ...fields }),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json();
    if (!res.ok && !data.error) throw Error("OAuth HTTP " + res.status);
    return data;
  }
  // Commit the pair atomically so parallel PUTs never see half of a rotation.
  async function save(
    data: {
      access_token: string;
      refresh_token?: string;
      scope: string;
      expires_in: number;
    },
    session = randomUUID() as string,
  ): Promise<Grant> {
    if (
      !data.access_token ||
      !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 ||
      (data.scope.split(" ").includes("offline_access") && !data.refresh_token)
    )
      throw Error("授权响应不完整");
    const grant = {
      access: data.access_token,
      refresh: data.refresh_token,
      expires: Date.now() + data.expires_in * 1000,
      scope: data.scope,
      session,
    };
    const tmp = key + "." + randomUUID();
    try {
      await writeFile(tmp, JSON.stringify(grant), { mode: 0o600, flag: "wx" });
      await rename(tmp, key);
    } finally {
      await rm(tmp, { force: true });
    }
    return grant;
  }
  let refreshing: Promise<Grant> | undefined;
  async function renew(old: Grant): Promise<Grant> {
    if (!refreshing)
      refreshing = (async () => {
        const current = await read();
        if (current.session !== old.session || !current.refresh)
          throw new RequestError(401, "401 请重新检查设备授权");
        if (current.access !== old.access) return current;
        const data = await oauth("token", {
          grant_type: "refresh_token",
          refresh_token: current.refresh,
        });
        if (data.error || data.scope !== current.scope) {
          // Another CLI may already have rotated this grant.
          const latest = await read();
          if (latest.session === old.session && latest.access !== old.access)
            return latest;
          if (data.error && data.error !== "invalid_grant")
            throw Error("续期失败 " + data.error);
          throw new RequestError(
            401,
            "401 设备授权已过期，请执行 auth --connect",
          );
        }
        if ((await read()).access !== old.access)
          throw Error("授权变更，请重新检查账号");
        return save(data, current.session);
      })().finally(() => {
        refreshing = undefined;
      });
    const next = await refreshing;
    if (next.session !== old.session) throw Error("授权变更，请重新检查账号");
    return next;
  }
  async function logout() {
    const current = await read();
    const response = await oauth("revoke", {
      token: current.refresh || current.access,
    });
    if (response.error) throw Error(response.error);
    await rm(key);
  }
  async function login(media = false, manage = false, renewable = false) {
    const scope =
      "meta.read upload" +
      (media || manage ? " upload.media" : "") +
      (manage ? " asset.manage" : "") +
      (renewable ? " offline_access" : "");
    const d = await oauth("device", { scope });
    if (
      d.error ||
      d.verification_uri !== url.origin + "/device" ||
      !d.device_code
    )
      throw Error(d.error || "授权地址与站点不符");
    console.error(
      "请本人访问",
      d.verification_uri,
      "核对权限并输入",
      d.user_code,
    );
    let interval = d.interval;
    const until = Date.now() + d.expires_in * 1000;
    while (Date.now() < until) {
      await sleep(interval * 1000);
      const data = await oauth("token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: d.device_code,
      });
      if (data.error === "slow_down") {
        interval += 5;
        continue;
      }
      if (data.error === "authorization_pending") continue;
      if (!data.access_token || data.scope !== scope)
        throw Error(data.error || "授权失败");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (await readFile(key, "utf8").catch(() => null)) await logout();
      await save(data);
      return { site: url.origin, scope, expiresIn: data.expires_in };
    }
    throw Error("授权超时");
  }
  // Only this origin receives the Bearer. Do not follow redirects with uploads.
  async function api(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
    timing?: (value: string) => void,
  ) {
    const binary = Buffer.isBuffer(body);
    let grant = await read();
    if (grant.refresh && grant.expires <= Date.now() + 30000)
      grant = await renew(grant);
    const send = (token: string) =>
      fetch(base + "/tools/" + path, {
        method,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": binary
            ? "application/octet-stream"
            : "application/json",
        },
        body: binary
          ? body.buffer instanceof ArrayBuffer
            ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
            : new Uint8Array(body)
          : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(binary ? 120000 : 600000),
      });
    let res = await send(grant.access);
    // Only replay authentication rejections. Never retry ambiguous writes here.
    if (res.status === 401 && grant.refresh) {
      await res.body?.cancel();
      res = await send((await renew(grant)).access);
    }
    if (timing) {
      const origin = res.headers.get("x-origin-seconds");
      const stages = res.headers.get("server-timing") ?? "";
      timing(origin ? "origin=" + origin + "s " + stages : stages);
    }
    if (!res.ok) {
      // A gateway timeout may return HTML instead of the API error envelope.
      const data = await res.json().catch(() => null);
      const retry = res.headers.get("retry-after");
      const wait =
        retry && !/^\d+$/.test(retry)
          ? Date.parse(retry) - Date.now()
          : Number(retry) * 1000;
      throw new RequestError(
        res.status,
        [res.status, data?.error, data?.message, data?.assetId]
          .filter(Boolean)
          .join(" "),
        Math.max(0, wait || 0),
      );
    }
    return res.json();
  }
  async function status(media = false, manage = false, renewable = false) {
    const site = url.origin;
    const local = await readFile(key, "utf8").catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return "";
        throw e;
      },
    );
    if (!local)
      return { site, okacg: "login_required", ready: false, next: ["connect"] };
    try {
      const status = await api("me");
      const next: string[] = [];
      const scopes = status.scope.split(" ");
      if (manage && status.role !== "admin") next.push("admin_required");
      else if (
        ((media || manage) && !scopes.includes("upload.media")) ||
        (manage && !scopes.includes("asset.manage")) ||
        (renewable && !scopes.includes("offline_access"))
      )
        next.push("connect");
      if (!status.canUpload) next.push("uploads_disabled");
      return {
        site,
        okacg: "authorized",
        ...status,
        ready: next.length === 0,
        next,
      };
    } catch (e) {
      if (e instanceof Error && /^401\b/.test(e.message))
        return { site, okacg: "expired", ready: false, next: ["connect"] };
      throw e;
    }
  }
  return { api, login, logout, status, site: url.origin };
}
