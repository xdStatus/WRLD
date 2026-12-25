"""Personal WRLD Cloud client for the fixed, private Cloudflare Worker.

Credential is encrypted under the current Windows user account using DPAPI.
Neither the token nor its bearer Authorization header is exposed to the WebView.
"""
from __future__ import annotations

import base64
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
from datetime import datetime
import re
import ssl
import socket
import threading
import time
import uuid
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler, HTTPSHandler

from player import CONFIG_DIR

WORKER_ORIGIN = "https://wrld-cloud.zaavangonzaless.workers.dev"
SECRET_PATH = CONFIG_DIR / "cloud_token.bin"
REMOTE_LIMIT = 5_000_000
_lock = threading.RLock()
_remote_tracks = {}

class CloudError(Exception):
    pass


def _connection_error(exc: BaseException) -> CloudError:
    """Explain connection failures without exposing URLs, headers, or credentials."""
    reason = exc.reason if isinstance(exc, URLError) else exc
    if isinstance(reason, ssl.SSLCertVerificationError):
        return CloudError("WRLD Cloud TLS certificate verification failed (Windows/Python trust store).")
    if isinstance(reason, ssl.SSLError):
        return CloudError("WRLD Cloud TLS handshake failed.")
    if isinstance(reason, (socket.timeout, TimeoutError)):
        return CloudError("WRLD Cloud connection timed out.")
    if isinstance(reason, socket.gaierror):
        return CloudError("WRLD Cloud DNS lookup failed.")
    if isinstance(reason, ConnectionRefusedError):
        return CloudError("WRLD Cloud connection was refused.")
    if isinstance(reason, ConnectionResetError):
        return CloudError("WRLD Cloud connection was reset.")
    if isinstance(reason, OSError):
        return CloudError("WRLD Cloud connection failed (" + type(reason).__name__ + ", Windows error " + str(getattr(reason, "winerror", None) or getattr(reason, "errno", "unknown")) + ").")
    return CloudError("WRLD Cloud connection failed (" + type(reason).__name__ + ").")

class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD),
                ("pbData", ctypes.POINTER(ctypes.c_ubyte))]


def _crypt(data: bytes, decrypt: bool) -> bytes:
    if os.name != "nt":
        raise CloudError("Cloud credential storage is available in the Windows app.")
    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    src = ctypes.create_string_buffer(data)
    inp = DATA_BLOB(len(data), ctypes.cast(src, ctypes.POINTER(ctypes.c_ubyte)))
    out = DATA_BLOB()
    function = crypt32.CryptUnprotectData if decrypt else crypt32.CryptProtectData
    function.restype = wintypes.BOOL
    if decrypt:
        ok = function(ctypes.byref(inp), None, None, None, None, 0x1, ctypes.byref(out))
    else:
        ok = function(ctypes.byref(inp), None, None, None, None, 0x1, ctypes.byref(out))
    if not ok:
        raise CloudError("Could not unlock the Windows-protected cloud access key.")
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(ctypes.cast(out.pbData, ctypes.c_void_p))


def _save_record(record):
    ciphertext=_crypt(json.dumps(record,separators=(",",":")).encode("utf-8"),False)
    CONFIG_DIR.mkdir(parents=True,exist_ok=True)
    temp=SECRET_PATH.with_name("cloud_token."+uuid.uuid4().hex+".tmp")
    try:
        temp.write_bytes(base64.b64encode(ciphertext))
        temp.replace(SECRET_PATH)
    finally: temp.unlink(missing_ok=True)

def _read_record():
    try:
        value=_crypt(base64.b64decode(SECRET_PATH.read_bytes()),True).decode("utf-8")
        if value.startswith("{"): return json.loads(value)
        return {"token":value}
    except FileNotFoundError: return {}

def set_token(token: str) -> dict:
    token=str(token or "").strip()
    if not 32<=len(token)<=512 or not re.fullmatch(r"[A-Za-z0-9_-]+",token):
        raise CloudError("Invalid cloud credential.")
    with _lock:
        _save_record({"token":token})
        _remote_tracks.clear()
    return cloud_status()

def _read_token():
    record=_read_record()
    if record.get("expires",float("inf"))<=time.time(): return ""
    return record.get("token","")

def google_playback_scope(record):
    token = record.get("token", "")
    profile = record.get("profile") or {}
    email = str(profile.get("email", "")).strip().lower()
    if not re.fullmatch(r"gacct_[a-f0-9]{64}", token) or not email or record.get("expires",float("inf")) <= time.time():
        return ""
    return hashlib.sha256(("google:" + email).encode()).hexdigest()

