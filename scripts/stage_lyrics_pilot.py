"""Stage checksum-pinned model assets separately from WRLD.exe."""
import sys
from pathlib import Path
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from lyrics_pilot import ASSETS
from stage_lyrics_runtime import download
DEST=ROOT/"pilot-assets"
SOURCES={
 "ggml-medium.en-q5_0.bin":"https://huggingface.co/ggerganov/whisper.cpp/resolve/f281eb45af861ab5e5297d23694b7d46e090c02c/ggml-medium.en-q5_0.bin",
 "UVR-MDX-NET-Voc_FT.onnx":"https://huggingface.co/Anjok/model-repo/resolve/main/UVR-MDX-NET-Voc_FT.onnx",
}
def main():
    DEST.mkdir(exist_ok=True)
    for name,(sha,limit) in ASSETS.items():
        download(SOURCES[name],DEST/name,sha,limit)
    (DEST/"PILOT-MODELS-NOTICE.txt").write_text(
      "Whisper medium.en q5_0: OpenAI Whisper (MIT), GGML conversion by whisper.cpp contributors. https://github.com/ggml-org/whisper.cpp; https://huggingface.co/ggerganov/whisper.cpp\n"
      "UVR-MDX-NET-Voc_FT: Ultimate Vocal Remover team / MDX-Net, see https://github.com/Anjok07/ultimatevocalremovergui and https://huggingface.co/Anjok/model-repo. Model files are unchanged. For private source separation of your own recordings.\n\n"+(ROOT/"web"/"lyrics-runtime"/"WHISPER_MODEL_LICENSE.txt").read_text(encoding="utf-8"),encoding="utf-8")
    print("Verified separate pilot model assets.")
if __name__=="__main__":main()
