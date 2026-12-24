import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import {
  mkdtemp,
  rm,
  writeFile,
  readdir,
  readFile,
  rmdir,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  candidates,
  confirmed,
  destination,
  validateSession,
  verifySelection,
  type Upload,
} from "../scripts/submission.ts";
import { client } from "../scripts/client.ts";

const workId = randomUUID(),
  releaseId = randomUUID(),
  medium = randomUUID(),
  unit = randomUUID(),
  assetId = randomUUID();
const digest = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");

test("edition, volume, track and chapter dedupe are independent", () => {
  const row: Upload = {
    id: assetId,
    releaseId,
    mediaType: "novel",
    status: "pending",
  };
  const volume = destination({ volume: "1" });
  const chapter = destination({ unit, volume: "1" });
  const rows = [
    { ...row, unitKind: "volume", unitLabel: "第1卷" },
    { ...row, ...chapter, unitLabel: "第一卷 · 第一章" },
    { ...row, mediumId: medium, unitKind: "track", unitId: unit },
  ];
  const match = (d: Parameters<typeof destination>[0]) =>
    candidates(rows, releaseId, "novel", destination(d)).existing;
  assert.equal(volume.unitLabel, "第 1 卷");
  assert.equal(match({}).length, 0);
  assert.throws(() => destination({ medium }));
  assert.equal(match({ medium, track: unit }).length, 1);
  assert.equal(match({ volume: "2" }).length, 0);
  assert.equal(match({ volume: "1" }).length, 1);
  assert.equal(match({ unit }).length, 1);
  assert.deepEqual(
    candidates(
      [
        { ...row, status: "uploading" },
        { ...row, status: "failed" },
        { ...row, status: "rejected" },
        { ...row, sha256: "a" },
      ],
      releaseId,
      "novel",
      {},
      "b",
    ),
    { existing: [], unfinished: [{ ...row, status: "uploading" }] },
  );
});

test("track, carrier and unit must belong to the selected parent", async () => {
  const target = destination({ medium, track: unit });
  const discs = [{ id: medium }];
  const tracks = async (id: string) => {
    assert.equal(id, medium);
    return [{ id: unit }];
  };
  assert.throws(() => destination({ track: unit }));
  assert.throws(() => destination({ unit, medium, track: unit }));
  assert.throws(() => destination({ volume: " " }));
  await assert.rejects(verifySelection(target, "audio", [], [], tracks));
  await assert.rejects(
    verifySelection(target, "audio", discs, [], async () => []),
  );
  await assert.rejects(
    verifySelection(destination({ unit }), "novel", discs, [], tracks),
  );
  await assert.rejects(
    verifySelection(destination({ volume: "1" }), "video", discs, [], tracks),
  );
  const result = await verifySelection(target, "audio", discs, [], tracks);
  assert.equal(result.unit?.id, unit);
  assert.equal(result.medium?.id, medium);
});

test("resume checks original hash, part count, number, bytes and part hash", () => {
  const block = Buffer.from("abcd");
  const part = { partNumber: 1, etag: "ok", size: 4, sha256: digest(block) };
  const session = {
    assetId,
    partSize: 4,
    totalParts: 1,
    sha256: part.sha256,
    parts: [part],
  };
  assert.ok(confirmed(validateSession(session, 4, part.sha256).get(1), block));
  assert.throws(() => validateSession(session, 4, "wrong"));
  assert.throws(() => validateSession(session, 5, part.sha256));
  assert.throws(() =>
    validateSession({ ...session, parts: [part, part] }, 4, part.sha256),
  );
  assert.throws(() =>
    validateSession(
      { ...session, parts: [{ ...part, partNumber: 2 }] },
      4,
      part.sha256,
    ),
  );
  assert.equal(confirmed({ ...part, sha256: undefined }, block), false);
  assert.equal(confirmed({ ...part, size: 8 }, block), false);
  assert.equal(confirmed(part, Buffer.from("abce")), false);
});

