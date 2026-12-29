"""Local Whisper lyrics: account-scoped cache, private sync and theme hints."""
from __future__ import annotations
import hashlib
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import threading
import time
from urllib.request import Request
from urllib.error import HTTPError, URLError
from urllib.parse import quote

TRACK = re.compile(r"r2_[0-9a-f]{24}\Z")
MAX_LINES = 500
MAX_BODY = 180_000
MAX_MS = 1_200_000
MODEL_SHA = "4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f"
MODEL_SIZE = 59721011
_lock = threading.RLock()
_scan_lock = threading.Lock()
_retry = {}

def _account(scope):
    from song_tags import _record
    return _record(scope)

def _db(scope):
    from player import CONFIG_DIR
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(CONFIG_DIR / ("lyrics-" + hashlib.sha256(scope.encode()).hexdigest() + ".sqlite3"))
    conn.execute("CREATE TABLE IF NOT EXISTS lyrics (id TEXT PRIMARY KEY, lines TEXT NOT NULL, manual INTEGER NOT NULL, pending INTEGER NOT NULL)")
    return conn

def _id(value):
    if not isinstance(value,str) or not TRACK.fullmatch(value):
        raise ValueError("Invalid cloud song ID.")
    return value

def validate_lines(rows):
    if not isinstance(rows,list) or len(rows)>MAX_LINES:
        raise ValueError("Invalid lyric lines.")
    out=[]
    last=-1
    for row in rows:
        if not isinstance(row,dict):
            raise ValueError("Invalid lyric line.")
        start,end,text = row.get("start"),row.get("end"),row.get("text")
        if type(start) is not int or type(end) is not int or not 0<=start<end<=MAX_MS or start<last or not isinstance(text,str):
            raise ValueError("Invalid lyric timestamp.")
        text=text.strip()
        if not text or len(text)>300 or any(ord(c)<32 for c in text):
            raise ValueError("Invalid lyric text.")
        out.append({"start":start,"end":end,"text":text})
        last=start
    if len(json.dumps(out,ensure_ascii=False).encode("utf-8")) > MAX_BODY-1024:
        raise ValueError("Lyrics are too large.")
    return out

def parse_whisper(data):
    lines=[]
    for row in data.get("transcription",[]):
        if not isinstance(row,dict):continue
        offsets=row.get("offsets",{})
        start,end=offsets.get("from"),offsets.get("to")
        text=" ".join(str(row.get("text","")).split()).strip()
        # Skip only non-lyrical stage directions, not actual vocal lines.
        if not text or re.fullmatch(r"[\[(].{1,80}[\])]",text) or type(start) is not int or type(end) is not int:
            continue
        if not 0<=start<end<=MAX_MS:continue
        lines.append({"start":start,"end":end,"text":text[:300]})
    lines.sort(key=lambda x:x["start"])
    return validate_lines(lines[:MAX_LINES])

# Heuristics interpret the transcript locally; do not infer song meaning solely
# from a track name or from isolated uses of "love" (e.g. love drugs).
LOVE = (r"\bi love (?:you|her|him)\b",r"\bin love\b",r"\b(?:my|you.re my) (?:baby|girl|heart|lover|wife)\b",r"\b(?:kiss|hold|hug) (?:me|you|her)\b",r"\b(?:need|want|miss) you\b",r"\b(?:fall|fell) (?:for|in love)\b",r"\b(?:love story|true love|forever with you)\b")
SAD = (r"\b(?:broken heart|heartbreak|heart broken)\b",r"\b(?:i.m|im|feel|feeling) (?:so )?(?:sad|alone|lonely|depressed|empty|lost)\b",r"\b(?:cry|crying|tears)\b",r"\b(?:lost you|left me|goodbye|miss you)\b",r"\b(?:pain|hurting|hurt me|hurt inside)\b",r"\b(?:can.t|cant) (?:go on|feel|sleep)\b")

def themes(lines):
    text=" ".join(row["text"] for row in lines).lower().replace("’","'")
    if len(text.split())<15:return []
    result=[]
    for label,patterns in (("Love",LOVE),("Sad",SAD)):
        count=sum(bool(re.search(pattern,text)) for pattern in patterns)
        if count>=2:result.append(label)
    return result

