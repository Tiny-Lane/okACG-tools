import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { client } from "../scripts/client.ts";

const origin = "https://upload.example";
const cli = resolve(import.meta.dirname, "../scripts/okacg.ts");
test("device login requests only submission scopes, checks the account and revokes locally", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "okacg-auth-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prompts = t.mock.method(console, "error", () => {});
  const scope = "meta.read upload upload.media";
  let polls = 0;
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, init: RequestInit) => {
      const u = new URL(input);
      assert.equal(u.origin, origin);
      assert.equal(init.redirect, "error");
      const path = u.pathname;
      calls.push(path);
      const form = init.body as URLSearchParams;
      switch (path) {
        case "/api/v1/oauth/device":
          assert.equal(form.get("scope"), scope);
          return Response.json({
            verification_uri: origin + "/device",
            device_code: "private-fixture",
            user_code: "DEMO-CODE",
            interval: 0,
            expires_in: 60,
          });
        case "/api/v1/oauth/token":
          if (!polls++)
            return Response.json(
              { error: "authorization_pending" },
              { status: 400 },
            );
          return Response.json({
            access_token: "test-grant",
            scope,
            expires_in: 7200,
          });
        case "/api/v1/tools/me":
          assert.equal(
            new Headers(init.headers).get("authorization"),
            "Bearer test-grant",
          );
          return Response.json({ scope, canUpload: true });
        case "/api/v1/oauth/revoke":
          assert.equal(form.get("token"), "test-grant");
          return Response.json({});
        default:
          throw Error("Unexpected request " + path);
      }
    },
  );
  // Use a disposable home even on platforms where os.homedir() is cached.
  const auth = client(origin, root);
  assert.equal((await auth.status()).ready, false);
  await auth.login(true);
  assert.equal((await auth.status(true)).ready, true);
  await auth.logout();
  assert.equal((await auth.status()).ready, false);
  assert.equal(calls.length, 5);
  const output = JSON.stringify(prompts.mock.calls.map((c) => c.arguments));
  assert.match(output, /DEMO-CODE/);
  assert.doesNotMatch(output, /private-fixture|test-grant/);
});

test("catalog writes and edit grants are not commands", () => {
  for (const args of [
    ["edit", "work", "example.json", "--apply"],
    ["auth", "--edit"],
  ]) {
    const p = spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { ...process.env, OKACG_URL: "http://127.0.0.1:1" },
    });
    assert.equal(p.status, 1);
    assert.match(p.stderr, /metafusion-curator|--edit/);
  }
});
test("standalone agent can prepare an offline book without a catalog URL or credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "okacg-local-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "book.txt"), "原档");
  await writeFile(
    join(root, "job.json"),
    JSON.stringify({
      work: { id: "local", mediaType: "novel", title: "Book" },
      files: [{ path: "book.txt", local: "book.txt" }],
    }),
  );
  const temp = await mkdtemp(join(root, "test-temp-"));
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
        OKACG_WORKSPACE: undefined,
      },
    });
  const p = invoke("prepare", "job.json", "--local-root", root);
  assert.equal(p.status, 0, p.stderr);
  const { dir, size, temporary, artifact } = JSON.parse(p.stdout);
  assert.equal(size, 6);
  assert.equal(temporary, true);
  assert.ok(dir.startsWith(temp));
  await assert.rejects(readdir(join(root, "downloads")), { code: "ENOENT" });
  await writeFile(join(dir, artifact), "edited by user");
  const changed = invoke("clean", dir);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /有改动/);
  assert.ok((await readdir(dir)).includes(artifact));
});
test("concurrent authorization rejections rotate once, retain scopes and revoke the latest grant", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "okacg-rotate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(console, "error", () => {});
  const scope = "meta.read upload upload.media asset.manage offline_access";
  let rotations = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const form = init.body as URLSearchParams;
    if (url.endsWith("/device")) {
      assert.equal(form.get("scope"), scope);
      return Response.json({
        verification_uri: origin + "/device",
        device_code: "demo",
        interval: 0,
        expires_in: 60,
      });
    }
    if (url.endsWith("/token")) {
      if (form.get("grant_type") === "refresh_token") {
        assert.equal(form.get("refresh_token"), "r0");
        rotations++;
      }
      return Response.json({
        access_token: "a" + rotations,
        refresh_token: "r" + rotations,
        expires_in: 7200,
        scope,
      });
    }
    if (url.endsWith("/revoke")) {
      assert.equal(form.get("token"), "r1");
      return Response.json({});
    }
    const bearer = new Headers(init.headers).get("authorization");
    if (bearer === "Bearer a0") return Response.json({}, { status: 401 });
    assert.equal(bearer, "Bearer a1");
    return Response.json({ scope, role: "admin", canUpload: true });
  });
  const auth = client(origin, root);
  await auth.login(true, true, true);
  const outcomes = await Promise.all(
    Array.from({ length: 12 }, () => auth.status(true, true, true)),
  );
  assert.ok(outcomes.every((x) => x.ready));
  assert.equal(rotations, 1);
  await auth.logout();
});
