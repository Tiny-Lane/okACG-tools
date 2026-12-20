import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readdir,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const cli = resolve(import.meta.dirname, "../scripts/okacg.ts");

test("workspace selection, nested project, explicit output and temporary override", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "okacg-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project", "nested");
  const selected = join(root, "用户 工作区");
  const fallback = join(root, "temp");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(root, "project", ".git"));
  await mkdir(selected);
  await mkdir(fallback);
  await writeFile(join(cwd, "book.txt"), "chapter");
  await writeFile(
    join(cwd, "source.json"),
    JSON.stringify({
      work: { id: "novel", mediaType: "novel", title: "Story" },
      files: [{ path: "chapter.txt", local: "book.txt" }],
    }),
  );
  const invoke = async (workspace: string | undefined, ...args: string[]) =>
    JSON.parse(
      (
        await promisify(execFile)(process.execPath, [cli, ...args], {
          cwd,
          env: {
            ...process.env,
            TMP: fallback,
            TEMP: fallback,
            TMPDIR: fallback,
            OKACG_WORKSPACE: workspace,
          },
        })
      ).stdout,
    );
  const prepare = ["prepare", "source.json", "--local-root", cwd];
  const inferred = await invoke(undefined, ...prepare);
  assert.equal(dirname(inferred.dir), join(root, "project", "downloads"));
  const fromEnv = await invoke(selected, ...prepare);
  assert.equal(dirname(fromEnv.dir), join(selected, "downloads"));
  const byAgent = await invoke(selected, ...prepare, "--workspace", root);
  assert.equal(dirname(byAgent.dir), join(root, "downloads"));
  const exact = await invoke(
    selected,
    ...prepare,
    "--workspace",
    root,
    "--output",
    "saved",
  );
  assert.equal(dirname(exact.dir), join(cwd, "saved"));
  for (const result of [inferred, fromEnv, byAgent, exact]) {
    assert.equal(result.temporary, false);
    await assert.rejects(invoke(undefined, "clean", result.dir), /仅可清理/);
    assert.equal(
      await readFile(join(result.dir, result.artifact), "utf8"),
      "chapter",
    );
  }
  await assert.rejects(
    invoke(undefined, ...prepare, "--workspace", join(root, "missing")),
    /工作区目录不存在/,
  );
  const temp = await invoke(selected, ...prepare, "--temporary");
  assert.ok(temp.dir.startsWith(fallback));
  assert.equal(temp.temporary, true);
  assert.equal((await invoke(undefined, "clean", temp.dir)).cleaned, true);
  await assert.rejects(readdir(temp.dir), { code: "ENOENT" });
  await assert.rejects(readdir(join(cwd, "downloads")), { code: "ENOENT" });
});
