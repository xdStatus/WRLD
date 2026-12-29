"""Local-only, five-song lyric accuracy pilot. No lyric or tag writes."""
from __future__ import annotations
import hashlib, json, math, os, re, subprocess, tempfile, threading
from pathlib import Path
from urllib.request import Request
from collections import Counter

ASSETS = {
    "ggml-medium.en-q5_0.bin": ("76733e26ad8fe1c7a5bf7531a9d41917b2adc0f20f2e4f5531688a8c6cd88eb0", 550_000_000),
    "UVR-MDX-NET-Voc_FT.onnx": ("534b2070fcc7df514b13ef660dc8cbb328679c2374d04354a5c42bb14ecce111", 70_000_000),
}
ASSET_ORIGIN = "https://github.com/xdStatus/WRLD/releases/download/v2.0.45/"
FFT, HOP, BINS, FRAMES = 7680, 1024, 3072, 256
RATE = 44100
CHUNK = HOP*(FRAMES-1)
MARGIN = 16384
MAX_SECONDS = 600
LIMIT = 5

class Cancelled(ValueError):
    pass

def cancelled(event):
    if event.is_set():raise Cancelled("Pilot cancelled. Nothing was saved.")

def cached_model(name, event, progress):
    from player import CONFIG_DIR
    from update_support import _open_https
    expected,limit=ASSETS[name]
    directory=CONFIG_DIR/"lyrics-pilot-models";directory.mkdir(parents=True,exist_ok=True)
    target=directory/name
    if target.is_file() and target.stat().st_size<=limit:
        with target.open("rb") as f:
            if hashlib.file_digest(f,"sha256").hexdigest()==expected:return target
    tmp=target.with_suffix(target.suffix+".download")
    try:
        digest=hashlib.sha256();count=0
        with _open_https(Request(ASSET_ORIGIN+name,headers={"User-Agent":"WRLD-Windows","Accept":"application/octet-stream"}),timeout=45) as response,tmp.open("wb") as out:
            try:total=int(response.headers.get('Content-Length','0'))
            except (TypeError,ValueError):total=0
            if not 0<total<=limit:total=0
            while True:
                cancelled(event)
                block=response.read(512*1024)
                if not block:break
                count+=len(block)
                if count>limit:raise ValueError("Pilot model exceeds expected size.")
                digest.update(block);out.write(block)
                progress("Downloading "+name,round(count/1_000_000,1),round(total/1_000_000,1),"MB")
        if digest.hexdigest()!=expected:raise ValueError("Pilot model checksum failed. Retry download.")
        os.replace(tmp,target)
        return target
    finally:
        tmp.unlink(missing_ok=True)

