#!/usr/bin/env python3
"""WRLD native Windows desktop entry point.

This launcher runs the existing offline Python music server in the background
and hosts the same HTML/CSS/JavaScript UI inside a native WebView2 window.

Windows build: double-click BUILD_WRLD_EXE.cmd to create dist/WRLD.exe.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import traceback
from datetime import datetime
from pathlib import Path
from urllib.request import urlopen, Request
from http.server import ThreadingHTTPServer

from player import Handler, CONFIG_DIR, rebuild
from app_version import APP_VERSION
import update_support
from desktop_layout import calculate_layout, monitor_work_area, enable_dpi_awareness
from desktop_setup import get_setup, change_setup

HOST = '127.0.0.1'
PREFERRED_PORT = 18765  # Keeps saved browser UI preferences on a stable local origin


def record_problem(exc: BaseException) -> Path | None:
    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        log_path = CONFIG_DIR / 'native-launch-error.log'
        details = ''.join(traceback.format_exception(type(exc), exc, exc.__traceback__))
        with log_path.open('a', encoding='utf-8') as log:
            log.write(f'\n[{datetime.now().isoformat(timespec="seconds")}]\n{details}\n')
        return log_path
    except Exception:
        return None


def alert_error(exc: BaseException):
    log = record_problem(exc)
    message = (f'WRLD could not start.\n\n{type(exc).__name__}: {exc}\n\n'
               'The native window requires Microsoft Edge WebView2 Runtime.\n'
               'https://developer.microsoft.com/en-us/microsoft-edge/webview2/')
    if log:
        message += f'\n\nError details: {log}'
    if sys.platform == 'win32':
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(0, message, 'WRLD — Startup error', 0x10)
        except Exception:
            pass
    print(message, file=sys.stderr)


def create_server(native_mode=False) -> ThreadingHTTPServer:
    # Bind locally only. If an older copy is open, choose an unused port.
    try:
        server = ThreadingHTTPServer((HOST, PREFERRED_PORT), Handler)
    except OSError:
        server = ThreadingHTTPServer((HOST, 0), Handler)
    server.daemon_threads = True
    server.wrld_native = native_mode
    return server


def self_test() -> None:
    """Cross-platform test of native wrapper's server integration (no UI needed)."""
    rebuild()
    server = create_server()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base = f'http://{HOST}:{server.server_port}'
        def read_json(path):
            with urlopen(Request(base + path), timeout=10) as response:
                assert response.status == 200
                return json.loads(response.read())
        with urlopen(Request(base + '/'), timeout=10) as response:
            page = response.read().decode('utf-8')
            assert '<title>WRLD</title>' in page, 'The WRLD UI did not load'
            assert 'id="queueDrawer"' in page, 'Up Next queue was not included'
            assert 'id="settingsPanel"' in page, 'Playback Settings page was not included'
            assert 'id="tabHistory"' in page, '50-song History tab was not included'
        with urlopen(Request(base + '/favicon.ico'), timeout=10) as response:
            assert response.headers.get_content_type() == 'image/x-icon'
            assert response.read(4) == b'\x00\x00\x01\x00'
        data = read_json('/api/tracks')
        assert isinstance(data['tracks'], list)
        collections = read_json('/api/collections')
        assert isinstance(collections['liked'], list)
        assert isinstance(collections['playlists'], list)
        print(f'WRLD native server self-test PASSED. Tracks: {data["count"]}')
        print(f'URL: {base}')
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


