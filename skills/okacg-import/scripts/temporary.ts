import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import {
  lstat,
  readFile,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

// Use a private, stable location so retrying a command from another working
// directory can recover a verified upload, even on machines with shared /tmp.
const owner = createHash("sha256").update(homedir()).digest("hex").slice(0, 16);
const root = resolve(tmpdir(), "okacg-import-" + owner);
const marker = ".okacg-temporary.json";
export function temporaryRoot() {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (
    !st.isDirectory() ||
    (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))
  )
    throw Error("临时目录权限异常，请检查 " + root);
  return root;
}

async function stamp(file: string) {
  const st = await lstat(file, { bigint: true });
  if (!st.isFile()) throw Error("临时文件已被替换");
  return [st.dev, st.ino, st.size, st.mtimeNs].join(":");
}

type Receipt = {
  folder: string;
  artifact: string;
  stamps: string[];
  task?: string;
};

// Only files created without --output get a receipt. The source manifest,
// input archive, credentials and browser profile are never cleanup targets.
export async function markTemporary(dir: string, artifact: string) {
  const files = [artifact, "original.json"];
  const receipt: Receipt = {
    folder: basename(dir),
    artifact,
    stamps: await Promise.all(files.map((name) => stamp(join(dir, name)))),
  };
  await writeFile(join(dir, marker), JSON.stringify(receipt), {
    flag: "wx",
    mode: 0o600,
  });
}

async function receiptFor(dir: string): Promise<Receipt | undefined> {
  dir = resolve(dir);
  if (dirname(dir) !== root) return;
  temporaryRoot();
  const file = join(dir, marker);
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile())
      return;
    const receipt: Receipt = JSON.parse(await readFile(file, "utf8"));
    if (
      receipt.folder !== basename(dir) ||
      !/^original\.[a-z0-9]+$/.test(receipt.artifact) ||
      receipt.artifact === "original.json"
    )
      return;
    return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

// Remember only the public task identity, so cancel can find its own copy.
export async function bindTemporary(
  dir: string,
  site: string,
  assetId: string,
) {
  const receipt = await receiptFor(dir);
  if (receipt) {
    receipt.task = site + "/" + assetId;
    // Replace the receipt atomically so an interruption cannot truncate it.
    const next = join(dir, marker + "." + randomUUID());
    await writeFile(next, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    try {
      await rename(next, join(dir, marker));
    } catch (error) {
      await unlink(next);
      throw error;
    }
  }
}

export async function cleanTemporary(dir: string, task?: string) {
  const receipt = await receiptFor(dir);
  if (!receipt || (task && receipt.task !== task)) return false;
  const files = [receipt.artifact, "original.json"];
  for (const [i, name] of files.entries()) {
    if ((await stamp(join(dir, name))) !== receipt.stamps[i])
      throw Error("临时文件有改动，已保留供核对：" + dir);
  }
  // Never recursively remove a directory passed via --prepared or clean.
  for (const name of [...files, marker]) await unlink(join(dir, name));
  await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY") throw error;
  });
  return true;
}

export async function cleanCancelled(site: string, assetId: string) {
  const folder = temporaryRoot();
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      (await cleanTemporary(join(folder, entry.name), site + "/" + assetId))
    )
      return true;
  }
  return false;
}
