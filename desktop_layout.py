"""Monitor-relative WRLD geometry, expressed in physical Windows pixels."""
from dataclasses import dataclass

@dataclass(frozen=True)
class Layout:
    x: int
    y: int
    width: int
    height: int
    column: int
    css_column: float
    dpi: int

def calculate_layout(work, dpi=96, scale=1.0, expanded=False):
    left, top, right, bottom = map(int, work)
    available_w, height = max(1, right-left), max(1, bottom-top)
    dpi = max(96, int(dpi or 96))
    scale = min(1.25, max(.8, float(scale)))
    # Preserve the original 400:1080 proportion, but keep a usable column.
    minimum = round(320*dpi/96)
    column = min(max(1, available_w//2), max(minimum, round(height*400/1080*scale)))
    return Layout(left, top, column*(2 if expanded else 1), height,
                  column, column*96/dpi, dpi)

def enable_dpi_awareness():
    import ctypes
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except (AttributeError, OSError):
        try: ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except (AttributeError, OSError): pass

def monitor_work_area(hwnd=None):
    import ctypes
    from ctypes import wintypes
    u=ctypes.windll.user32
    class MONITORINFO(ctypes.Structure):
        _fields_=[('cbSize',wintypes.DWORD),('rcMonitor',wintypes.RECT),
                  ('rcWork',wintypes.RECT),('dwFlags',wintypes.DWORD)]
    u.MonitorFromWindow.argtypes=[wintypes.HWND,wintypes.DWORD]
    u.MonitorFromWindow.restype=wintypes.HMONITOR
    u.GetMonitorInfoW.argtypes=[wintypes.HMONITOR,ctypes.POINTER(MONITORINFO)]
    u.GetMonitorInfoW.restype=wintypes.BOOL
    monitor=u.MonitorFromWindow(hwnd,2 if hwnd else 1)
    info=MONITORINFO();info.cbSize=ctypes.sizeof(info)
    if not u.GetMonitorInfoW(monitor,ctypes.byref(info)):
        raise OSError('Monitor work area unavailable')
    rect=info.rcWork
    dpi=96
    try:
        ctypes.windll.shcore.GetDpiForMonitor.argtypes=[wintypes.HMONITOR,ctypes.c_int,ctypes.POINTER(wintypes.UINT),ctypes.POINTER(wintypes.UINT)]
        x,y=wintypes.UINT(),wintypes.UINT()
        if ctypes.windll.shcore.GetDpiForMonitor(monitor,0,ctypes.byref(x),ctypes.byref(y))==0:
            dpi=x.value
    except (AttributeError,OSError): pass
    if hwnd:
        try:
            u.GetDpiForWindow.argtypes=[wintypes.HWND]
            dpi=u.GetDpiForWindow(hwnd) or dpi
        except (AttributeError,OSError): pass
    return (rect.left,rect.top,rect.right,rect.bottom),dpi
