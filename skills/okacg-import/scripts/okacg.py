"""Agent entry point for okACG. JSON on stdout, prompts/progress on stderr."""

import argparse
import json
import sys
from http.client import HTTPException
from urllib.error import HTTPError

import submission as jobs
from client import Client
from sources import download, inspect, read_json, summary


def arguments():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    commands = parser.add_subparsers(dest="command", required=True)

    def command(name, *required):
        p = commands.add_parser(name, allow_abbrev=False)
        for field in required:
            p.add_argument(field)
        return p

    command("logout")
    auth = command("auth")
    auth.add_argument("--connect", action="store_true")
    auth.add_argument("--edit", action="store_true")
    auth.add_argument("--media", action="store_true")
    command("inspect", "source")
    command("candidates", "source")
    command("search", "text")
    command("bindings", "work_id")
    command("tracks", "medium_id")
    edit = command("edit")
    edit.add_argument("kind", choices=["work", "patch", "release", "medium", "track"])
    edit.add_argument("data")
    edit.add_argument("--work-id")
    edit.add_argument("--apply", action="store_true", required=True)
    run = command("run", "source", "work_id", "release_id")
    run.add_argument("--submit", action="store_true")
    run.add_argument("--prepared", action="store_true")
    for p in (run, command("prepare", "source")):
        p.add_argument("--output", default="downloads")
        p.add_argument("--origin", action="append", default=[])
        p.add_argument("--local-root")
    return parser.parse_args()


def main(args):
    cmd = args.command
    if cmd == "inspect":
        return summary(*inspect(args.source)), 0
    if cmd == "prepare":
        return download(
            *inspect(args.source), args.output, args.origin, args.local_root
        ), 0
    client = Client()
    if cmd == "auth":
        state = client.status(edit=args.edit, media=args.media)
        if args.connect and "connect" in state["next"]:
            client.login(edit=args.edit, media=args.media)
            state = client.status(edit=args.edit, media=args.media)
        return state, 0 if state["ready"] else 3
    if cmd == "logout":
        return client.logout(), 0
    if cmd == "run":
        return jobs.run(client, args), 0
    if cmd == "candidates":
        return jobs.candidates(client, args.source), 0
    if cmd == "search":
        return jobs.search(client, args.text), 0
    if cmd == "bindings":
        return jobs.bindings(client, args.work_id), 0
    if cmd == "tracks":
        return client.api(
            "meta/mediums/" + jobs.check_id(args.medium_id) + "/tracks"
        ), 0
    if cmd == "edit":
        state = client.status(edit=True)
        if not state["ready"]:
            return state, 3
        patch = args.kind == "patch"
        if patch != bool(args.work_id):
            raise ValueError("仅 patch 需要作品 ID")
        path = "work/" + jobs.check_id(args.work_id) if patch else args.kind
        data = read_json(args.data)
        if not isinstance(data, dict):
            raise ValueError("编辑内容应为 JSON 对象")
        result = client.api("meta/edit/" + path, data, "PATCH" if patch else "POST")
        return result, 0 if result.get("applied") is True else 2
    raise ValueError("未知操作")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        result, code = main(arguments())
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(code)
    except KeyboardInterrupt:
        print("操作已中断。若已开始上传，请先核对投稿记录。", file=sys.stderr)
        sys.exit(130)
    except HTTPError as exc:
        sys.exit(f"原档下载失败 HTTP {exc.code}")
    except (OSError, HTTPException) as exc:
        # A network error may contain a signed source URL. Keep that out of logs.
        sys.exit(f"访问失败，请检查网络或本地文件 ({type(exc).__name__})")
    except (ValueError, TypeError, KeyError, AttributeError, RuntimeError) as exc:
        sys.exit(str(exc))
