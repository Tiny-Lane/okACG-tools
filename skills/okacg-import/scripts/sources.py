"""Normalize agent-provided manifests and the optional ASMR.ONE adapter."""

import hashlib
import json
import re
import zipfile
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlsplit

from client import HTTP, origin, request_json

MEDIA = {
    "audio": {".zip"},
    "manga": {".zip", ".cbz", ".epub", ".pdf"},
    "novel": {".txt", ".md", ".markdown", ".epub", ".pdf"},
    "video": {".mp4", ".m4v", ".webm"},
}
BUNDLE = {
    "audio": {".wav", ".mp3", ".flac", ".ogg", ".opus", ".aac", ".webm", ".m4a"},
    "manga": {".jpg", ".jpeg", ".png", ".gif", ".avif", ".webp"},
}


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def number(text):
    match = re.fullmatch(
        r"(?:https://(?:www\.)?asmr\.one/work/)?(?:RJ)?0*([0-9]{1,10})/?(?:[?#].*)?",
        text,
        re.IGNORECASE,
    )
    if not match or not int(match[1]):
        raise ValueError("请提供作品来源清单 JSON、ASMR.ONE 作品链接或 RJ 编号")
    return int(match[1])


def safe_path(value):
    if (
        not isinstance(value, str)
        or len(value.encode()) > 2048
        or re.search(r"[:\\\x00-\x1f]", value)
        or any(p in ("", ".", "..") for p in value.split("/"))
    ):
        raise ValueError("文件路径无效")
    return value


def tracks(tree, prefix=""):
    for node in tree:
        name = safe_path(node["title"])
        if "/" in name:
            raise ValueError("曲目路径无效")
        if node["type"] == "folder":
            yield from tracks(node["children"], prefix + name + "/")
            continue
        url = node.get("mediaDownloadUrl")
        if not url or node.get("size") is None:
            raise ValueError("缺少原档下载信息")
        host = urlsplit(origin(url))
        if host.port or not re.search(
            r"(^|\.)(asmr\.one|kiko-play-niptan\.one)$", host.hostname
        ):
            raise ValueError("未知的原档服务")
        yield {
            "path": prefix + name,
            "url": url,
            "size": node["size"],
            "duration": node.get("duration"),
        }


def inspect(source):
    if str(source).lower().endswith(".json"):
        raw = read_json(source)
        # Only allow descriptive fields. Origin grants come from the agent.
        info = raw["work"]
        work = {
            k: info[k]
            for k in (
                "id",
                "page",
                "title",
                "mediaType",
                "catalogNumber",
                "release",
                "nsfw",
            )
            if k in info
        }
        files = raw["files"]
    else:
        uid = number(source)
        base = "https://api.asmr.one/api/"
        raw = request_json(base + f"work/{uid}")
        if raw["id"] != uid or number(raw["source_id"]) != uid:
            raise ValueError("来源编号不一致")
        work = {
            k: raw[k]
            for k in (
                "title",
                "nsfw",
                "release",
                "circle",
                "vas",
                "tags",
            )
            if k in raw
        }
        work.update(
            id=raw["source_id"],
            page=f"https://asmr.one/work/{raw['source_id']}",
            mediaType="audio",
            catalogNumber=raw["source_id"],
        )
        files = list(tracks(request_json(base + f"tracks/{uid}")))
    layout(work, files)
    for f in files:
        if ("url" in f) == ("local" in f):
            raise ValueError("每个原档必须指定 url 或 local 之一")
        if "local" in f:
            safe_path(f["local"])
        else:
            if not work.get("page"):
                raise ValueError("远程来源需要作品页")
            origin(f["url"])
        if "size" in f and (type(f["size"]) is not int or f["size"] < 0):
            raise ValueError("文件大小无效")
        if "sha256" in f and not re.fullmatch("[0-9a-fA-F]{64}", f["sha256"]):
            raise ValueError("sha256 格式错误")
    return work, files


