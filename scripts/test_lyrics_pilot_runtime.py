"""Run a real Large V3 inference on synthetic silence; never use library audio."""
import sys, tempfile, threading
from pathlib import Path
import numpy as np
import soundfile as sf
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from lyrics_pilot import MODEL_NAME, run_whisper
with tempfile.TemporaryDirectory() as d:
    path=Path(d);sf.write(str(path/"silence.wav"),np.zeros(32000,dtype=np.float32),16000)
    events=[]
    data=run_whisper(ROOT/"web"/"lyrics-runtime",ROOT/"pilot-assets"/MODEL_NAME,path/"silence.wav",path/"probe",threading.Event(),lambda *a:events.append(a))
    assert isinstance(data.get("transcription"),list)
    assert events[0][0]=="Transcribing original audio"
print("Large V3 model and prompted inference passed.")
