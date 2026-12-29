"""Verified, first-use downloads of public music-model weights (not audio)."""
from pathlib import Path
import hashlib
import os
import ssl
import time
import threading
import urllib.request

BASE = "https://essentia.upf.edu/models/"
MODELS = {
    "embed.onnx": ("music-style-classification/discogs-effnet/discogs-effnet-bsdynamic-1.onnx", "a280825b334797cf677939db8cd5762c0392aedd0ca6415dbc1cd083f045e43c", 18027718),
    "aggressive.onnx": ("classification-heads/mood_aggressive/mood_aggressive-discogs-effnet-1.onnx", "de36550b5d1660791ad732ed6de6ebfdc3e65dcf50b928b2578ddf103dbfb400", 514107),
    "happy.onnx": ("classification-heads/mood_happy/mood_happy-discogs-effnet-1.onnx", "0ca322819ef137b4b87e9866bffe7370a630e6f1165184ec106326cef6f81e06", 514097),
    "party.onnx": ("classification-heads/mood_party/mood_party-discogs-effnet-1.onnx", "c50ac2106ec2f209dd04ad48756582df0e3f3512235310d1a4a3fcc453745f04", 514097),
    "relaxed.onnx": ("classification-heads/mood_relaxed/mood_relaxed-discogs-effnet-1.onnx", "8ba6515a1e5943a72b3b475e3a25fc7a2ff04142c3eaa6aa0716fca371efdfff", 514101),
    "theme.onnx": ("classification-heads/mtg_jamendo_moodtheme/mtg_jamendo_moodtheme-discogs-effnet-1.onnx", "7d6270acaa5f4bba4b115a0d6849aca05ed6bd153dcb6d9da4f6ab9f99ef10ff", 2739322),
    "sad.onnx": ("classification-heads/mood_sad/mood_sad-discogs-effnet-1.onnx", "1a50d11c23181bdfdeabc7d6032a2dad829dfc19c3776d2ee57ef1724cb08805", 514093),
}

_lock = threading.Lock()

class ModelError(RuntimeError):
    """A readable error for the local AI model route."""

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

def _open_model(url):
    # A frozen Windows Python may not have a usable CA bundle. Use the same
    # native certificate trust mechanism as the WRLD Cloud connection.
    handlers = [_NoRedirect()]
    if os.name == "nt":
        import truststore
        context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        handlers.append(urllib.request.HTTPSHandler(context=context))
    request = urllib.request.Request(url, headers={
        "User-Agent": "WRLD-Player/2.0",
        "Accept": "application/octet-stream",
        "Accept-Encoding": "identity",
    })
    return urllib.request.build_opener(*handlers).open(request, timeout=60)

def _valid(path, size, sha):
    if not path.is_file() or path.stat().st_size != size:
        return False
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest() == sha

def verified_model(cache: Path, name: str, packaged: Path | None = None) -> Path:
    relative, expected_hash, expected_size = MODELS[name]
    with _lock:
        # The release contains all pinned models. Never contact the provider
        # when a valid packaged copy exists (even if the cache is missing).
        if packaged is not None:
            bundled = packaged / name
            if _valid(bundled, expected_size, expected_hash):
                return bundled
        cache.mkdir(parents=True, exist_ok=True)
        target = cache / name
        if _valid(target, expected_size, expected_hash):
            return target
        temp = target.with_suffix(".part")
        urls = [BASE + relative]
        if name == "embed.onnx":
            urls.append(BASE + "feature-extractors/discogs-effnet/discogs-effnet-bsdynamic-1.onnx")
        last = None
        for attempt in range(3):
            url = urls[attempt % len(urls)]
            try:
                digest = hashlib.sha256()
                count = 0
                # Fixed provider routes. No song IDs, accounts or audio.
                with _open_model(url) as response, temp.open("wb") as out:
                    while True:
                        chunk = response.read(256 * 1024)
                        if not chunk:
                            break
                        count += len(chunk)
                        if count > expected_size:
                            raise ValueError("model download exceeded expected size")
                        digest.update(chunk)
                        out.write(chunk)
                if count != expected_size or digest.hexdigest() != expected_hash:
                    raise ValueError("model checksum or size mismatch")
                os.replace(temp, target)
                return target
            except Exception as exc:
                last = exc
                if attempt < 2:
                    time.sleep(1 + attempt)
            finally:
                temp.unlink(missing_ok=True)
        raise ModelError(f"{name}: {type(last).__name__}: {last}") from last
