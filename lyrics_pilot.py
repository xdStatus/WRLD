"""Local-only, five-song lyric accuracy pilot. No lyric or tag writes."""
from __future__ import annotations
import hashlib, json, math, os, re, subprocess, tempfile, threading
from pathlib import Path
from urllib.request import Request
from collections import Counter

MODEL_NAME = "ggml-large-v3-q5_0.bin"
MEDIUM_MODEL = "ggml-medium.en-q5_0.bin"
ASSETS = {
    MODEL_NAME: ("d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1", 1_100_000_000),
    MEDIUM_MODEL: ("76733e26ad8fe1c7a5bf7531a9d41917b2adc0f20f2e4f5531688a8c6cd88eb0", 550_000_000),
}
ASSET_ORIGIN = "https://github.com/xdStatus/WRLD/releases/download/"
MODEL_TAG = {MODEL_NAME:"v2.0.49",MEDIUM_MODEL:"v2.0.45"}
CLIP_SECONDS = 24
DIAGNOSTIC_MODES = {
    "medium": "Medium control",
    "baseline": "V3 current settings",
    "speech": "V3 relaxed speech gate",
    "fallback": "V3 temperature fallback",
    "reset": "V3 full song / reset context",
}
# Never use an initial text prompt: Large V3 echoed it on music.
LEGACY_PROMPT_MARKERS = ("colloquial english", "slang", "names", "ad libs")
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
        with _open_https(Request(ASSET_ORIGIN+MODEL_TAG[name]+"/"+name,headers={"User-Agent":"WRLD-Windows","Accept":"application/octet-stream"}),timeout=45) as response,tmp.open("wb") as out:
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

def normalized_text(text):
    return re.sub(r"[\W_]+"," ",text.casefold()).strip()

def review(full,duration):
    """Token likelihood is a review signal, not a word accuracy guarantee."""
    lines=[];rejected=0;previous=0;echoes=0
    for row in full.get("transcription",[]):
        if not isinstance(row,dict):continue
        offsets=row.get("offsets",{});start,end=offsets.get("from"),offsets.get("to")
        text=" ".join(str(row.get("text","")).split())
        if not text or not any(c.isalpha() for c in text) or re.fullmatch(r"[\[(].{1,80}[\])]",text) or type(start) is not int or type(end) is not int or not 0<=start<end<=duration*1000+500 or start<previous:
            rejected+=1;continue
        if all(marker in normalized_text(text) for marker in LEGACY_PROMPT_MARKERS):
            rejected+=1;echoes+=1;continue
        broken_text="\ufffd" in text or any(0xD800<=ord(c)<=0xDFFF for c in text)
        if broken_text:
            rejected+=1;continue
        probs=[tok["p"] for tok in row.get("tokens",[]) if isinstance(tok,dict) and isinstance(tok.get("p"),(int,float)) and 0<=tok["p"]<=1 and str(tok.get("text","")).strip() and not str(tok.get("text","")).startswith("[_")]
        confidence=round(sum(probs)/len(probs),2) if probs else None
        lines.append({"start":start,"end":end,"text":text[:300],"confidence":confidence,"uncertain":confidence is None or confidence<0.80 or any(prob<0.35 for prob in probs)});previous=start
        if len(lines)>=500:break
    # A single long phrase repeated throughout most of a song is an unreliable
    # preview, but ordinary repeated choruses are kept for human review.
    counts=Counter(normalized_text(row["text"]) for row in lines)
    dominant={text for text,n in counts.items() if n>=10 and n/len(lines)>=0.70 and len(text.split())>=4}
    if dominant:
        kept=[row for row in lines if normalized_text(row["text"]) not in dominant]
        rejected+=len(lines)-len(kept);lines=kept
    for row in lines:
        if counts[normalized_text(row["text"])]>=4:row["uncertain"]=True
    result={"lines":lines,"uncertain":sum(row["uncertain"] for row in lines),"rejected":rejected}
    if echoes or dominant:result["warning"]="Repeated hallucinated text was rejected; review any remaining lines carefully."
    return result

def decoder_options(mode):
    if mode not in DIAGNOSTIC_MODES:raise ValueError("Unknown diagnostic mode.")
    options=["-bs","5"]
    if mode!="fallback":options+=["-nf"]
    if mode=="speech":options+=["-nth","0.95"]
    if mode=="reset":options+=["-mc","0"]
    return options

