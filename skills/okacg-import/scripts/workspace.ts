import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

// A process always has a cwd, including in chats without a workspace. Only
// infer a workspace from a project marker, never from the skill installation.
function projectRoot(cwd: string) {
  const fromSkill = relative(resolve(import.meta.dirname, ".."), cwd);
  if (!isAbsolute(fromSkill) && !fromSkill.startsWith("..")) return;
  for (
    let dir = cwd;
    dir !== homedir() && dir !== dirname(dir);
    dir = dirname(dir)
  ) {
    if (existsSync(join(dir, ".git")) || existsSync(join(dir, ".vscode")))
      return dir;
  }
}

export function outputRoot(options: {
  output?: string;
  workspace?: string;
  temporary?: boolean;
}) {
  const { output, workspace, temporary } = options;
  if (temporary && (output !== undefined || workspace !== undefined))
    throw Error("--temporary 不能与 --workspace 或 --output 同时使用");
  if (temporary) return undefined;
  if (output !== undefined) {
    if (!output.trim()) throw Error("--output 需要有效目录");
    return resolve(output);
  }
  // Agents pass their active workspace explicitly, including ordinary folders
  // with no .git marker. A standalone CLI can also discover a nested checkout.
  const explicit = workspace ?? process.env.OKACG_WORKSPACE;
  const selected =
    explicit === undefined ? projectRoot(process.cwd()) : explicit;
  if (selected === undefined) return undefined;
  if (
    !selected.trim() ||
    !statSync(resolve(selected), { throwIfNoEntry: false })?.isDirectory()
  )
    throw Error("工作区目录不存在，请核对 --workspace 或 OKACG_WORKSPACE");
  return resolve(selected, "downloads");
}
