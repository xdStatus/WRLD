"""Verify real Large V3 inference on synthetic speech and silence, never library audio."""
import os, sys, subprocess, tempfile, threading, re
from pathlib import Path
import numpy as np
import soundfile as sf
ROOT=Path(__file__).resolve().parent.parent
sys.path.insert(0,str(ROOT))
from lyrics_pilot import MODEL_NAME, run_whisper, transcribe_original
runtime=ROOT/"web"/"lyrics-runtime"
model=ROOT/"pilot-assets"/MODEL_NAME
with tempfile.TemporaryDirectory() as d:
    path=Path(d);sf.write(str(path/"silence.wav"),np.zeros(32000,dtype=np.float32),16000)
    events=[]
    data=run_whisper(runtime,model,path/"silence.wav",path/"probe",threading.Event(),lambda *a:events.append(a))
    assert isinstance(data.get("transcription"),list)
    assert events[0][0]=="Transcribing original audio"
    for mode in ("speech","fallback","reset"):
        data=run_whisper(runtime,runtime/"ggml-base.en-q5_1.bin",path/"silence.wav",path/mode,threading.Event(),lambda *a:None,mode=mode)
        assert isinstance(data.get("transcription"),list)
    # Use a Windows system voice, not a recording of a protected song.
    env={**os.environ,"WRLD_PROBE_WAV":str(path/"speech.wav")}
    subprocess.run(["powershell.exe","-NoProfile","-NonInteractive","-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; "
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.SetOutputToWaveFile($env:WRLD_PROBE_WAV); "
        "$s.Speak('The weather is sunny today, and the blue sky is clear.'); $s.Dispose()"],
        env=env,check=True,timeout=60)
    result=transcribe_original(path/"speech.wav",runtime,model,path,threading.Event(),lambda *a:None)
    words=set(re.findall(r"[a-z]+"," ".join(row["text"] for row in result["lines"]).lower()))
    assert len(words & {"weather","sunny","blue","sky","clear"})>=3, result
print("Large V3 unprompted speech inference passed.")