def run_whisper(runtime,model,wave,output,event,progress,stage="Transcribing original audio",mode="baseline"):
    progress(stage,0,0,"")
    args=[str(runtime/"whisper-cli.exe"),"-m",str(model),"-f",str(wave),"-l","en","-t",str(max(1,min(4,(os.cpu_count() or 2)//2))),"-ng","-ml","80","-ojf","-of",str(output),"-pp"]+decoder_options(mode)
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
        deadline=time.monotonic()+3600
        while proc.poll() is None:
            if event.wait(0.2):raise Cancelled("Pilot cancelled. Nothing was saved.")
            if time.monotonic()>deadline:raise ValueError("Transcription exceeded 60 minutes.")
        if proc.returncode:raise ValueError("Whisper could not transcribe this audio input.")
    finally:
        if proc.poll() is None:proc.kill();proc.wait()
        reader.join(timeout=2)
        if proc.stderr:proc.stderr.close()
    path=output.with_suffix(".json")
    if not path.is_file() or path.stat().st_size>12_000_000:raise ValueError("Transcription output unavailable.")
    return decode_whisper_json(path.read_bytes())

def transcribe_original(path,runtime,speech,directory,event,progress):
    """Local preview of the original recording only; no persistence."""
    cancelled(event)
    wave=directory/"original.wav"
    duration=prepare_original(path,wave,event,progress)
    full=run_whisper(runtime,speech,wave,directory/"preview",event,progress)
    cancelled(event)
    return review(full,duration)

def diagnostic_summary(raw,duration):
    rows=raw["transcription"]
    report=review(raw,duration)
    report["segments"]=len(rows)
    report["nonwords"]=sum(1 for row in rows if isinstance(row,dict) and not any(c.isalpha() for c in str(row.get("text",""))))
    model=raw.get("model",{})
    if isinstance(model,dict):
        report["model_type"]=str(model.get("type",""))[:40]
        report["mels"]=model.get("mels") if type(model.get("mels")) is int else None
    return report

def diagnose_original(path,runtime,large,medium,directory,event,progress,start_seconds=35,full_reset=False):
    """Compare one variable at a time using the same PCM excerpt. No writes outside temp files."""
    import numpy as np
    import soundfile as sf
    wave=directory/"original.wav"
    duration=prepare_original(path,wave,event,progress)
    samples,sr=sf.read(str(wave),dtype="float32")
    if sr!=16000 or samples.ndim!=1:raise ValueError("Unexpected diagnostic PCM format.")
    start=max(0,min(float(start_seconds),max(0,duration-CLIP_SECONDS)))
    offset=int(start*sr)
    clip=samples[offset:offset+int(CLIP_SECONDS*sr)]
    clip_path=directory/"clip.wav";sf.write(str(clip_path),clip,sr,subtype="PCM_16")
    clip_duration=len(clip)/sr
    offset_ms=round(offset/sr*1000)
    variants={}
    modes=["medium","baseline","speech","fallback"]+(["reset"] if full_reset else [])
    for index,mode in enumerate(modes,1):
        cancelled(event)
        label=f"{index}/{len(modes)} · {DIAGNOSTIC_MODES[mode]}"
        try:
            if mode=="medium" and medium is None:raise ValueError("Medium control model unavailable.")
            full=run_whisper(runtime,medium if mode=="medium" else large,wave if mode=="reset" else clip_path,directory/("diagnostic-"+mode),event,progress,stage=label,mode=mode)
            result=diagnostic_summary(full,duration if mode=="reset" else clip_duration)
            if mode!="reset":
                for line in result["lines"]:
                    line["start"]+=offset_ms;line["end"]+=offset_ms
            variants[mode]=result
        except Cancelled:
            raise
        except Exception as exc:
            cancelled(event)
            variants[mode]={"lines":[],"uncertain":0,"rejected":0,"segments":0,"nonwords":0,"error":str(exc)}
        cancelled(event)
    return {"variants":variants,"clip_start":offset_ms,"clip_end":offset_ms+round(clip_duration*1000),
            "requested_start":float(start_seconds),"full_reset":bool(full_reset),
            "pcm_rate":sr,"pcm_peak":round(float(np.max(np.abs(clip))),3),"pcm_rms":round(float(np.sqrt(np.mean(clip.astype(np.float64)**2))),4)}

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
    def run(self,scope,id,start_seconds=35,full_reset=False):
        if type(start_seconds) not in (int,float) or not math.isfinite(start_seconds) or not 0<=start_seconds<=MAX_SECONDS:raise ValueError("Invalid clip start.")
        if type(full_reset) is not bool:raise ValueError("Invalid full-song setting.")
        self._check(scope)
        with self.lock:
            if self.running:raise ValueError("Another pilot test is running.")
            if scope!=self.scope:self.results={};self.scope=scope
            if id in self.results and self.results[id].get("requested_start")==start_seconds and self.results[id].get("full_reset")==full_reset:return self.results[id]
            if id not in self.results and len(self.results)>=LIMIT:raise ValueError("Five-song pilot complete. Restart WRLD only after reviewing these results.")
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
            speech=cached_model(MODEL_NAME,self.event,self.progress)
            try:medium=cached_model(MEDIUM_MODEL,self.event,self.progress)
            except Cancelled:raise
            except Exception:medium=None
            with tempfile.TemporaryDirectory(prefix="wrld-pilot-") as d:
                result=diagnose_original(path,WEB_DIR/"lyrics-runtime",speech,medium,Path(d),self.event,self.progress,start_seconds,full_reset)
            self._check(scope);cancelled(self.event)
            with self.lock:
                self.results[id]=result;self.progress("Review ready")
                return result
        finally:
            with self.lock:self.running=False
