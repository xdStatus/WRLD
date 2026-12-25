"""WRLD Cloud collections synchronization transport.

The caller must provide the existing securely stored access key. This module
never persists credentials, never silently overwrites conflicts, and is inert
unless the app explicitly selects its cloud library.
"""
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request
from cloud_backend import _read_token, _https_opener, WORKER_ORIGIN

SYNC_URL = WORKER_ORIGIN + "/api/sync"
MAX_RESPONSE = 2_000_000
# Same established WRLD identity for both collections and playback requests.
WRLD_USER_AGENT = "WRLD-Player/1.8.38"


class CloudSyncError(Exception):
    pass


class CloudSyncConflict(CloudSyncError):
    def __init__(self, snapshot):
        super().__init__("Cloud collections changed on another device")
        self.snapshot = snapshot


def _request(method, access_key, body=None):
    if not access_key:
        raise CloudSyncError("WRLD Cloud access key is missing")
    data = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else None
    if data is not None and len(data) > MAX_RESPONSE:
        raise CloudSyncError("Sync payload is too large")
    request = Request(
        SYNC_URL,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + access_key,
            "Accept": "application/json",
            "User-Agent": WRLD_USER_AGENT,
            **({"Content-Type": "application/json"} if data is not None else {}),
        },
    )
    try:
        with _https_opener.open(request, timeout=15) as response:
            if response.geturl() != SYNC_URL:
                raise CloudSyncError("Unexpected cloud sync redirect")
            status = response.status
            raw = response.read(MAX_RESPONSE + 1)
    except HTTPError as exc:
        status = exc.code
        if status == 401:
            raise CloudSyncError("WRLD Cloud access key rejected") from None
        if status != 409:
            if status == 403:
                raise CloudSyncError("WRLD Cloud rejected the sync request (HTTP 403). Check Cloudflare security events for /api/sync.") from None
            raise CloudSyncError(f"Cloud sync unavailable (HTTP {status})") from None
        raw = exc.read(MAX_RESPONSE + 1)
    except (URLError, TimeoutError) as exc:
        raise CloudSyncError("Could not reach WRLD Cloud") from exc
    if len(raw) > MAX_RESPONSE:
        raise CloudSyncError("Cloud sync response is too large")
    try:
        result = json.loads(raw)
        revision = result["revision"]
        payload = result["data"]
        if type(revision) is not int or revision < 0 or not isinstance(payload, dict):
            raise ValueError("Invalid cloud sync snapshot")
    except (ValueError, KeyError, TypeError) as exc:
        raise CloudSyncError("Invalid cloud sync response") from exc
    snapshot = {"revision": revision, "data": payload}
    if status == 409:
        raise CloudSyncConflict(snapshot)
    return snapshot


def fetch(access_key):
    return _request("GET", access_key)


def save(access_key, revision, collections):
    if type(revision) is not int or revision < 0:
        raise ValueError("Invalid sync revision")
    if not isinstance(collections, dict):
        raise ValueError("Collections must be a dictionary")
    return _request("PUT", access_key, {"revision": revision, "data": collections})

def fetch_saved(token=None):
    """Fetch with the existing DPAPI-protected cloud key."""
    return fetch(_read_token() if token is None else token)


def save_saved(revision, collections, token=None):
    return save(_read_token() if token is None else token, revision, collections)


def playback_request(scope, payload=None, month=""):
    """Only the verified Google profile captured at request creation may sync.
    The browser never sees a bearer token or can choose a remote endpoint."""
    import re
    from cloud_backend import _read_record, google_playback_scope
    record = _read_record()
    if not scope or scope != google_playback_scope(record):
        raise CloudSyncError("Sign in with Google to sync playback")
    token = record["token"]
    if month and not re.fullmatch(r"20[0-9]{2}-(0[1-9]|1[0-2])", month):
        raise CloudSyncError("Invalid statistics month")
    url = WORKER_ORIGIN + "/api/playback-sync" + ("?month=" + month if month else "")
    data = json.dumps(payload, separators=(",", ":")).encode() if payload is not None else None
    if data is not None and len(data) > 1_500_000:
        raise CloudSyncError("Playback snapshot too large")
    req = Request(url, data=data, method="POST" if data is not None else "GET",
                  headers={"Authorization": "Bearer " + token, "Accept": "application/json",
                           "User-Agent": WRLD_USER_AGENT,
                           **({"Content-Type": "application/json"} if data is not None else {})})
    try:
        with _https_opener.open(req, timeout=12) as response:
            if response.geturl() != url: raise CloudSyncError("Unexpected playback sync redirect")
            raw = response.read(1_500_001)
    except HTTPError as exc:
        if exc.code != 409: raise CloudSyncError(f"Playback sync unavailable (HTTP {exc.code})") from None
        raw = exc.read(1_500_001)
    except (URLError, TimeoutError, OSError) as exc:
        raise CloudSyncError("Playback sync unavailable (connection)") from exc
    if len(raw) > 1_500_000: raise CloudSyncError("Playback sync response too large")
    if google_playback_scope(_read_record()) != scope:
        raise CloudSyncError("Cloud account changed")
    try:
        result = json.loads(raw)
        if not isinstance(result, dict): raise ValueError("Expected object")
        return result
    except (ValueError, TypeError) as exc:
        raise CloudSyncError("Invalid playback sync response") from exc
