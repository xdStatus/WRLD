"""Google Identity Services in the user's normal browser, never embedded WebView.

The localhost receiver is single-use, state-protected and loopback-only.
Only the Worker verifies Google credentials and creates the WRLD session.
"""
import os
import json
import secrets
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from cloud_backend import google_challenge, google_signin, cloud_status, _read_token

PORT=18766
ORIGIN=f'http://localhost:{PORT}'
_lock=threading.Lock()
_active_lock=threading.Lock()
_active_cancel=None

def cancel_sign_in():
    """Release an unfinished attempt without interrupting credential verification."""
    with _active_lock:
        cancel=_active_cancel
    return bool(cancel and cancel())

def _open_browser(url):
    try:
        if webbrowser.open(url): return
    except (webbrowser.Error,OSError):
        pass
    if os.name=='nt':
        try:
            os.startfile(url)
            return
        except OSError:
            pass
    raise ValueError('Could not open your default browser. Check Windows default browser settings and retry.')

def _page(client_id, nonce, state):
    config=json.dumps({'client_id':client_id,'nonce':nonce,'ux_mode':'popup','auto_select':False})
    return f'''<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to WRLD</title>
<style>body{{background:#090909;color:#eee;font:16px system-ui;max-width:480px;margin:15vh auto;padding:24px;text-align:center}}h1{{letter-spacing:.22em}}p{{color:#aaa;line-height:1.6}}#google{{display:flex;justify-content:center;margin:28px 0}}#google[hidden]{{display:none}}button{{padding:9px 17px;border:1px solid #555;border-radius:8px;background:#161616;color:#ddd;cursor:pointer}}small{{display:block;color:#aaa;line-height:1.6;margin:20px 0}}</style>
<script src="https://accounts.google.com/gsi/client" async defer></script></head><body><h1>WRLD</h1><p>Sign in with Google to access your WRLD account. Return to the app when finished.</p><div id="google"></div><p id="status" role="status">Loading Google…</p><button id="cancel" type="button">Cancel sign-in</button><small>If Google reports an origin mismatch, the WRLD administrator must authorize this localhost origin in the Google Web OAuth client.</small>
<script>window.addEventListener('load',()=>{{const status=document.getElementById('status');const cancel=document.getElementById('cancel');cancel.addEventListener('click',async()=>{{try{{const r=await fetch('/cancel/{state}',{{method:'POST'}});status.textContent=(await r.json()).message;if(r.ok){{cancel.hidden=true;document.getElementById('google').hidden=true}}}}catch{{status.textContent='Return to WRLD and try again.'}}}});if(!window.google?.accounts?.id){{status.textContent='Google could not load. Check your connection or try another default browser.';return;}}
google.accounts.id.initialize({{...{config},callback:async response=>{{try{{status.textContent='Verifying your account…';const r=await fetch('/finish/{state}',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{credential:response.credential}})}});const d=await r.json();status.textContent=d.message;if(r.ok){{document.getElementById('google').hidden=true;cancel.hidden=true;}}}}catch{{status.textContent='WRLD could not complete sign-in. Try again from the app.';}}}}}});
google.accounts.id.renderButton(document.getElementById('google'),{{theme:'outline',size:'large',text:'continue_with',shape:'rectangular'}});status.textContent='Choose your Google account above.';}});</script></body></html>'''

def sign_in(link_existing=False):
    global _active_cancel
    if not _lock.acquire(blocking=False):
        raise ValueError('Google sign-in is already in progress.')
    server=None
    finished=threading.Event()
    result={}
    callback_lock=threading.Lock()
    def cancel():
        if not callback_lock.acquire(blocking=False): return False
        try:
            if finished.is_set(): return False
            result['error']='Sign-in cancelled. You can try again.'
            finished.set()
            return True
        finally: callback_lock.release()
    with _active_lock:
        _active_cancel=cancel
    try:
        current=cloud_status()
        if current.get('profile'):
            raise ValueError('Sign out before switching accounts.')
        old=_read_token() if link_existing and current.get('legacy') else ''
        challenge=google_challenge()
        if finished.is_set(): raise ValueError(result['error'])
        state=secrets.token_urlsafe(32)
        class Receiver(BaseHTTPRequestHandler):
            def setup(self):
                super().setup()
                self.connection.settimeout(10)
            def log_message(self,*args): pass
            def reply(self,status,data,typ='application/json; charset=utf-8'):
                raw=data.encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type',typ)
                self.send_header('Content-Length',str(len(raw)))
                self.send_header('Cache-Control','no-store')
                self.send_header('Referrer-Policy','strict-origin-when-cross-origin')
                self.send_header('X-Content-Type-Options','nosniff')
                self.send_header('X-Frame-Options','DENY')
                self.send_header('Cross-Origin-Opener-Policy','same-origin-allow-popups')
                self.send_header('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline' https://accounts.google.com/gsi/client; style-src 'unsafe-inline' https://accounts.google.com/gsi/style; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; img-src https: data:; base-uri 'none'; frame-ancestors 'none'")
                self.end_headers();self.wfile.write(raw)
            def valid_host(self):
                return self.headers.get('Host')==f'localhost:{PORT}'
            def do_GET(self):
                if not self.valid_host() or self.path!='/signin/'+state or finished.is_set():
                    return self.reply(404,'Not found','text/plain')
                self.reply(200,_page(challenge['clientId'],challenge['nonce'],state),'text/html; charset=utf-8')
            def do_POST(self):
                if not self.valid_host() or self.headers.get('Origin')!=ORIGIN:
                    return self.reply(403,'{"message":"Invalid sign-in request."}')
                if self.path=='/cancel/'+state:
                    if cancel():
                        return self.reply(200,'{"message":"Sign-in cancelled. Return to WRLD to retry."}')
                    return self.reply(409,'{"message":"Sign-in is already completing or has expired."}')
                if self.path!='/finish/'+state:
                    return self.reply(404,'{"message":"Not found."}')
                with callback_lock:
                    if finished.is_set(): return self.reply(410,'{"message":"Sign-in has expired."}')
                    try:
                        n=int(self.headers.get('Content-Length','0'))
                        if not 0<n<=16000: raise ValueError('Invalid credential.')
                        token=json.loads(self.rfile.read(n)).get('credential')
                        if not isinstance(token,str) or not 0<len(token)<=12000: raise ValueError('Invalid credential.')
                        google_signin(token,challenge['nonce'],old)
                        result['status']=cloud_status()
                        self.reply(200,'{"message":"Signed in. You can close this tab and return to WRLD."}')
                    except Exception as exc:
                        result['error']=str(exc)
                        self.reply(400,json.dumps({'message':str(exc)}))
                    finally: finished.set()
        class ReceiverServer(ThreadingHTTPServer):
            daemon_threads=True
            allow_reuse_address=True
        try: server=ReceiverServer(('127.0.0.1',PORT),Receiver)
        except OSError as exc: raise ValueError('WRLD sign-in port 18766 is busy. Close the other WRLD window and retry.') from exc
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        if not finished.is_set(): _open_browser(ORIGIN+'/signin/'+state)
        if not finished.wait(280):
            # If the credential callback is already verifying, let it finish.
            if cancel(): raise ValueError('Sign-in timed out. If Google showed an origin error, check the Web OAuth client settings.')
            finished.wait()
        if 'error' in result: raise ValueError(result['error'])
        return result['status']
    finally:
        finished.set()
        with _active_lock:
            _active_cancel=None
        if server: server.shutdown();server.server_close()
        _lock.release()
