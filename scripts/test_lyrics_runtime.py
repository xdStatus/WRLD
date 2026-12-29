"""Exercise packaged Whisper executable/model without a user's audio."""
from pathlib import Path
import json
import subprocess
import tempfile
import wave

root=Path(__file__).resolve().parent.parent
runtime=root/"web"/"lyrics-runtime"
with tempfile.TemporaryDirectory() as directory:
    folder=Path(directory)
    sound=folder/"silence.wav"
    with wave.open(str(sound),"wb") as wav:
        wav.setnchannels(1);wav.setsampwidth(2);wav.setframerate(16000)
        wav.writeframes(b"\0"*64000)
    output=folder/"probe"
    result=subprocess.run([str(runtime/"whisper-cli.exe"),"-m",str(runtime/"ggml-base.en-q5_1.bin"),
        "-f",str(sound),"-l","en","-t","2","-ng","-ml","80","-oj","-of",str(output)],
        cwd=str(runtime),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=120,check=True)
    result=json.loads(output.with_suffix(".json").read_text(encoding="utf-8"))
    assert isinstance(result.get("transcription"),list)
print("Whisper executable and model inference probe passed.")
