"""Test actual model execution with synthetic signals, never library audio."""
import sys, tempfile, threading
from pathlib import Path
import numpy as np
import onnxruntime as ort
import soundfile as sf
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from lyrics_pilot import _spectrum,_waveform,run_whisper,CHUNK,ASSETS
assets=ROOT/"pilot-assets"
options=ort.SessionOptions();options.intra_op_num_threads=2;options.inter_op_num_threads=1
session=ort.InferenceSession(str(assets/"UVR-MDX-NET-Voc_FT.onnx"),sess_options=options,providers=["CPUExecutionProvider"])
packed,window=_spectrum(np.zeros((2,CHUNK),dtype=np.float32))
result=session.run(None,{session.get_inputs()[0].name:packed})[0]
assert result.shape==packed.shape and np.isfinite(result).all()
assert _waveform(result,window).shape==(2,CHUNK)
del session
with tempfile.TemporaryDirectory() as d:
    path=Path(d);sf.write(str(path/"silence.wav"),np.zeros(32000,dtype=np.float32),16000)
    data=run_whisper(ROOT/"web"/"lyrics-runtime",assets/"ggml-medium.en-q5_0.bin",path/"silence.wav",path/"probe",threading.Event(),lambda *args:None)
    assert isinstance(data.get("transcription"),list)
print("Pilot vocal model and medium Whisper inference passed.")
