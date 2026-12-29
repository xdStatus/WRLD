"""Account-scoped tag synchronization and conservative local/cloud matching."""
import json
import hashlib
import re
import threading
import time
import uuid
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

def _remote_tags(scope, payload=None):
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

# Tag data is account-scoped and survives WebView/port changes. Pending edits
# remain local while the Worker is offline or has not been deployed yet.
_CACHE_LOCK = threading.RLock()
_RETRY_AFTER = {}
_ID = re.compile(r"^r2_[0-9a-f]{24}$")

def _cache_file(scope):
    from player import CONFIG_DIR
    return CONFIG_DIR / ("song-tags-" + hashlib.sha256(scope.encode()).hexdigest() + ".json")

def _load_cache(path):
    if not path.exists():
        return {"tags": {}, "pending": {}}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not all(isinstance(data.get(k), dict) for k in ("tags", "pending")):
        raise ValueError("The local tag cache is invalid.")
    return data

def _save_cache(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)

def _validated_edits(payload):
    mode = payload.get("mode")
    items = payload.get("items")
    if mode not in ("auto", "auto-refresh", "manual") or not isinstance(items, list) or not 1 <= len(items) <= (1 if mode == "manual" else 20):
        raise ValueError("Invalid tag batch.")
    result = []
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("Invalid song tags.")
        track, labels = item.get("id"), item.get("tags")
        if not isinstance(track, str) or not _ID.fullmatch(track) or not isinstance(labels, list) or len(labels) > 8:
            raise ValueError("Invalid song tags.")
        clean = []
        for label in labels:
            if not isinstance(label, str) or not 1 <= len(label.strip()) <= 32 or any(ord(ch) < 32 for ch in label):
                raise ValueError("Invalid tag.")
            label = label.strip()
            if label.casefold() not in [x.casefold() for x in clean]:
                clean.append(label)
        result.append((track, {"tags": clean, "manual": mode == "manual"}))
    return result

def _pending_mode(row):
    return "manual" if row["manual"] else ("auto-refresh" if row.get("refresh") else "auto")

def _clean_rows(rows):
    return {k: {"tags": v["tags"], "manual": v["manual"]} for k, v in rows.items()}

def clear_generated_cache(scope):
    _record(scope)
    with _CACHE_LOCK:
        path=_cache_file(scope)
        data=_load_cache(path)
        for key in ("tags","pending"):
            data[key]={k:v for k,v in data[key].items() if v.get("manual") is True}
        _record(scope)
        _save_cache(path,data)
        _RETRY_AFTER.pop(scope,None)

def request_tags(scope, payload=None):
    _record(scope)
    with _CACHE_LOCK:
        path = _cache_file(scope)
        data = _load_cache(path)
        if payload is not None:
            for track, row in _validated_edits(payload):
                refresh = payload["mode"] == "auto-refresh"
                previous = data["tags"].get(track)
                if not row["manual"] and previous is not None and (previous["manual"] or not refresh):
                    continue
                data["tags"][track] = row
                data["pending"][track] = {**row, "refresh": refresh}
            if len(data["tags"]) > 5000:
                raise ValueError("Song tag limit exceeded.")
            _record(scope)
            _save_cache(path, data)
        synced = False
        if time.monotonic() >= _RETRY_AFTER.get(scope, 0):
            try:
                remote = _remote_tags(scope).get("tags")
                if not isinstance(remote, dict):
                    raise ValueError("Invalid cloud song tags.")
                # Ordinary auto inserts cannot replace existing tags; reanalysis
                # may replace automatic tags only, never another device's manual edits.
                for track, row in list(data["pending"].items()):
                    if not row["manual"] and track in remote and (remote[track]["manual"] or not row.get("refresh")):
                        del data["pending"][track]
                data["tags"] = {**remote, **_clean_rows(data["pending"])}
                _record(scope)
                _save_cache(path, data)
                uploaded = False
                for mode in ("manual", "auto", "auto-refresh"):
                    batch = [(k, v) for k, v in data["pending"].items() if _pending_mode(v) == mode]
                    step = 1 if mode == "manual" else 20
                    for pos in range(0, len(batch), step):
                        group = batch[pos:pos+step]
                        answer = _remote_tags(scope, {"mode": mode, "items": [{"id": k, "tags": v["tags"]} for k, v in group]})
                        if answer.get("ok") is not True:
                            raise ValueError("Tag sync was not acknowledged.")
                        uploaded = True
                        for k, v in group:
                            remote[k] = {"tags": v["tags"], "manual": v["manual"]}
                            del data["pending"][k]
                        data["tags"] = {**remote, **_clean_rows(data["pending"])}
                        _record(scope)
                        _save_cache(path, data)
                # Refresh to observe server-side insert-if-absent decisions.
                final = _remote_tags(scope).get("tags") if uploaded else remote
                if not isinstance(final, dict):
                    raise ValueError("Invalid cloud song tags.")
                data["tags"] = {**final, **_clean_rows(data["pending"])}
                _record(scope)
                _save_cache(path, data)
                synced = not data["pending"]
                _RETRY_AFTER.pop(scope, None)
            except (ValueError, OSError, json.JSONDecodeError):
                _record(scope)
                _RETRY_AFTER[scope] = time.monotonic() + 30
        return {"tags": data["tags"], "synced": synced, "pending": len(data["pending"]), "ok": True}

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