def cloud_status():
    try: record=_read_record()
    except (CloudError,ValueError,OSError): record={}
    token=record.get("token","") if record.get("expires",float("inf"))>time.time() else ""
    return {"url":WORKER_ORIGIN,"configured":bool(token),"profile":record.get("profile") if token else None,
            "legacy":bool(token and not record.get("profile")), "playbackScope":google_playback_scope(record)}

def _auth_json(path, data, token=""):
    if path not in ("/api/auth/google/challenge","/api/auth/google/signin","/api/auth/google/logout"):
        raise CloudError("Invalid authentication endpoint.")
    headers={"Content-Type":"application/json","Accept":"application/json","User-Agent":"WRLD-Windows"}
    if token: headers["Authorization"]="Bearer "+token
    try:
        with _https_opener.open(Request(WORKER_ORIGIN+path,json.dumps(data).encode(),headers,method="POST"),timeout=30) as response:
            raw=response.read(32769)
            if len(raw)>32768: raise CloudError("Invalid authentication response.")
            return json.loads(raw)
    except HTTPError as exc:
        try: message=json.loads(exc.read(8192)).get("error")
        except Exception: message=None
        raise CloudError(str(message or "Cloud sign-in rejected (HTTP "+str(exc.code)+").")) from None
    except (URLError,TimeoutError,OSError) as exc: raise _connection_error(exc) from None

def google_challenge():
    data=_auth_json("/api/auth/google/challenge",{})
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}\.apps\.googleusercontent\.com",str(data.get("clientId",""))) or not re.fullmatch(r"[a-f0-9]{64}",str(data.get("nonce",""))):
        raise CloudError("Invalid Google sign-in challenge.")
    return data

def google_signin(id_token,nonce,legacy_token=""):
    data=_auth_json("/api/auth/google/signin",{"idToken":id_token,"nonce":nonce},legacy_token)
    token=data.get("token","")
    if not re.fullmatch(r"gacct_[a-f0-9]{64}",str(token)) or not isinstance(data.get("email"),str):
        raise CloudError("Invalid cloud session.")
    with _lock:
        _save_record({"token":token,"profile":{"name":str(data.get("name","")),"email":data["email"],"role":data.get("role","guest")},
                      "expires":time.time()+180*86400})
        _remote_tracks.clear()
    return cloud_status()

def sign_out():
    with _lock:
        token=_read_token()
        SECRET_PATH.unlink(missing_ok=True)
        _remote_tracks.clear()
    if token.startswith("gacct_"):
        try: _auth_json("/api/auth/google/logout",{},token)
        except CloudError: pass



class _BlockRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _make_https_opener():
    # Windows verifies Cloudflare's chain against the Windows certificate
    # store, including trusted intermediates, rather than a frozen bundle.
    # Keep hostname verification and redirect blocking enabled.
    if os.name == "nt":
        import truststore
        tls_context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        return build_opener(_BlockRedirects, HTTPSHandler(context=tls_context))
    return build_opener(_BlockRedirects)


_https_opener = _make_https_opener()


def _authorized_request(path: str, *, range_header: str = "", method: str = "GET", token: str | None = None):
    # Routes must come from our validated Worker API, not arbitrary HTTPS URLs.
    if not (path == "/api/tracks" or path.startswith("/api/stream/")):
        raise CloudError("Invalid cloud endpoint.")
    token = _read_token() if token is None else token
    if not token:
        raise CloudError("Sign in with Google to connect to WRLD Cloud.")
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json",
               "User-Agent": "WRLD-Player/1.8.11"}
    if range_header:
        headers["Range"] = range_header
    request = Request(WORKER_ORIGIN + path, headers=headers, method=method)
    response = _https_opener.open(request, timeout=25)
    # The token may never be forwarded to a redirect host.
    if urlsplit(response.geturl()).netloc != urlsplit(WORKER_ORIGIN).netloc:
        response.close()
        raise CloudError("Unexpected cloud redirect.")
    return response