class NativeAPI:
    """Native window, folder picker, and controlled release update bridge."""

    def __init__(self):
        self._window_maximized = False
        self._always_on_top = False
        self._display_signature = None
        self._resize_lock = threading.RLock()
        self._lyrics_plan = {}
        from lyrics_pilot import Pilot
        self._lyrics_pilot = Pilot()

    def choose_folder(self) -> str:
        import webview
        win = webview.windows[0] if webview.windows else None
        if not win:
            return ''
        chosen = win.create_file_dialog(webview.FileDialog.FOLDER)
        return str(chosen[0]) if chosen else ''

    def cloud_info(self):
        from cloud_backend import cloud_status
        return cloud_status()

    def setup_info(self):
        from cloud_backend import cloud_status
        return {**get_setup(), **cloud_status()}

    def sign_in_google(self, link_existing=False):
        from desktop_auth import sign_in
        return sign_in(bool(link_existing))

    def cancel_google_sign_in(self):
        from desktop_auth import cancel_sign_in
        return cancel_sign_in()

    def sign_out_google(self):
        from cloud_backend import sign_out
        sign_out()
        return self.setup_info()

    def finish_setup(self, enable_local):
        from cloud_backend import cloud_status
        if not cloud_status().get('profile'):
            raise ValueError('Sign in with Google first.')
        change_setup(complete=True, localEnabled=bool(enable_local))
        return self.setup_info()

    def set_local_enabled(self, enabled):
        if not get_setup()['complete']:
            raise ValueError('Complete setup first.')
        change_setup(localEnabled=bool(enabled))
        return self.setup_info()

    def cloud_playback_sync(self, scope, payload=None, month=""):
        from cloud_sync import playback_request
        if not get_setup()["complete"]:
            raise ValueError("Complete Google setup first.")
        return playback_request(scope, payload, month)

    def song_tags(self, scope, payload=None):
        from song_tags import request_tags
        if not get_setup()["complete"]:
            raise ValueError("Complete Google setup first.")
        return request_tags(scope, payload)

    def tag_scan_plan(self, scope):
        from song_tags import scan_plan
        if not get_setup()["complete"]:
            raise ValueError("Complete Google setup first.")
        return scan_plan(scope)

    def lyrics_plan(self, scope):
        from song_tags import scan_plan
        from lyrics_store import summaries
        if not get_setup()["complete"]:
            raise ValueError("Complete Google setup first.")
        plan = scan_plan(scope)
        self._lyrics_plan[scope] = {row["cloudId"]: row for row in plan["items"]}
        return {**plan, "saved": summaries(scope)}

    def lyrics_get(self, scope, track_id):
        from lyrics_store import get
        return get(scope, track_id, manual_only=True)

    def lyrics_pilot_run(self, scope, track_id, start_seconds=35, full_reset=False):
        return self._lyrics_pilot.run(scope, track_id, start_seconds, full_reset)

    def lyrics_pilot_status(self, scope):
        return self._lyrics_pilot.status_for(scope)

    def lyrics_pilot_get(self, scope, track_id):
        return self._lyrics_pilot.get(scope, track_id)

    def lyrics_pilot_cancel(self, scope):
        return self._lyrics_pilot.cancel(scope)

    def lyrics_generate(self, scope, track_id):
        from lyrics_store import transcribe
        row = self._lyrics_plan.get(scope, {}).get(track_id)
        if not row:
            raise ValueError("No unique matching local file.")
        return transcribe(scope, track_id, row["localId"], row["bytes"])

    def lyrics_save(self, scope, track_id, lines):
        from lyrics_store import save
        return save(scope, track_id, lines)

    def lyrics_themes(self, scope):
        from lyrics_store import summaries
        return summaries(scope)

    def lyrics_clear_generated(self, scope):
        from lyrics_store import clear_generated
        return clear_generated(scope)

    def lyrics_sync_pending(self, scope):
        from lyrics_store import sync_pending
        return sync_pending(scope)

    def prefetch_cloud(self, ids):
        from cloud_backend import prefetch_tracks
        prefetch_tracks(ids)
        return True

    def display_layout(self, apply=False):
        from dataclasses import asdict
        with self._resize_lock:
            hwnd=self._hwnd()
            if not hwnd: return {}
            work,dpi=monitor_work_area(hwnd)
            scale=get_setup().get('scale',1.0)
            layout=calculate_layout(work,dpi,scale)
            signature=(work,dpi,scale)
            if apply or self._display_signature!=signature:
                if self._move_to(hwnd,layout): self._display_signature=signature
            return asdict(layout)

    def set_display_scale(self, value):
        change_setup(scale=min(1.25,max(.8,float(value))))
        return self.display_layout(True)

    @staticmethod
    def _hwnd():
        import ctypes
        from ctypes import wintypes
        user32=ctypes.windll.user32
        user32.FindWindowW.restype=wintypes.HWND
        user32.FindWindowW.argtypes=(wintypes.LPCWSTR,wintypes.LPCWSTR)
        return user32.FindWindowW(None,'WRLD')

    @staticmethod
    def _move_to(hwnd, layout):
        """Apply the monitor-relative compact layout without altering topmost."""
        import ctypes
        from ctypes import wintypes
        u=ctypes.windll.user32
        u.MoveWindow.argtypes=(wintypes.HWND,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_int,wintypes.BOOL)
        u.IsIconic.argtypes=(wintypes.HWND,)
        if u.IsIconic(hwnd): return False
        return bool(u.MoveWindow(hwnd,layout.x,layout.y,layout.width,layout.height,True))

    def version_info(self):
        return {'version': APP_VERSION, 'repository': update_support.current_repo()}

    def configure_update_repo(self, repository):
        return update_support.configure_repo(repository)

    def check_for_updates(self):
        return update_support.check_update()

    def install_update(self):
        result = update_support.download_and_stage_update()
        # Wait until the response reaches the UI before closing the WebView.
        def close_after():
            import webview
            if webview.windows: webview.windows[0].destroy()
        threading.Timer(0.9, close_after).start()
        return result

    def set_always_on_top(self, enabled):
        """Toggle topmost status without moving/resizing the frameless window."""
        import ctypes
        from ctypes import wintypes
        import webview
        if not webview.windows:
            return {'enabled': self._always_on_top, 'success': False}
        user32 = ctypes.windll.user32
        user32.FindWindowW.restype = wintypes.HWND
        user32.FindWindowW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR)
        user32.SetWindowPos.restype = wintypes.BOOL
        user32.SetWindowPos.argtypes = (
            wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
            ctypes.c_int, ctypes.c_int, wintypes.UINT
        )
        hwnd = user32.FindWindowW(None, 'WRLD')
        if not hwnd:
            return {'enabled': self._always_on_top, 'success': False}
        # HWND_TOPMOST = -1; HWND_NOTOPMOST = -2.
        # NOMOVE | NOSIZE | NOACTIVATE: preserve left anchor and size.
        success = bool(user32.SetWindowPos(
            hwnd, ctypes.c_void_p(-1 if enabled else -2), 0, 0, 0, 0, 0x0013
        ))
        if success:
            self._always_on_top = bool(enabled)
        return {'enabled': self._always_on_top, 'success': success}

    def window_action(self, action):
        import webview
        if not webview.windows: return False
        win = webview.windows[0]
        if action == 'minimize':
            # Use the native Windows window handle for a reliable taskbar minimize.
            # The WebView and audio session stay alive; only rendering is hidden.
            if sys.platform == 'win32':
                import ctypes
                from ctypes import wintypes
                user32 = ctypes.windll.user32
                user32.FindWindowW.restype = wintypes.HWND
                user32.FindWindowW.argtypes = (wintypes.LPCWSTR, wintypes.LPCWSTR)
                hwnd = user32.FindWindowW(None, 'WRLD')
                if hwnd:
                    SW_MINIMIZE = 6
                    user32.ShowWindow(hwnd, SW_MINIMIZE)
                else:
                    win.minimize()
            else:
                win.minimize()
        elif action == 'maximize':
            if self._window_maximized:
                win.restore()
            else:
                win.maximize()
            self._window_maximized = not self._window_maximized
        elif action == 'fullscreen':
            win.toggle_fullscreen()
        elif action == 'close':
            win.destroy()
        else: return False
        return True


