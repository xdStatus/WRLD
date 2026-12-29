"""Verified, first-use downloads of public music-model weights (not audio)."""
from pathlib import Path
import hashlib
import os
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

def verified_model(cache: Path, name: str) -> Path:
    relative, expected_hash, expected_size = MODELS[name]
    with _lock:
        cache.mkdir(parents=True, exist_ok=True)
        target = cache / name
        if target.is_file() and target.stat().st_size == expected_size:
            if hashlib.sha256(target.read_bytes()).hexdigest() == expected_hash:
                return target
        temp = target.with_suffix(".part")
        try:
            digest = hashlib.sha256()
            count = 0
            # Fixed allowlisted provider URL; no song IDs, user details or audio.
            with urllib.request.urlopen(BASE + relative, timeout=45) as response, temp.open("wb") as out:
                while True:
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        break
                    count += len(chunk)
                    if count > expected_size:
                        raise ValueError("Model download too large")
                    digest.update(chunk)
                    out.write(chunk)
            if count != expected_size or digest.hexdigest() != expected_hash:
                raise ValueError("Model checksum mismatch")
            os.replace(temp, target)
            return target
        finally:
            temp.unlink(missing_ok=True)
