"""Native installation state; existing local data is never erased by migration."""
import json
import threading
from player import CONFIG_DIR
from pathlib import Path

PATH=CONFIG_DIR/'desktop_setup.json'
_lock=threading.RLock()

def _write(state):
    PATH.parent.mkdir(parents=True,exist_ok=True)
    tmp=PATH.with_suffix('.tmp')
    tmp.write_text(json.dumps(state),encoding='utf-8')
    tmp.replace(PATH)
    return state

def get_setup():
    with _lock:
        try:
            data=json.loads(PATH.read_text(encoding='utf-8'))
            if type(data['complete']) is bool and type(data['localEnabled']) is bool:
                return data
        except (OSError,ValueError,TypeError,KeyError): pass
        existing=any((CONFIG_DIR/name).exists() for name in ('settings.json','collections.json','duration_cache.json','cloud_token.bin','webview-profile'))
        return _write({'complete':existing,'localEnabled':existing,'scale':1.0})

def change_setup(**updates):
    with _lock:
        data=get_setup()
        data.update(updates)
        return _write(data)
