"""Verify catalog bindings and publish only explicitly approved material."""

import hashlib
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import quote

from sources import digest, download, inspect, layout, read_json


def check_id(value):
    if not re.fullmatch("[a-fA-F0-9-]{8,64}", value):
        raise ValueError("无效的 ID")
    return value


def search(client, text):
    return client.api("meta/works?limit=20&q=" + quote(text, safe=""))


def candidates(client, source):
    work, _ = inspect(source)
    hits = {}
    for key in dict.fromkeys([work.get("catalogNumber"), work["title"]]):
        if key:
            for hit in search(client, key)["items"]:
                hits[hit["id"]] = hit
    return {"source": work, "candidates": list(hits.values()), "next": "bindings"}


def bindings(client, work_id):
    return client.api(f"meta/works/{check_id(work_id)}/bindings")


def catalog_key(value):
    return re.sub(
        r"^([A-Z]+)0+(?=\d+$)",
        r"\1",
        unicodedata.normalize("NFKC", value).strip().upper(),
    )


def target(client, source, kind, work_id, release_id):
    check_id(release_id)
    user = client.api("me")
    if not user["canUpload"]:
        raise ValueError("站点未开放此账号投稿")
    if kind != "audio" and "upload.media" not in user["scope"].split():
        raise ValueError("请申请多媒体投稿权限")
    catalog = bindings(client, work_id)
    work = catalog["work"]
    release = next((r for r in catalog["releases"] if r["id"] == release_id), None)
    if work["id"] != work_id or not release:
        raise ValueError("请复核合并后的作品 ID 和对应发行版")
    provided = source.get("catalogNumber")
    code = release.get("catalogNumber", "")
    if code and provided and catalog_key(code) != catalog_key(provided):
        raise ValueError("发行品番与原档不一致")
    existing = [
        row
        for row in client.api("uploads?workId=" + work_id)["items"]
        if row["releaseId"] == release_id
        and row["mediaType"] == kind
        and row["status"] not in ("failed", "rejected")
    ]
    return (
        work,
        release,
        {
            "site": client.site,
            "user": user,
            "mediaType": kind,
            "sourcePage": source.get("page"),
            "sourceCatalog": provided,
            "source": source["id"],
            "title": source["title"],
            "work": work["title"],
            "workId": work_id,
            "release": release.get("title"),
            "releaseId": release_id,
            "catalog": code,
            "date": release.get("date"),
            "isR18": source.get("nsfw") is not False,
            "existing": existing,
        },
    )


def upload_parts(client, path, plan, init):
    asset_id = check_id(init["assetId"])
    size, parts = init["partSize"], init["totalParts"]
    if (
        type(size) is not int
        or not 0 < size <= 256 * 1024 * 1024
        or parts != (plan["size"] + size - 1) // size
    ):
        raise ValueError("分片参数异常")
    sent = hashlib.sha256()
    with path.open("rb") as inp:
        for n in range(1, parts + 1):
            block = inp.read(size)
            if len(block) != min(size, plan["size"] - (n - 1) * size):
                raise ValueError("原档读取不完整")
            sent.update(block)
            res = client.api(f"uploads/{asset_id}/part/{n}", block, "PUT")
            if res.get("partNumber") != n or not res.get("etag"):
                raise ValueError("分片未确认")
            print(f"{n}/{parts}", file=sys.stderr)
        if inp.read(1) or sent.hexdigest() != plan["sha256"]:
            raise ValueError("上传期间原档发生变化")
    # Never retry finalization or issue a second init after an ambiguous failure.
    asset = client.api(f"uploads/{asset_id}/complete", {})["asset"]
    tracks = sum(f["role"] == "audio" for f in asset.get("files", []))
    if (
        asset["id"] != asset_id
        or any(asset[k] != plan[k] for k in ("workId", "releaseId", "mediaType"))
        or (plan["mediaType"] == "audio" and not tracks)
    ):
        raise ValueError("请人工复核上传结果")
    result = {
        "assetId": asset_id,
        "status": asset["status"],
        "mediaType": asset["mediaType"],
        "workId": asset["workId"],
        "releaseId": asset["releaseId"],
        "url": client.site + "/item/" + asset_id,
    }
    if tracks:
        result["tracks"] = tracks
    return result


def submit(client, directory, work_id, release_id, publish=False):
    root = Path(directory)
    meta = read_json(root / "original.json")
    stored = meta["artifact"]
    source = meta["work"]
    kind, artifact, name, _ = layout(source, meta["files"])
    path = root / artifact
    if (
        stored["name"] != artifact
        or not path.is_file()
        or path.is_symlink()
        or path.stat().st_size != stored["size"]
        or digest(path) != stored["sha256"]
    ):
        raise ValueError("原档或清单校验失败")
    work, release, plan = target(client, source, kind, work_id, release_id)
    plan.update(
        fileName=name,
        files=len(meta["files"]),
        size=stored["size"],
        sha256=stored["sha256"],
    )
    if plan["existing"]:
        return dict(plan, skipped=True, reason="existing")
    if not publish:
        return plan
    init = client.api(
        "uploads/init",
        {
            "workId": work_id,
            "releaseId": release_id,
            "workTitle": work["title"],
            "workSummary": work.get("summary", ""),
            "workCover": work.get("cover", ""),
            "creationForm": work.get("creationForm", ""),
            "releaseTitle": release.get("title", ""),
            "title": source["title"],
            "mediaType": kind,
            "mode": "file",
            "fileName": name,
            "size": stored["size"],
            "isR18": plan["isR18"],
            "tags": [],
        },
    )
    try:
        return upload_parts(client, path, plan, init)
    except BaseException:
        print("请在我的上传中检查", init.get("assetId", ""), file=sys.stderr)
        raise


def run(client, args):
    if args.prepared:
        if args.origin or args.local_root:
            raise ValueError("已整理的原档无需指定来源")
        return submit(client, args.source, args.work_id, args.release_id, args.submit)
    work, files = inspect(args.source)
    # Check before downloading and again immediately before submission.
    _, _, pre = target(client, work, work["mediaType"], args.work_id, args.release_id)
    if pre["existing"]:
        return dict(pre, skipped=True, reason="existing")
    local = download(work, files, args.output, args.origin, args.local_root)
    print("原档已保存", local["dir"], file=sys.stderr)
    result = submit(client, local["dir"], args.work_id, args.release_id, args.submit)
    return dict(result, dir=local["dir"])
