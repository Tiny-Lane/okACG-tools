import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export function client(
  site = process.env.OKACG_URL || "https://test.okacg.cc",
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
  const dir = join(homedir(), ".okacg-tools");
  const key = join(
    dir,
    createHash("sha256").update(url.origin).digest("hex") + ".token",
  );
  const read = async () =>
    readFile(key, "utf8").catch(() => {
      throw Error("请先 login");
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
  async function login(edit: boolean, media = false) {
    const scope =
      "meta.read upload" +
      (media ? " upload.media" : "") +
      (edit ? " meta.write" : "");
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
      body: binary ? new Uint8Array(body) : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(600000),
    });
    const data = await res.json();
    if (!res.ok)
      throw Error(
        [res.status, data.error, data.message, data.assetId]
          .filter(Boolean)
          .join(" "),
      );
    return data;
  }
  async function doctor() {
    const site = url.origin;
    const local = await readFile(key, "utf8").catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return "";
        throw e;
      },
    );
    if (!local)
      return { site, okacg: "login_required", ready: false, next: ["setup"] };
    try {
      const status = await api("authorization");
      const next: string[] = [];
      if (
        !status.scope.split(" ").includes("upload.media") ||
        status.metaEdit === "scope_required"
      )
        next.push("setup");
      if (status.metaEdit === "unavailable")
        next.push("check_metafusion_service");
      else if (!["ready", "scope_required"].includes(status.metaEdit))
        next.push(site + "/settings?tab=meta");
      if (!status.canUpload) next.push("uploads_disabled");
      return {
        site,
        okacg: "authorized",
        ...status,
        ready: next.length === 0,
        next,
      };
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("401 "))
        return { site, okacg: "expired", ready: false, next: ["setup"] };
      throw e;
    }
  }
  return { api, login, logout, doctor, site: url.origin };
}