def _read(conn,id):
    row=conn.execute("SELECT lines,manual,pending FROM lyrics WHERE id=?",(id,)).fetchone()
    return {"lines":json.loads(row[0]),"manual":bool(row[1]),"pending":bool(row[2]),"themes":themes(json.loads(row[0]))} if row else None

def _write(conn,id,lines,manual,pending):
    conn.execute("INSERT INTO lyrics VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET lines=excluded.lines,manual=excluded.manual,pending=excluded.pending",
                 (id,json.dumps(lines,ensure_ascii=False,separators=(",",":")),int(manual),int(pending)))
    conn.commit()

def _remote(scope,id,row=None):
    from cloud_backend import _https_opener, WORKER_ORIGIN
    rec=_account(scope)
    url=WORKER_ORIGIN+"/api/lyrics?id="+quote(id,safe="")
    payload=None if row is None else json.dumps({"lines":row["lines"],"manual":row["manual"]},ensure_ascii=False,separators=(",",":")).encode()
    req=Request(url,data=payload,method="GET" if row is None else "POST",headers={"Authorization":"Bearer "+rec["token"],"Accept":"application/json","Content-Type":"application/json","User-Agent":"WRLD-Windows"})
    with _https_opener.open(req,timeout=15) as response:
        if response.geturl()!=url:raise ValueError("Unexpected lyric sync redirect.")
        data=response.read(MAX_BODY+1024)
    _account(scope)
    if len(data)>MAX_BODY:raise ValueError("Lyrics response too large.")
    result=json.loads(data)
    value=result.get("lyrics")
    if value is None:return None
    if type(value.get("manual")) is not bool:raise ValueError("Invalid synced lyrics.")
    return {"lines":validate_lines(value.get("lines")),"manual":value["manual"]}

def clear_generated(scope):
    """Remove only automatically generated lyrics and tags from the signed-in profile."""
    from cloud_backend import _https_opener, WORKER_ORIGIN
    from song_tags import clear_generated_cache
    rec=_account(scope)
    if not _scan_lock.acquire(blocking=False):
        raise ValueError("Pause the scan and wait for the current song to finish.")
    try:
        with _lock:
            with closing(_db(scope)) as conn:
                conn.execute("DELETE FROM lyrics WHERE manual=0")
                conn.commit()
            clear_generated_cache(scope)
            _retry.pop(scope,None)
            url=WORKER_ORIGIN+"/api/lyrics?action=clear-generated"
            req=Request(url,data=b'{"confirm":"clear-generated"}',method="POST",
                        headers={"Authorization":"Bearer "+rec["token"],"Accept":"application/json","Content-Type":"application/json","User-Agent":"WRLD-Windows"})
            try:
                with _https_opener.open(req,timeout=15) as response:
                    if response.geturl()!=url:raise ValueError("Unexpected reset redirect.")
                    result=json.loads(response.read(4096))
                _account(scope)
                if result.get("cleared") is not True:raise ValueError("Cloud reset not acknowledged.")
                return result
            except HTTPError as exc:
                # Do not expose arbitrary server text, HTML, or account credentials.
                try:
                    message=json.loads(exc.read(4096)).get("message","")
                except Exception:
                    message=""
                reason="HTTP "+str(exc.code)
                if message in ("Sign in with Google to sync lyrics","Unauthorized","Lyrics sync unavailable","Invalid reset request","Method not allowed"):
                    reason+=": "+message
                return {"cleared":False,"localCleared":True,"reason":reason}
            except (URLError, OSError, ValueError, TypeError):
                return {"cleared":False,"localCleared":True,"reason":"Cloud reset unavailable"}
    finally:
        _scan_lock.release()