def list_tracks() -> dict:
    token=_read_token()
    try:
        with _authorized_request("/api/tracks",token=token) as response:
            if response.headers.get("Content-Length") and int(response.headers["Content-Length"]) > REMOTE_LIMIT:
                raise CloudError("Cloud library response is too large.")
            raw = response.read(REMOTE_LIMIT + 1)
            if len(raw) > REMOTE_LIMIT:
                raise CloudError("Cloud library response is too large.")
            payload = json.loads(raw)
    except HTTPError as exc:
        raise CloudError("Access key rejected (401)." if exc.code == 401 else "Worker returned HTTP " + str(exc.code)) from None
    except (URLError, TimeoutError, OSError) as exc:
        raise _connection_error(exc) from None
    if not isinstance(payload, dict) or not isinstance(payload.get("tracks"), list):
        raise CloudError("Invalid cloud library response.")
    songs, lookup = [], {}
    for track in payload["tracks"][:20000]:
        if not isinstance(track, dict):
            continue
        key, path = track.get("id"), track.get("streamPath")
        if not isinstance(key, str) or not (0 < len(key) <= 2048) or not isinstance(path, str):
            continue
        if not path.startswith("/api/stream/") or len(path) > 4096 or any(c in path for c in "?#"):
            continue
        identifier = "r2_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        title = str(track.get("title") or Path(key).stem)[:300]
        artist = str(track.get("artist") or "Juice WRLD")[:200]
        ext = Path(key).suffix.lower()
        raw_ms = track.get("durationMs")
        raw_duration = raw_ms / 1000 if isinstance(raw_ms, (int, float)) and not isinstance(raw_ms, bool) and 0 < raw_ms < 86400000 else track.get("duration")
        duration = raw_duration if isinstance(raw_duration, (int, float)) and not isinstance(raw_duration, bool) and 0 < raw_duration < 86400 else 0
        try: modified=datetime.fromisoformat(str(track.get("modified","")).replace("Z","+00:00")).timestamp()
        except (ValueError,OverflowError,OSError): modified=0
        song = {"id": identifier, "title": title, "artist": artist,
                "album": "WRLD Cloud", "duration": duration, "bytes": int(track.get("size") or 0),
                "format": ext.lstrip(".").upper(), "relative": key,
                "modified": modified}
        songs.append(song)
        lookup[identifier] = {"path":path,"size":song["bytes"],"revision":str(track.get("revision") or ""),"format":ext}
    with _lock:
        if token!=_read_token(): raise CloudError("Cloud account changed.")
        _remote_tracks.clear()
        _remote_tracks.update(lookup)
    return {"folder": "WRLD Cloud · Cloudflare R2", "folder_exists": True,
            "count": len(songs), "tracks": songs}


def open_stream(identifier: str, range_header: str = "", method: str = "GET"):
    if not re.fullmatch(r"r2_[0-9a-f]{24}", identifier):
        raise CloudError("Invalid cloud song.")
    with _lock:
        item = _remote_tracks.get(identifier)
        path = item["path"] if item else None
    if not path:
        raise CloudError("Cloud song not found. Refresh the library.")
    try:
        return _authorized_request(path, range_header=range_header, method=method)
    except HTTPError as exc:
        raise CloudError("Cloud Worker returned HTTP " + str(exc.code)) from None
    except (URLError, TimeoutError, OSError):
        raise CloudError("Cloud streaming connection failed.") from None

from desktop_stream import BlockCache, BLOCK
_stream_cache=BlockCache(CONFIG_DIR/"cloud-audio-cache")
_prefetch_lock=threading.Lock()
_prefetch_pending=None
_prefetch_running=False

def stream_snapshot(identifier):
    with _lock:
        token=_read_token()
        item=_remote_tracks.get(identifier)
    if not token or not item or item["size"]<=0: raise CloudError("Cloud song unavailable. Sign in or refresh the library.")
    return token,item

def read_block(token,item,offset):
    return _stream_cache.read(
        token,item,offset,
        lambda start,end:_authorized_request(item["path"],range_header=f"bytes={start}-{end}",token=token),
        lambda:token==_read_token())

def prefetch_tracks(ids):
    global _prefetch_pending,_prefetch_running
    if not isinstance(ids,list): return
    with _prefetch_lock:
        _prefetch_pending=[x for x in ids[:2] if isinstance(x,str) and re.fullmatch(r"r2_[0-9a-f]{24}",x)]
        if _prefetch_running:return
        _prefetch_running=True
    def worker():
        global _prefetch_pending,_prefetch_running
        while True:
            with _prefetch_lock:
                ids=_prefetch_pending;_prefetch_pending=None
                if ids is None:
                    _prefetch_running=False
                    return
            for identifier in ids:
                try:
                    token,item=stream_snapshot(identifier)
                    read_block(token,item,0)
                except Exception: pass
    threading.Thread(target=worker,daemon=True,name="WRLD-prefetch").start()