test("CLI resumes an interrupted volume, sees a concurrent completion and cancels only on explicit request", async (t) => {
  // A disposable public-client flow exercises the CLI without a real account or catalog.
  const home = await mkdtemp(join(tmpdir(), "okacg-retry-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const source = Buffer.from("12345678");
  const sha256 = digest(source);
  const session = {
    assetId,
    partSize: 4,
    totalParts: 2,
    sha256,
    parts: [] as {
      partNumber: number;
      size: number;
      etag: string;
      sha256: string;
    }[],
  };
  const row = {
    id: assetId,
    releaseId,
    mediaType: "novel",
    unitKind: "volume",
    unitLabel: "第 1 卷",
    sha256,
    resumable: true,
    status: "uploading",
  };
  const puts: number[] = [];
  const scope = "meta.read upload upload.media offline_access";
  let created = false,
    complete = 0,
    cancelled = 0,
    failSecond = true,
    racing = 0;
  const api = createServer(async (req, res) => {
    const data: Buffer[] = [];
    for await (const block of req) data.push(block);
    const body = Buffer.concat(data);
    const send = (x: object, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(x));
    };
    const path = req.url?.slice("/api/v1/".length);
    if (path === "oauth/device")
      return send({
        device_code: "synthetic",
        user_code: "DEMO",
        interval: 0,
        expires_in: 60,
        verification_uri: site + "/device",
      });
    if (path === "oauth/token")
      return send({
        access_token: "synthetic",
        refresh_token: "fixture-refresh",
        scope,
        expires_in: 60,
      });
    if (req.headers.authorization !== "Bearer synthetic")
      return send({ error: "login_required" }, 401);
    if (path === "tools/me") return send({ canUpload: true, scope });
    if (
      path ===
      "tools/meta/works/" + workId + "/bindings?releaseId=" + releaseId
    )
      return send({ work: { id: workId }, releases: [{ id: releaseId }] });
    if (path === "tools/uploads?workId=" + workId)
      return send({ items: created ? [row] : [] });
    if (path === "tools/uploads/init") {
      const init = JSON.parse(body.toString());
      if (
        init.sha256 !== sha256 ||
        init.unitKind !== "volume" ||
        init.unitLabel !== "第 1 卷"
      )
        return send({ error: "bad_target" }, 400);
      created = true;
      return send(session);
    }
    const prefix = "tools/uploads/" + assetId;
    if (path === prefix && req.method === "DELETE") {
      cancelled++;
      return send({ ok: true });
    }
    if (path === prefix) return send(session);
    if (path?.startsWith(prefix + "/part/")) {
      const partNumber = Number(path.slice(-1));
      puts.push(partNumber);
      if (partNumber === 2 && failSecond)
        return send({ error: "interrupted" }, 422);
      const part = {
        partNumber,
        size: body.length,
        etag: "accepted",
        sha256: digest(body),
      };
      session.parts.push(part);
      return send(part);
    }
    if (path === prefix + "/complete") {
      complete++;
      row.status = "pending";
      if (racing)
        return send(
          { error: racing === 403 ? "wrong_grant" : "upload_finished" },
          racing,
        );
      return send({ asset: { ...row, workId } });
    }
    send({ error: "bad_route" }, 404);
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    api.close();
  });
  const address = api.address();
  assert.ok(address && typeof address === "object");
  const site = "http://127.0.0.1:" + address.port;
  const cli = resolve(import.meta.dirname, "../scripts/okacg.ts");
  const invoke = async (...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [cli, ...args], {
          cwd: home,
          env: {
            ...process.env,
            TMP: home,
            TEMP: home,
            TMPDIR: home,
            OKACG_WORKSPACE: undefined,
            HOME: home,
            USERPROFILE: home,
            OKACG_URL: site,
          },
        })
      ).stdout,
    );
  assert.equal((await invoke("auth", "--connect", "--media")).ready, true);
  assert.equal((await client("https://okacg.cc", home).status()).ready, false);
  assert.equal(
    (await client("https://test.okacg.cc", home).status()).ready,
    false,
  );
  await writeFile(join(home, "book.txt"), source);
  await writeFile(
    join(home, "source.json"),
    JSON.stringify({
      work: { id: "sample", title: "Book", mediaType: "novel" },
      files: [{ path: "book.txt", local: "book.txt" }],
    }),
  );
  const args = [
    "run",
    "source.json",
    workId,
    releaseId,
    "--local-root",
    home,
    "--volume",
    "1",
    "--submit",
  ];
  await assert.rejects(invoke(...args), /interrupted/);
  assert.equal(complete, 0);
  assert.deepEqual((await invoke("status", assetId)).completedParts, [1]);
  const interrupted = await invoke(...args.slice(0, -1));
  assert.ok(interrupted.dir.startsWith(tmpdir()));
  assert.deepEqual(
    await readFile(join(interrupted.dir, "original.txt")),
    source,
  );
  failSecond = false;
  const result = await invoke(...args);
  assert.equal(result.cleaned, true);
  assert.equal(result.dir, undefined);
  await assert.rejects(readdir(interrupted.dir), { code: "ENOENT" });
  await assert.rejects(readdir(join(home, "downloads")), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(home, "book.txt")), source);
  assert.equal(result.reusedParts, 1);
  assert.equal(result.status, "pending");
  assert.deepEqual([...puts].sort(), [1, 2, 2]);
  assert.equal((await invoke(...args)).skipped, true);
  assert.equal(complete, 1);
  row.status = "uploading";
  racing = 409;
  // Explicit output is reusable across retries and is never owner-cleaned.
  const saved = await invoke(
    "prepare",
    "source.json",
    "--local-root",
    home,
    "--output",
    join(home, "library"),
  );
  assert.equal(saved.temporary, false);
  await assert.rejects(invoke("clean", saved.dir), /仅可清理/);
  const retry = [
    "run",
    saved.dir,
    workId,
    releaseId,
    "--volume",
    "1",
    "--prepared",
  ];
  assert.equal((await invoke(...retry)).unfinished.length, 1);
  assert.equal((await invoke(...retry, "--submit")).skipped, true);
  row.status = "uploading";
  racing = 403;
  assert.equal((await invoke(...retry, "--submit")).skipped, true);
  assert.deepEqual([...puts].sort(), [1, 2, 2]);
  row.status = "uploading";
  // Cancel also disposes of a previously interrupted, tracked temporary upload.
  session.parts = [];
  failSecond = true;
  await assert.rejects(invoke(...args), /interrupted/);
  assert.deepEqual(
    await readFile(join(interrupted.dir, "original.txt")),
    source,
  );
  await assert.rejects(invoke("cancel", assetId), /--confirm/);
  assert.equal(cancelled, 0);
  const stopped = await invoke("cancel", assetId, "--confirm");
  assert.equal(stopped.cancelled, true);
  assert.equal(stopped.cleaned, true);
  await assert.rejects(readdir(interrupted.dir), { code: "ENOENT" });
  assert.equal(cancelled, 1);
  assert.deepEqual(await readFile(join(saved.dir, "original.txt")), source);
  const temp = await invoke("prepare", "source.json", "--local-root", home);
  await writeFile(join(temp.dir, "notes.txt"), "keep");
  assert.equal((await invoke("clean", temp.dir)).cleaned, true);
  assert.deepEqual(await readdir(temp.dir), ["notes.txt"]);
  await rm(join(temp.dir, "notes.txt"));
  await rmdir(temp.dir);
});

test("local translations and file provenance are distinct within the same release", () => {
  const copy = destination({
    "translated-to": "zh-Hans",
    "translation-label": "机翻",
    "copy-source": "scan",
  });
  const items: Upload[] = [
    { id: assetId, releaseId, mediaType: "manga", status: "approved", ...copy },
  ];
  assert.equal(copy.translationLanguage, "zh-hans");
  for (const other of [
    {},
    { ...copy, translationLabel: "人工" },
    { ...copy, copySource: "digital" },
    { ...copy, translationLanguage: "en" },
  ]) {
    assert.equal(
      candidates(items, releaseId, "manga", other).existing.length,
      0,
    );
  }
  assert.equal(candidates(items, releaseId, "manga", copy).existing.length, 1);
  assert.throws(() => destination({ "translation-label": "机翻" }));
  assert.throws(() => destination({ "copy-source": "cbz" }));
});
