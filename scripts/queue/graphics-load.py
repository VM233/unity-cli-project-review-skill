"""One anonymous Windows GPU observation per queue heartbeat, only during a test."""
import ctypes as c
import math
import re
import sys
import time
from ctypes import wintypes as w


class Value(c.Structure):
    _fields_ = [('status', w.DWORD), ('percent', c.c_double)]


class Item(c.Structure):
    _fields_ = [('name', w.LPWSTR), ('value', Value)]


# PDH instances carry a process ID, adapter and engine. Never query an
# executable or window name. A GPU can run multiple engines concurrently.
ENGINE = re.compile(r'pid_(\d{1,10})_.{1,192}_engtype_3D(?:#\d+)?', re.I)


def peaks(rows, editors, foreground):
    external = focused = None
    for item in rows:
        value = item.value
        if value.status not in (0, 1) or not math.isfinite(value.percent) or not 0 <= value.percent <= 100:
            continue
        match = ENGINE.fullmatch(item.name or '')
        if not match:
            continue
        if external is None:
            external = 0
        pid = int(match[1])
        if not pid or pid in editors:
            continue
        external = max(external, value.percent)
        if pid == foreground:
            focused = max(focused or 0, value.percent)
    return external, focused


class Engines:
    def __init__(self):
        self.pdh = c.WinDLL('pdh.dll')
        self.query, self.counter = w.HANDLE(), w.HANDLE()
        self.open = self.pdh.PdhOpenQueryW(None, 0, c.byref(self.query)) == 0
        self.active = self.open and self.pdh.PdhAddEnglishCounterW(
            self.query, r'\GPU Engine(*)\Utilization Percentage', 0, c.byref(self.counter)) == 0

    def collect(self):
        return self.active and self.pdh.PdhCollectQueryData(self.query) == 0

    def read(self, editors, foreground):
        size, count = w.DWORD(), w.DWORD()
        query = self.pdh.PdhGetFormattedCounterArrayW
        args = (self.counter, 0x200, c.byref(size), c.byref(count))  # PDH_FMT_DOUBLE
        if (query(*args, None) & 0xffffffff) != 0x800007d2 or not 0 < size.value <= 2 * 1024 * 1024:
            return None, None
        buffer = c.create_string_buffer(size.value)
        if query(*args, buffer) or count.value > min(4096, len(buffer) // c.sizeof(Item)):
            return None, None
        return peaks((Item * count.value).from_buffer(buffer), editors, foreground)

    def close(self):
        if self.open:
            self.pdh.PdhCloseQuery(self.query)


def observe(editors):
    user = c.WinDLL('user32.dll')
    user.GetForegroundWindow.restype = w.HWND
    user.GetWindowThreadProcessId.argtypes = (w.HWND, c.POINTER(w.DWORD))
    notification = c.WinDLL('shell32.dll').SHQueryUserNotificationState
    engines = Engines()
    previous, owner = None, None
    try:
        for command in sys.stdin.buffer:
            if command.strip() != b'sample':
                break
            current = engines.collect()
            at = time.time_ns() // 1000000
            hwnd, pid, state = user.GetForegroundWindow(), w.DWORD(), c.c_int()
            if hwnd:
                user.GetWindowThreadProcessId(hwnd, c.byref(pid))
            foreign = pid.value if pid.value and pid.value not in editors else None
            # QUNS_BUSY also includes presentations. Only the exclusive
            # Direct3D signal is useful, and only outside the bound Editors.
            exclusive = bool(foreign and notification(c.byref(state)) == 0 and state.value == 3
                             and hwnd == user.GetForegroundWindow())
            peak = focus = None
            if previous and current and 0 < at - previous <= 5000:
                peak, focus = engines.read(editors, foreign if foreign == owner else None)
            print(at, previous or 0, -1 if peak is None else int(peak),
                  -1 if focus is None else int(focus), int(exclusive), flush=True)
            previous, owner = (at if current else None), foreign
    finally:
        engines.close()


if __name__ == '__main__':
    observe({int(value) for value in sys.argv[1:]})
