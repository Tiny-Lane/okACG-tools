import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

test("setup negotiates both scopes, checks server permissions and revokes", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "okacg-auth-"));
  const secret = randomUUID();
  const scope = "meta.read upload upload.media meta.write";
  let status = "read_only",
    revoked = false,
    site = "",
    requests = 0;
  const server = createServer(async (req, res) => {
    const path = req.url;
    let raw = "";
    for await (const block of req) raw += block.toString();
    const form = new URLSearchParams(raw);
    function reply(x: object) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(x));
    }
    if (path === "/api/v1/oauth/device") {
      assert.equal(form.get("scope"), scope);
      requests++;
      return reply({
        verification_uri: site + "/device",
        device_code: "synthetic",
        user_code: "EXAMPLE",
        interval: 0.01,
        expires_in: 20,
      });
    }
    if (path === "/api/v1/oauth/token") {
      assert.equal(form.get("device_code"), "synthetic");
      return reply({ access_token: secret, scope, expires_in: 120 });
    }
    if (path === "/api/v1/tools/authorization") {
      assert.ok(req.headers.authorization === "Bearer " + secret);
      return reply({
        username: "test",
        role: "user",
        scope,
        canUpload: true,
        metaEdit: status,
      });
    }
    if (path === "/api/v1/oauth/revoke") {
      revoked = form.get("token") === secret;
      return reply({});
    }
    res.writeHead(404);
    res.end();
  });
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing port");
  site = "http://127.0.0.1:" + addr.port;
  const cli = async (cmd: string, expected = 0) => {
    const result = await promisify(execFile)(
      process.execPath,
      ["src/cli.ts", cmd],
      {
        env: { ...process.env, HOME: home, USERPROFILE: home, OKACG_URL: site },
      },
    ).catch((e) => e);
    assert.ok(!String(result.stdout + result.stderr).includes(secret));
    assert.equal(result.code ?? 0, expected);
    return JSON.parse(result.stdout);
  };
  assert.equal((await cli("doctor", 3)).okacg, "login_required");
  assert.equal((await cli("setup", 3)).metaEdit, "read_only");
  status = "ready";
  assert.equal((await cli("setup")).ready, true);
  assert.equal(requests, 1);
  await cli("logout");
  assert.ok(revoked);
  assert.equal((await cli("doctor", 3)).okacg, "login_required");
});
