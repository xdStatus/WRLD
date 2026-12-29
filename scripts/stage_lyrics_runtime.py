"""Bundle pinned MIT-licensed Whisper runtime and English speech model."""
import hashlib
from pathlib import Path
import urllib.request
import zipfile
import tempfile

ROOT=Path(__file__).resolve().parent.parent
DEST=ROOT/"web"/"lyrics-runtime"
ZIP_URL="https://github.com/ggml-org/whisper.cpp/releases/download/v1.7.6/whisper-bin-x64.zip"
ZIP_SHA="0d2eca299c248f965bd0341bcb219db4b433c7f0c0ce2200d4df85765e8156a9"
MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/f281eb45af861ab5e5297d23694b7d46e090c02c/ggml-base.en-q5_1.bin"
MODEL_SHA="4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f"
FILES=("whisper-cli.exe","whisper.dll","ggml.dll","ggml-base.dll","ggml-cpu.dll","SDL2.dll")

def download(url,dest,expected,limit):
    import os,ssl
    handlers=[]
    if os.name=="nt":
        import truststore
        handlers.append(urllib.request.HTTPSHandler(context=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)))
    opener=urllib.request.build_opener(*handlers)
    with opener.open(urllib.request.Request(url,headers={"User-Agent":"WRLD build"}),timeout=90) as response, dest.open("wb") as out:
        count=0
        digest=hashlib.sha256()
        while True:
            chunk=response.read(256*1024)
            if not chunk:break
            count+=len(chunk)
            if count>limit:raise ValueError("Whisper asset too large.")
            digest.update(chunk)
            out.write(chunk)
        if digest.hexdigest()!=expected:raise ValueError("Whisper asset checksum mismatch.")

def main():
    DEST.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory() as folder:
        directory=Path(folder)
        archive=directory/"whisper.zip"
        model=directory/"model.bin"
        download(ZIP_URL,archive,ZIP_SHA,25_000_000)
        download(MODEL_URL,model,MODEL_SHA,60_000_000)
        with zipfile.ZipFile(archive) as z:
            for name in FILES:
                (DEST/name).write_bytes(z.read("Release/"+name))
        (DEST/"ggml-base.en-q5_1.bin").write_bytes(model.read_bytes())
    print("Verified local Whisper runtime and model.")
if __name__=="__main__":main()