def run_desktop() -> None:
    if sys.platform != 'win32':
        raise RuntimeError('The Windows native build must be run on Windows.')
    enable_dpi_awareness()
    setup = get_setup()  # detect migration before creating scanner/cache state
    server = create_server(native_mode=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True,
                              name='WRLD-local-music-server')
    thread.start()
    address = f'http://{HOST}:{server.server_port}/?native=1'
    try:
        import webview
        # Restrict native drag initiation to the explicit top header regions.
        # Content controls, track rows, sliders and canvas must not move the app.
        webview.settings['DRAG_REGION_DIRECT_TARGET_ONLY'] = True
        import ctypes
        from ctypes import wintypes
        work,dpi=monitor_work_area()
        layout=calculate_layout(work,dpi,setup.get('scale',1.0))
        api=NativeAPI()
        window = webview.create_window(
            'WRLD', address, js_api=api,
            width=round(layout.width*96/dpi), height=round(layout.height*96/dpi),
            min_size=(280, 420), resizable=True, frameless=True,
            easy_drag=False, shadow=False, background_color='#050505',
            text_select=False, zoomable=False,
        )

        def enforce_portrait_window():
            # Remove Windows 11's rounded native corners. The CSS is already
            # square, but DWM otherwise clips the frameless window and lets
            # desktop pixels peek through at its top and left edges.
            try:
                hwnd = api._hwnd()
                if hwnd:
                    dwm_corner_preference = ctypes.c_int(1)  # DWMWCP_DONOTROUND
                    ctypes.windll.dwmapi.DwmSetWindowAttribute(
                        hwnd, 33, ctypes.byref(dwm_corner_preference),
                        ctypes.sizeof(dwm_corner_preference)
                    )
            except (AttributeError, OSError):
                # Older Windows versions do not expose this DWM setting.
                pass
            # Keep the native frame flush with the primary screen's top-left.
            api.display_layout(True)
        # Use the built-in Windows WebView2 renderer — no browser process window.
        # Keep UI preferences such as repeat mode and volume between launches.
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        webview.start(
            enforce_portrait_window,
            gui='edgechromium',
            private_mode=False,
            storage_path=str(CONFIG_DIR / 'webview-profile'),
            debug=False,
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def main() -> int:
    if '--pilot-runtime-probe' in sys.argv:
        import numpy as np
        import onnxruntime as ort
        import soundfile as sf
        from scipy.signal import resample_poly
        assert 'CPUExecutionProvider' in ort.get_available_providers()
        assert 'WAV' in sf.available_formats()
        assert len(resample_poly(np.zeros(20), 1, 2)) == 10
        return 0
    if '--startup-probe' in sys.argv:
        # Fast packaging smoke test, without opening the music library or UI.
        # Run by both GitHub Actions and the update installer.
        import webview
        return 0
    if '--self-test' in sys.argv:
        self_test()
        return 0
    try:
        run_desktop()
        return 0
    except Exception as exc:
        alert_error(exc)
        return 1


if __name__ == '__main__':
    sys.exit(main())
