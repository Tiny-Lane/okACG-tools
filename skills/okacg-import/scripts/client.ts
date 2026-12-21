import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
  const read = async () =>
    readFile(key, "utf8").catch(() => {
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
  async function logout() {
    const response = await oauth("revoke", { token: await read() });
    if (response.error) throw Error(response.error);
    await rm(key);
  }
  async function login(media = false) {
    const scope = "meta.read upload" + (media ? " upload.media" : "");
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
      await writeFile(key, data.access_token, { mode: 0o600, flag: "wx" });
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
    const res = await fetch(base + "/tools/" + path, {
      method,
      headers: {
        Authorization: "Bearer " + (await read()),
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
  async function status(media = false) {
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
      if (media && !status.scope.split(" ").includes("upload.media"))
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