def get(scope,id,sync=True,manual_only=False):
    _account(scope);_id(id)
    with _lock:
        with closing(_db(scope)) as conn:
            row=_read(conn,id)
            if manual_only and row and not row['manual']:row=None
            if sync and time.monotonic()>=_retry.get(scope,0):
                try:
                    remote=_remote(scope,id,row if row and row["pending"] else None)
                    if remote is not None and (not manual_only or remote['manual']):
                        _write(conn,id,remote["lines"],remote["manual"],False)
                        row=_read(conn,id)
                    elif row and not row["pending"] and not row["manual"]:
                        conn.execute("DELETE FROM lyrics WHERE id=? AND manual=0",(id,))
                        conn.commit();row=None
                    _retry.pop(scope,None)
                except Exception:
                    _retry[scope]=time.monotonic()+60
            return row or {"lines":[],"manual":False,"pending":False,"themes":[],"missing":True}

def save(scope,id,lines,manual=True):
    _account(scope);_id(id);lines=validate_lines(lines)
    with _lock:
        with closing(_db(scope)) as conn:
            existing=_read(conn,id)
            if existing and existing["manual"] and not manual:return existing
            _write(conn,id,lines,manual,True)
    return get(scope,id)

def summaries(scope):
    _account(scope)
    with _lock:
        with closing(_db(scope)) as conn:
            return {r[0]:{"manual":bool(r[2]),"themes":themes(json.loads(r[1])),"pending":bool(r[3])} for r in conn.execute("SELECT id,lines,manual,pending FROM lyrics")}

def sync_pending(scope):
    _account(scope)
    with _lock:
        with closing(_db(scope)) as conn:
            ids=[r[0] for r in conn.execute("SELECT id FROM lyrics WHERE pending=1 LIMIT 1000")]
    _retry.pop(scope,None)
    count=0
    for id in ids:
        result=get(scope,id)
        if result["pending"]:break
        count+=1
    return {"synced":count,"remaining":len(ids)-count}

def transcribe(scope,id,local_id,size):
    _account(scope);_id(id)
    from player import tracks_by_id, lock, WEB_DIR
    with lock:
        track=tracks_by_id.get(local_id)
        path=Path(track["path"]) if track else None
    if not path or not path.is_file() or path.stat().st_size!=size:
        raise ValueError("Matched local music file changed. Refresh the scan plan.")
    if path.suffix.lower() not in {".mp3",".wav",".ogg",".flac"}:
        raise ValueError("Transcription supports MP3, WAV, OGG and FLAC.")
    if path.stat().st_size>80*1024*1024:
        raise ValueError("Local music file is too large.")
    existing=get(scope,id,sync=False)
    if not existing.get("missing"):return existing
    runtime=WEB_DIR/"lyrics-runtime"
    cli=runtime/"whisper-cli.exe"
    model=runtime/"ggml-base.en-q5_1.bin"
    if not cli.is_file() or not model.is_file() or model.stat().st_size!=MODEL_SIZE:
        raise ValueError("Whisper runtime is not installed. Install the full Windows release.")
    if not _scan_lock.acquire(blocking=False):
        raise ValueError("Another song is already being transcribed.")
    try:
        with model.open("rb") as handle:
            if hashlib.file_digest(handle,"sha256").hexdigest()!=MODEL_SHA:
                raise ValueError("Whisper model checksum mismatch.")
        with tempfile.TemporaryDirectory(prefix="wrld-lyrics-") as directory:
            output=Path(directory)/"transcript"
            args=[str(cli),"-m",str(model),"-f",str(path),"-l","en","-t",str(max(1,min(4,(os.cpu_count() or 2)//2))),"-ng","-ml","80","-d",str(MAX_MS),"-oj","-of",str(output)]
            result=subprocess.run(args,cwd=str(runtime),stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                                  timeout=1800,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0),check=False)
            result_path=output.with_suffix(".json")
            if result.returncode or not result_path.is_file():
                raise ValueError("Whisper could not transcribe this song.")
            if result_path.stat().st_size>4_000_000:raise ValueError("Transcription output is too large.")
            lines=parse_whisper(json.loads(result_path.read_text(encoding="utf-8")))
        if not lines:raise ValueError("No vocals were confidently transcribed.")
        _account(scope)
        return save(scope,id,lines,False)
    finally:
        _scan_lock.release()
