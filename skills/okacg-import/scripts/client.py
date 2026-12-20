"""Device authorization and origin-bound requests. No third-party dependencies."""

import hashlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    # Credentials and file bodies must not follow a redirect to a different origin.
    def redirect_request(self, *args, **kwargs):
        return None


HTTP = build_opener(NoRedirect)


class ApiError(RuntimeError):
    def __init__(self, status, code):
        super().__init__(f"HTTP {status} {code}")
        self.status = status
        self.code = code


def origin(value, *, site=False):
    u = urlsplit(value)
    local = site and u.hostname in ("127.0.0.1", "localhost", "::1")
    if (
        not u.hostname
        or u.username is not None
        or u.password is not None
        or u.fragment
        or "\\" in value
        or any(ord(c) < 32 for c in value)
        or not (u.scheme == "https" or local and u.scheme == "http")
    ):
        raise ValueError("需要不含账号密码的 HTTPS 地址")
    if site and (u.path not in ("", "/") or u.query):
        raise ValueError("OKACG_URL 只能指定站点根地址")
    host = u.hostname.encode("idna").decode("ascii")
    if ":" in host:
        host = f"[{host}]"
    if u.port is not None and u.port != (443 if u.scheme == "https" else 80):
        host += f":{u.port}"
    return f"{u.scheme}://{host}"


def request_json(url, data=None, *, token=None, method=None, form=False):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if form:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        body = urlencode(data).encode()
    elif isinstance(data, bytes):
        headers["Content-Type"] = "application/octet-stream"
        body = data
    elif data is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(data, ensure_ascii=False).encode()
    else:
        body = None
    req = Request(url, data=body, headers=headers, method=method)
    try:
        with HTTP.open(req, timeout=600 if token else 30) as response:
            return json.load(response)
    except HTTPError as error:
        with error:
            try:
                code = json.loads(error.read(65536)).get("error", "")
            except (ValueError, AttributeError):
                code = ""
            raise ApiError(error.code, code) from None


class Client:
    def __init__(self, site=None):
        self.site = origin(
            site or os.getenv("OKACG_URL") or "https://test.okacg.cc", site=True
        )
        self.base = self.site + "/api/v1/"
        # Keep each site's device grant separate, outside the skill and work area.
        key = hashlib.sha256(self.site.encode()).hexdigest()
        self.key = Path.home() / ".okacg-import" / key / "access"

    def _token(self):
        try:
            return self.key.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            raise ValueError("请先授权登录") from None

    def api(self, path, data=None, method=None):
        return request_json(
            self.base + "tools/" + path, data, token=self._token(), method=method
        )

    def _oauth(self, path, **fields):
        return request_json(
            self.base + "oauth/" + path,
            {"client_id": "okacg-tools", **fields},
            form=True,
        )

    def logout(self):
        self._oauth("revoke", token=self._token())
        self.key.unlink()
        return {"revoked": True}

    def login(self, edit=False, media=False):
        scope = (
            "meta.read upload"
            + (" upload.media" if media else "")
            + (" meta.write" if edit else "")
        )
        device = self._oauth("device", scope=scope)
        if device["verification_uri"] != self.site + "/device":
            raise ValueError("设备授权地址不匹配")
        print(
            "请本人访问",
            device["verification_uri"],
            "核对权限并输入",
            device["user_code"],
            file=sys.stderr,
            flush=True,
        )
        deadline = time.monotonic() + device["expires_in"]
        interval = device["interval"]
        while time.monotonic() < deadline:
            time.sleep(interval)
            try:
                answer = self._oauth(
                    "token",
                    device_code=device["device_code"],
                    grant_type="urn:ietf:params:oauth:grant-type:device_code",
                )
            except ApiError as err:
                if err.code == "slow_down":
                    interval += 5
                    continue
                if err.code == "authorization_pending":
                    continue
                raise
            if answer["scope"] != scope or not answer["access_token"]:
                raise ValueError("授权范围不匹配")
            self.key.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # Write privately first. Never expose the token to stdout or a child process.
            with tempfile.NamedTemporaryFile(dir=self.key.parent, delete=False) as tmp:
                tmp.write(answer["access_token"].encode())
            try:
                if self.key.exists():
                    self._oauth("revoke", token=self._token())
                os.replace(tmp.name, self.key)
            finally:
                Path(tmp.name).unlink(missing_ok=True)
            return {
                "site": self.site,
                "scope": scope,
                "expiresIn": answer["expires_in"],
            }
        raise ValueError("授权超时")

    def status(self, *, edit=False, media=False):
        state = {"site": self.site, "ready": False, "next": ["connect"]}
        if not self.key.exists():
            return dict(state, okacg="login_required")
        try:
            info = self.api("authorization")
        except ApiError as err:
            if err.status != 401:
                raise
            return dict(state, okacg="expired")
        actions = []
        required = {"meta.read", "upload"}
        if media:
            required.add("upload.media")
        if edit:
            required.add("meta.write")
        if not required.issubset(info["scope"].split()):
            actions.append("connect")
        elif edit and info["metaEdit"] == "unavailable":
            actions.append("check_metafusion_service")
        elif edit and info["metaEdit"] != "ready":
            actions.append(self.site + "/settings?tab=meta")
        if not info["canUpload"]:
            actions.append("uploads_disabled")
        fields = {
            k: info[k] for k in ("username", "role", "scope", "canUpload", "metaEdit")
        }
        return dict(
            fields, site=self.site, okacg="authorized", ready=not actions, next=actions
        )