def layout(work, files):
    """Derive the output name again when reading a local manifest."""
    uid = work["id"]
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}", uid) or uid.endswith("."):
        raise ValueError("无效的来源 ID")
    if "page" in work:
        origin(work["page"])
        if urlsplit(work["page"]).query:
            raise ValueError("作品页不能含查询参数")
    for key in ("catalogNumber", "release"):
        if key in work and (not isinstance(work[key], str) or not work[key].strip()):
            raise ValueError(f"无效的 {key}")
    if (
        not isinstance(work["title"], str)
        or not work["title"].strip()
        or len(work["title"]) > 500
    ):
        raise ValueError("作品名为空")
    if "nsfw" in work and not isinstance(work["nsfw"], bool):
        raise ValueError("分级必须为布尔值")
    kind = work["mediaType"]
    if kind not in MEDIA or not 1 <= len(files) <= 10000:
        raise ValueError("媒体类型或文件数量不支持")
    names = [PurePosixPath(safe_path(item["path"])) for item in files]
    if len(set(names)) != len(names):
        raise ValueError("原档包含重复路径")
    extension = names[0].suffix.lower()
    if len(files) == 1 and extension in MEDIA[kind]:
        return kind, "original" + extension, names[0].name, False
    if not any(name.suffix.lower() in BUNDLE.get(kind, ()) for name in names):
        raise ValueError("该媒体类型缺少支持的原档")
    return (
        kind,
        "original.zip",
        uid + ".zip",
        True,
    )


def summary(work, files):
    # Never expose temporary URLs or absolute local paths in agent output.
    return {
        "work": work,
        "files": [
            {
                "path": f["path"],
                "origin": origin(f["url"]) if "url" in f else None,
                "local": "local" in f,
                "size": f.get("size"),
                "duration": f.get("duration"),
            }
            for f in files
        ],
    }


def digest(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def download_url(url):
    # Preserve pre-escaped and signed URL components while encoding Unicode paths.
    parts = urlsplit(url)
    path = quote(parts.path, safe="/%:@!$&'()*+,;=-._~")
    query = quote(parts.query, safe="/?%:@!$&'()*+,;=-._~")
    return origin(url) + path + ("?" + query if query else "")


def stream(item, out):
    src = item.get("local")
    with (
        src.open("rb")
        if src
        else HTTP.open(download_url(item["url"]), timeout=120) as inp
    ):
        if not src and (
            inp.status != 200 or inp.headers.get_content_type() == "text/html"
        ):
            raise ValueError("来源未返回原档")
        expected = item.get("size")
        if not src and expected is None and inp.headers.get("Content-Length"):
            expected = int(inp.headers["Content-Length"])
        count = 0
        sha = hashlib.sha256()
        while block := inp.read(1024 * 1024):
            count += len(block)
            if expected is not None and count > expected:
                raise ValueError("文件超过预期大小")
            sha.update(block)
            out.write(block)
    if (expected is not None and count != expected) or (
        "sha256" in item and sha.hexdigest() != item["sha256"].lower()
    ):
        raise ValueError("原档校验失败")
    return {
        "path": item["path"],
        "size": count,
        "sha256": sha.hexdigest(),
        "duration": item.get("duration"),
    }


def download(work, files, root="downloads", origins=(), local_root=None):
    kind, artifact, filename, bundle = layout(work, files)
    allowed = {origin(url) for url in origins}
    items = [dict(f) for f in files]
    for f in items:
        if "local" in f:
            if not local_root:
                raise ValueError("请指定 --local-root")
            base = Path(local_root).resolve(strict=True)
            path = base / safe_path(f["local"])
            if (
                not path.is_file()
                or path.resolve() != path
                or not path.is_relative_to(base)
            ):
                raise ValueError("仅允许根目录内的普通文件")
            f["local"] = path
        elif origin(f["url"]) not in allowed:
            raise ValueError("请先核准 --origin " + origin(f["url"]))
    prefix = hashlib.sha256(work.get("page", "local").encode()).hexdigest()[:12]
    directory = Path(root) / (prefix + "-" + work["id"])
    directory.mkdir(mode=0o700, parents=True, exist_ok=False)
    temp = directory / (artifact + ".part")
    saved = []
    try:
        if bundle:
            # ZIP_STORE retains exact audio bytes for the server's Range index.
            with zipfile.ZipFile(
                temp, "x", compression=zipfile.ZIP_STORED, allowZip64=True
            ) as z:
                for item in items:
                    with z.open(item["path"], "w", force_zip64=True) as out:
                        saved.append(stream(item, out))
        else:
            with temp.open("xb") as out:
                saved.append(stream(items[0], out))
        size = temp.stat().st_size
        if not size:
            raise ValueError("空文件")
        sha = digest(temp)
        temp.rename(directory / artifact)
        meta = {
            "work": work,
            "files": saved,
            "artifact": {"name": artifact, "size": size, "sha256": sha},
        }
        with (directory / "original.json").open("x", encoding="utf-8") as out:
            json.dump(meta, out, ensure_ascii=False, indent=2)
        return {
            "dir": str(directory),
            "mediaType": kind,
            "artifact": artifact,
            "fileName": filename,
            "size": size,
            "sha256": sha,
        }
    except BaseException:
        temp.unlink(missing_ok=True)
        if not any(directory.iterdir()):
            directory.rmdir()
        raise
