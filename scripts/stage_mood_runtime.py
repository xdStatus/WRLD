"""Stage only the pinned ONNX Runtime Web WASM assets needed by the mood worker."""
from pathlib import Path
import sys
import tarfile
archive, dest = Path(sys.argv[1]), Path(sys.argv[2])
dest.mkdir(parents=True, exist_ok=True)
files = ("ort.wasm.min.mjs", "ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm")
with tarfile.open(archive) as tar:
    for name in files:
        with tar.extractfile("package/dist/" + name) as source:
            (dest / name).write_bytes(source.read())
