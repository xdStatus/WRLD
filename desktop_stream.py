"""Bounded disk cache for already-authorized cloud byte ranges."""
import hashlib
import os
import re
import threading
import time
import uuid
from urllib.error import HTTPError, URLError
from pathlib import Path

BLOCK=2*1024*1024
LIMIT=500*1024*1024

def parse_range(header,size):
    if size<=0: raise ValueError('Empty file')
    if not header: return 0,size-1,False
    m=re.fullmatch(r'bytes=(\d*)-(\d*)',header.strip())
    if not m or not any(m.groups()): raise ValueError('Invalid range')
    a,b=m.groups()
    if a: start,end=int(a),min(size-1,int(b)) if b else size-1
    else: start,end=max(0,size-int(b)),size-1
    if start>=size or end<start: raise ValueError('Range unavailable')
    return start,end,True

class BlockCache:
    def __init__(self,root,limit=LIMIT,block_size=BLOCK):
        self.root=Path(root);self.limit=limit;self.block_size=block_size
        self._locks=[threading.Lock() for _ in range(64)]
        self._disk_lock=threading.Lock()

    def read(self,token,item,offset,fetch,active):
        if not active(): raise PermissionError('Cloud account changed')
        size=item['size'];start=(offset//self.block_size)*self.block_size
        end=min(size-1,start+self.block_size-1)
        if not 0<=start<=end: raise ValueError('Invalid block')
        key=hashlib.sha256((token+'\0'+item['path']+'\0'+item['revision']+'\0'+str(size)+'\0'+str(start)).encode()).hexdigest()
        path=self.root/(key+'.bin')
        with self._locks[int(key[:2],16)%len(self._locks)]:
            if item['revision']:
                try:
                    cached=path.read_bytes()
                    if len(cached)==end-start+1:
                        try: os.utime(path,None)
                        except OSError: pass
                        return cached
                except OSError: pass
            for attempt in range(3):
                if not active(): raise PermissionError('Cloud account changed')
                try:
                    with fetch(start,end) as response:
                        expected=f'bytes {start}-{end}/{size}'
                        if response.status!=206 or response.headers.get('Content-Range')!=expected:
                            raise OSError('Cloud media revision or range changed')
                        data=response.read(end-start+2)
                        if len(data)!=end-start+1: raise OSError('Incomplete cloud response')
                    break
                except HTTPError as exc:
                    if exc.code<500 or attempt==2: raise
                except (OSError,URLError):
                    if attempt==2: raise
                time.sleep(.25*(2**attempt))
            if not active(): raise PermissionError('Cloud account changed')
            if item['revision']:
                try:
                    with self._disk_lock:
                        self.root.mkdir(parents=True,exist_ok=True)
                        temp=self.root/(key+'.'+uuid.uuid4().hex+'.tmp')
                        try: temp.write_bytes(data);temp.replace(path)
                        finally: temp.unlink(missing_ok=True)
                        files=[]
                        for p in self.root.glob('*.bin'):
                            try:
                                st=p.stat();files.append((st.st_mtime,st.st_size,p))
                            except OSError: pass
                        total=sum(v[1] for v in files)
                        for _,length,p in sorted(files):
                            if total<=self.limit: break
                            try: p.unlink();total-=length
                            except OSError: pass
                except OSError: pass  # playback works without a writable cache
            return data
