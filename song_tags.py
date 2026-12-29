"""Account-scoped tag synchronization and conservative local/cloud matching."""
import json
from pathlib import PurePosixPath
from urllib.request import Request
from urllib.error import HTTPError, URLError
from cloud_backend import _read_record, google_playback_scope, _https_opener, WORKER_ORIGIN

MAX_RESPONSE = 2_000_000

def _record(scope):
    record = _read_record()
    if not scope or scope != google_playback_scope(record):
        raise ValueError("Google account changed or is not signed in.")
    return record

def request_tags(scope, payload=None):
    record = _record(scope)
    url = WORKER_ORIGIN + "/api/tags"
    data = json.dumps(payload, separators=(",", ":")).encode("utf-8") if payload is not None else None
    if data is not None and len(data) > 48000:
        raise ValueError("Tag request is too large.")
    req = Request(url, data=data, method="POST" if data is not None else "GET",
                  headers={"Authorization": "Bearer " + record["token"], "Accept": "application/json",
                           **({"Content-Type":"application/json"} if data is not None else {})})
    try:
        with _https_opener.open(req, timeout=15) as response:
            if response.geturl() != url:
                raise ValueError("Unexpected tag sync redirect.")
            raw = response.read(MAX_RESPONSE + 1)
    except HTTPError as exc:
        raise ValueError(f"Tag sync unavailable (HTTP {exc.code}).") from None
    except (URLError, TimeoutError, OSError) as exc:
        raise ValueError("Could not reach tag sync.") from exc
    _record(scope)
    if len(raw) > MAX_RESPONSE:
        raise ValueError("Tag response too large.")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("Invalid tag response.")
    return result

def match_local_tracks(local, cloud):
    """Never match by title alone. Require unique filename plus exact byte size."""
    def key(item):
        name = PurePosixPath(str(item.get("relative", "")).replace("\\", "/")).name.casefold()
        size = item.get("bytes")
        return (name, size) if name and type(size) is int and size > 0 else None
    def group(items):
        result = {}
        for item in items:
            k = key(item)
            if k is not None:
                result.setdefault(k, []).append(item)
        return result
    left, right = group(local), group(cloud)
    pairs = []
    for k, matches in right.items():
        if len(matches) == 1 and len(left.get(k, [])) == 1:
            a, b = left[k][0], matches[0]
            pairs.append({"localId": a["id"], "cloudId": b["id"], "bytes": a["bytes"]})
    return {"items": pairs, "total": len(cloud), "unmatched": len(cloud) - len(pairs)}

def scan_plan(scope):
    _record(scope)
    from desktop_setup import get_setup
    if not get_setup()["localEnabled"]:
        raise ValueError("Enable the local player in Settings to analyze your local music folder.")
    from player import rebuild, public_tracks
    from cloud_backend import list_tracks
    rebuild()
    pairs = match_local_tracks(public_tracks()["tracks"], list_tracks()["tracks"])
    _record(scope)
    return pairs
