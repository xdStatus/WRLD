"""Check progress-enabled CLI with the already packaged base model and synthetic silence."""
import sys, tempfile, threading
from pathlib import Path
import numpy as np
import soundfile as sf
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from lyrics_pilot import run_whisper
runtime=ROOT/"web"/"lyrics-runtime"
with tempfile.TemporaryDirectory() as folder:
    path=Path(folder);sf.write(str(path/"silence.wav"),np.zeros(32000,dtype=np.float32),16000)
    events=[]
    result=run_whisper(runtime,runtime/"ggml-base.en-q5_1.bin",path/"silence.wav",path/"progress",threading.Event(),lambda *a:events.append(a))
    assert isinstance(result.get("transcription"),list)
    assert events and events[0][0]=="Transcribing isolated vocals"
    assert all(0<=row[1]<=100 for row in events[1:])
print("Progress-enabled Whisper CLI probe passed.")
