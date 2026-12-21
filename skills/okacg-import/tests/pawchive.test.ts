import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yazl from "yazl";
import { openPromise } from "yauzl";
import {
  inspectPaw,
  pawLink,
  selectPaw,
  preparePaw,
} from "../scripts/pawchive.ts";

const ref = pawLink(
  "https://pawchive.pw/fanbox/user/67/post/98/?ref=x#anchor",
)!;
const server = "https://n1.pawchive.pw";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2h0AAAAASUVORK5CYII=",
  "base64",
);
function entry(name: string, data: Buffer) {
  const hash = createHash("sha256").update(data).digest("hex");
  return {
    name,
    server,
    path:
      "/2" +
      hash.slice(0, 2) +
      "/" +
      hash.slice(2, 4) +
      "/" +
      hash +
      "." +
      name.split(".").pop(),
  };
}
const cover = entry("cover.png", png);
const row = {
  id: "98",
  user: "67",
  service: "fanbox",
  title: "Example",
  file: cover,
  attachments: [cover],
  has_full: true,
};
const api = "https://pawchive.pw/api/v1/fanbox/user/67/post/98";
test("direct post identities, host allowlist, preview and content integrity", async (t) => {
  assert.equal(ref.page, "https://pawchive.pw/fanbox/user/67/post/98");
  assert.equal(
    pawLink("https://pawchive.pw.example.com/fanbox/user/67/post/98"),
    undefined,
  );
  assert.throws(() => pawLink("https://pawchive.pw/artists"));
  assert.throws(() =>
    pawLink("https://account@pawchive.pw/fanbox/user/67/post/98"),
  );
  let post = { ...row };
  t.mock.method(globalThis, "fetch", async (url: string, opts: RequestInit) => {
    assert.equal(opts.redirect, "error");
    assert.equal(opts.credentials, "omit");
    if (url === api) return Response.json(post);
    assert.equal(String(url), server + "/data" + cover.path);
    return new Response("corrupt");
  });
  const output = await mkdtemp(join(tmpdir(), "paw-test-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const found = await inspectPaw(ref);
  assert.equal(found.files.length, 1);
  await assert.rejects(preparePaw(selectPaw(found), output), /校验/);
  assert.deepEqual(await readdir(output), []);
  post = { ...row, has_full: false };
  const preview = await inspectPaw(ref);
  assert.throws(() => selectPaw(preview), /预览/);
  post = { ...row, user: "another" };
  await assert.rejects(inspectPaw(ref), /作者/);
  for (const replacement of [
    { server: "https://n1.pawchive.pw.attacker.invalid" },
    { path: "/a/../b" },
    { name: "../bad.png" },
  ]) {
    post = { ...row, file: { ...cover, ...replacement } };
    await assert.rejects(inspectPaw(ref));
  }
});
test("select and verify original attachment, reuse compressed audio without transcoding", async (t) => {
  const zip = new yazl.ZipFile();
  const audio = Buffer.from("RIFF0000WAVE");
  zip.addBuffer(audio, "folder/01.wav", { compress: true });
  zip.end();
  const bytes: Buffer[] = [];
  for await (const chunk of zip.outputStream) bytes.push(Buffer.from(chunk));
  const vendor = Buffer.concat(bytes);
  const file = entry("work.zip", vendor);
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    urls.push(url);
    if (url === api) return Response.json({ ...row, attachments: [file] });
    assert.equal(String(url), server + "/data" + file.path);
    return new Response(vendor);
  });
  const output = await mkdtemp(join(tmpdir(), "paw-zip-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const found = await inspectPaw(ref);
  assert.throws(() => selectPaw(found));
  assert.throws(() => selectPaw(found, "voice", ["2", "2"]));
  assert.throws(() => selectPaw(found, "voice", ["3"]));
  const selected = selectPaw(found, "voice", ["2"]);
  const result = await preparePaw(selected, output);
  assert.equal(urls.length, 2);
  assert.deepEqual(await readFile(join(result.dir, "source.zip")), vendor);
  const saved = JSON.parse(
    await readFile(join(result.dir, "original.json"), "utf8"),
  );
  assert.equal(saved.work.postId, "98");
  assert.equal(saved.work.attachments[0].index, 2);
  assert.equal(saved.work.mediaType, "voice");
  assert.ok(!JSON.stringify(saved).includes(server));
  const z = await openPromise(join(result.dir, result.artifact), {
    autoClose: false,
  });
  try {
    for await (const e of z.eachEntry()) {
      assert.equal(e.compressionMethod, 0);
      assert.equal(e.fileName, "folder/01.wav");
      assert.deepEqual(
        Buffer.concat(await (await z.openReadStreamPromise(e)).toArray()),
        audio,
      );
    }
  } finally {
    z.close();
  }
});