def _spectrum(stereo):
    import numpy as np
    win=np.hanning(FFT+1)[:-1].astype(np.float32)
    centered=np.pad(stereo,((0,0),(FFT//2,FFT//2)))
    frames=np.lib.stride_tricks.sliding_window_view(centered,FFT,axis=1)[:,::HOP,:]
    spec=np.fft.rfft(frames*win,axis=-1)[...,:BINS].transpose(0,2,1)
    packed=np.stack((spec[0].real,spec[0].imag,spec[1].real,spec[1].imag),axis=0)[None].astype(np.float32)
    return packed,win

def _waveform(packed,win):
    import numpy as np
    z=np.stack((packed[0,0]+1j*packed[0,1],packed[0,2]+1j*packed[0,3]),axis=0)
    freq=np.zeros((2,FRAMES,FFT//2+1),dtype=np.complex64)
    freq[:,:,:BINS]=z.transpose(0,2,1)
    frames=np.fft.irfft(freq,n=FFT,axis=-1).astype(np.float32)
    result=np.zeros((2,CHUNK+FFT),dtype=np.float32);weight=np.zeros(CHUNK+FFT,dtype=np.float32)
    for i in range(FRAMES):
        start=i*HOP
        result[:,start:start+FFT]+=frames[:,i,:]*win
        weight[start:start+FFT]+=win*win
    result/=np.maximum(weight,1e-8)
    return result[:,FFT//2:FFT//2+CHUNK]

def write_mono_wave(mono, output):
    import numpy as np
    import soundfile as sf
    if not mono.size or not np.isfinite(mono).all():raise ValueError("Invalid audio signal.")
    peak=float(np.max(np.abs(mono)))
    if peak<0.0001:raise ValueError("No audible signal detected.")
    mono=mono*min(20.0,0.95/peak)
    sf.write(str(output),mono,16000,subtype="PCM_16")

def prepare_original(path,output,event,progress):
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    cancelled(event);progress("Preparing original audio",0,0,"")
    info=sf.info(str(path))
    if info.duration>MAX_SECONDS or info.channels not in (1,2):raise ValueError("Pilot supports mono/stereo recordings up to ten minutes.")
    audio,sr=sf.read(str(path),dtype="float32",always_2d=True)
    if not audio.size or not np.isfinite(audio).all():raise ValueError("Invalid audio.")
    mono=audio.mean(axis=1);g=math.gcd(sr,16000)
    if sr!=16000:mono=resample_poly(mono,16000//g,sr//g).astype(np.float32)
    cancelled(event);write_mono_wave(mono,output)
    return len(audio)/sr

def separate(path, model, output, event, progress):
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    import onnxruntime as ort
    progress("Decoding local recording",0,0,"")
    info=sf.info(str(path))
    if info.duration>MAX_SECONDS or info.channels not in (1,2):
        raise ValueError("Pilot supports mono/stereo recordings up to ten minutes.")
    audio,sr=sf.read(str(path),dtype="float32",always_2d=True)
    if audio.size==0 or not np.isfinite(audio).all():raise ValueError("Invalid audio.")
    if audio.shape[1]==1:audio=np.repeat(audio,2,axis=1)
    if sr!=RATE:
        g=math.gcd(sr,RATE);audio=resample_poly(audio,RATE//g,sr//g,axis=0).astype(np.float32)
    audio=audio.T
    peak=float(np.abs(audio).max())
    if peak<0.0001:raise ValueError("Recording has no audible signal.")
    audio=audio/peak
    options=ort.SessionOptions();options.intra_op_num_threads=max(1,min(4,(os.cpu_count() or 2)//2));options.inter_op_num_threads=1
    cancelled(event);progress("Loading vocal model",0,0,"")
    session=ort.InferenceSession(str(model),sess_options=options,providers=["CPUExecutionProvider"])
    input_name=session.get_inputs()[0].name
    step=CHUNK-2*MARGIN
    length=audio.shape[1];padded=np.pad(audio,((0,0),(MARGIN,CHUNK)))
    vocals=np.empty((2,length),dtype=np.float32)
    total=math.ceil(length/step)
    for i,start in enumerate(range(0,length,step)):
        cancelled(event);progress("Isolating vocals",i,total,"chunks")
        packed,win=_spectrum(padded[:,start:start+CHUNK])
        packed[:,:,:3,:]=0
        result=np.asarray(session.run(None,{input_name:packed})[0],dtype=np.float32)
        if result.shape!=packed.shape or not np.isfinite(result).all():raise ValueError("Unexpected vocal model output.")
        wave=_waveform(result,win)
        n=min(step,length-start);vocals[:,start:start+n]=wave[:,MARGIN:MARGIN+n]
    cancelled(event)
    progress("Preparing isolated vocals",0,0,"")
    mono=vocals.mean(axis=0)
    mono=resample_poly(mono,160,441).astype(np.float32)
    write_mono_wave(mono,output)
    return length/RATE

def decode_whisper_json(raw):
    """Whisper can emit UTF-8 bytes split across individual JSON token strings.
    Keep complete segment text intact, tolerate broken token fragments, and
    never present replacement characters in a segment as trusted words.
    """
    try:
        data=json.loads(raw.decode('utf-8',errors='replace'))
    except (UnicodeError,json.JSONDecodeError) as exc:
        raise ValueError('Whisper returned malformed transcription data. Retry this song.') from exc
    if not isinstance(data,dict) or not isinstance(data.get('transcription'),list):
        raise ValueError('Whisper returned an invalid transcript.')
    return data

def review(full,duration):
    """Token likelihood is a review signal, not a word accuracy guarantee."""
    lines=[];rejected=0;previous=0
    for row in full.get("transcription",[]):
        if not isinstance(row,dict):continue
        offsets=row.get("offsets",{});start,end=offsets.get("from"),offsets.get("to")
        text=" ".join(str(row.get("text","")).split())
        if not text or not any(c.isalpha() for c in text) or re.fullmatch(r"[\[(].{1,80}[\])]",text) or type(start) is not int or type(end) is not int or not 0<=start<end<=duration*1000+500 or start<previous:
            rejected+=1;continue
        broken_text="\ufffd" in text or any(0xD800<=ord(c)<=0xDFFF for c in text)
        if broken_text:
            rejected+=1;continue
        probs=[tok["p"] for tok in row.get("tokens",[]) if isinstance(tok,dict) and isinstance(tok.get("p"),(int,float)) and 0<=tok["p"]<=1 and str(tok.get("text","")).strip() and not str(tok.get("text","")).startswith("[_")]
        confidence=round(sum(probs)/len(probs),2) if probs else None
        lines.append({"start":start,"end":end,"text":text[:300],"confidence":confidence,"uncertain":confidence is None or confidence<0.72});previous=start
        if len(lines)>=500:break
    # Flag suspicious repeated phrases but retain them for human review (choruses may repeat).
    counts=Counter(row["text"].casefold() for row in lines)
    for row in lines:
        if counts[row["text"].casefold()]>=4:row["uncertain"]=True
    return {"lines":lines,"uncertain":sum(row["uncertain"] for row in lines),"rejected":rejected}

def run_whisper(runtime,model,wave,output,event,progress,stage="Transcribing isolated vocals"):
    progress(stage,0,0,"")
    args=[str(runtime/"whisper-cli.exe"),"-m",str(model),"-f",str(wave),"-l","en","-t",str(max(1,min(4,(os.cpu_count() or 2)//2))),"-ng","-ml","80","-ojf","-of",str(output),"-bs","5","-nf","-pp"]
    proc=subprocess.Popen(args,cwd=str(runtime),stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
    def read_progress():
        for line in iter(proc.stderr.readline,b""):
            match=re.search(rb"progress\s*=\s*(\d{1,3})\s*%",line)
            if match:
                percent=min(100,int(match.group(1)))
                progress(stage,percent,100,"%")
    reader=threading.Thread(target=read_progress,daemon=True);reader.start()
    try:
        import time
        deadline=time.monotonic()+1800
        while proc.poll() is None:
            if event.wait(0.2):raise Cancelled("Pilot cancelled. Nothing was saved.")
            if time.monotonic()>deadline:raise ValueError("Transcription exceeded 30 minutes.")
        if proc.returncode:raise ValueError("Whisper could not transcribe this audio input.")
    finally:
        if proc.poll() is None:proc.kill();proc.wait()
        reader.join(timeout=2)
        if proc.stderr:proc.stderr.close()
    path=output.with_suffix(".json")
    if not path.is_file() or path.stat().st_size>12_000_000:raise ValueError("Transcription output unavailable.")
    return decode_whisper_json(path.read_bytes())

def compare_inputs(path,runtime,speech,directory,event,progress):
    """Independent local previews; no automatic winner or persistence."""
    variants={}
    for mode in ("original","vocals"):
        cancelled(event)
        label="original audio" if mode=="original" else "isolated vocals"
        wave=directory/(mode+".wav")
        try:
            if mode=="original":
                duration=prepare_original(path,wave,event,progress)
            else:
                vocal=cached_model("UVR-MDX-NET-Voc_FT.onnx",event,progress)
                duration=separate(path,vocal,wave,event,progress)
            full=run_whisper(runtime,speech,wave,directory/(mode+"-preview"),event,progress,stage="Transcribing "+label)
            variants[mode]=review(full,duration)
        except Cancelled:
            raise
        except Exception as exc:
            cancelled(event)
            variants[mode]={"lines":[],"uncertain":0,"rejected":0,"error":str(exc)}
        cancelled(event)
    return {"variants":variants}

class Pilot:
    def __init__(self):
        self.lock=threading.RLock();self.event=threading.Event();self.running=False
        self.results={};self.scope=None;self.status={"stage":"Idle","done":0,"total":0,"unit":""}
    def _check(self,scope):
        from song_tags import _record
        _record(scope)
    def progress(self,stage,done=0,total=0,unit=""):
        with self.lock:self.status={"stage":stage,"done":done,"total":total,"unit":unit}
    def status_for(self,scope):
        self._check(scope)
        with self.lock:
            if scope!=self.scope:return {"stage":"Idle","running":False,"count":0}
            return {**self.status,"running":self.running,"count":len(self.results)}
    def get(self,scope,id):
        self._check(scope)
        with self.lock:return self.results.get(id) if scope==self.scope else None
    def cancel(self,scope):
        self._check(scope)
        with self.lock:
            if self.scope==scope and self.running:self.event.set()
        return True
    def run(self,scope,id):
        self._check(scope)
        with self.lock:
            if self.running:raise ValueError("Another pilot test is running.")
            if scope!=self.scope:self.results={};self.scope=scope
            if id in self.results:return self.results[id]
            if len(self.results)>=LIMIT:raise ValueError("Five-song pilot complete. Restart WRLD only after reviewing these results.")
            self.running=True;self.event.clear()
        try:
            from song_tags import scan_plan
            from player import tracks_by_id,lock,WEB_DIR
            self.progress("Matching local file")
            row=next((r for r in scan_plan(scope)["items"] if r["cloudId"]==id),None)
            if not row:raise ValueError("Enable the local player and use a uniquely matched song.")
            with lock:
                track=tracks_by_id.get(row["localId"])
                path=Path(track["path"]) if track else None
            if not path or not path.is_file() or path.stat().st_size!=row["bytes"]:raise ValueError("Local song changed.")
            if path.suffix.lower() not in {".mp3",".wav",".flac",".ogg"}:raise ValueError("Pilot supports MP3, WAV, FLAC and OGG.")
            cancelled(self.event)
            speech=cached_model("ggml-medium.en-q5_0.bin",self.event,self.progress)
            with tempfile.TemporaryDirectory(prefix="wrld-pilot-") as d:
                result=compare_inputs(path,WEB_DIR/"lyrics-runtime",speech,Path(d),self.event,self.progress)
            self._check(scope);cancelled(self.event)
            with self.lock:
                self.results[id]=result;self.progress("Review ready")
                return result
        finally:
            with self.lock:self.running=False
