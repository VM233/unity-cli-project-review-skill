"""One anonymous Windows GPU observation per queue heartbeat, only during a test."""
import ctypes as c
import math
import os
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


class Counters(c.Structure):
    # PROCESS_MEMORY_COUNTERS_EX. PrivateUsage is process commit, not RAM.
    _fields_ = [('size', w.DWORD), ('faults', w.DWORD), ('peak', c.c_size_t),
                ('working', c.c_size_t), ('quota_and_pagefile', c.c_size_t * 6),
                ('private', c.c_size_t)]


class Available(c.Structure):
    _fields_ = [('size', w.DWORD), ('load', w.DWORD), ('total', c.c_ulonglong),
                ('free', c.c_ulonglong), ('unused', c.c_ulonglong * 5)]


class Memory:
    def __init__(self, started):
        self.started = started
        self.api = c.WinDLL('kernel32.dll')
        self.api.OpenProcess.restype = w.HANDLE
        self.api.OpenProcess.argtypes = (w.DWORD, w.BOOL, w.DWORD)
        self.pdh = c.WinDLL('pdh.dll')
        self.query, self.counter = w.HANDLE(), w.HANDLE()
        self.open = self.pdh.PdhOpenQueryW(None, 0, c.byref(self.query)) == 0
        self.active = self.open and self.pdh.PdhAddEnglishCounterW(
            self.query, r'\Memory\Pages Input/sec', 0, c.byref(self.counter)) == 0
        self.last = None

    def editor(self, pid):
        # Limited query + SYNCHRONIZE for a zero-time exit check. Never
        # retain handles, enumerate processes or read Editor address space.
        if not 0 < pid <= 0xffffffff:
            return -1, -1
        handle = w.HANDLE(self.api.OpenProcess(0x101000, False, pid))
        if not handle:
            return -1, -1
        try:
            times = [w.FILETIME() for _ in range(4)]
            if not self.api.GetProcessTimes(handle, *(c.byref(v) for v in times)):
                return -1, -1
            created = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
            if not 0 < created // 10000 - 11644473600000 <= self.started:
                return -1, -1
            data = Counters(c.sizeof(Counters))
            if (self.api.K32GetProcessMemoryInfo(handle, c.byref(data), data.size)
                    and self.api.WaitForSingleObject(handle, 0) == 258):  # WAIT_TIMEOUT
                return data.working >> 20, data.private >> 20
            return -1, -1
        finally:
            self.api.CloseHandle(handle)

    def sample(self, at, editors):
        pages = -1
        if self.active and self.pdh.PdhCollectQueryData(self.query) == 0:
            if self.last and 0 < at - self.last <= 5000:
                rate = Value()
                if (self.pdh.PdhGetFormattedCounterValue(self.counter, 0x200, None, c.byref(rate)) == 0
                        and rate.status in (0, 1) and math.isfinite(rate.percent) and rate.percent >= 0):
                    pages = round(rate.percent)
            self.last = at
        else:
            self.last = None
        system = Available(c.sizeof(Available))
        free = system.free >> 20 if self.api.GlobalMemoryStatusEx(c.byref(system)) else -1
        return [pages, free, *(v for pid in editors for v in self.editor(pid))]

    def close(self):
        if self.open:
            self.pdh.PdhCloseQuery(self.query)


def observe(editors):
    user = c.WinDLL('user32.dll')
    user.GetForegroundWindow.restype = w.HWND
    user.GetWindowThreadProcessId.argtypes = (w.HWND, c.POINTER(w.DWORD))
    notification = c.WinDLL('shell32.dll').SHQueryUserNotificationState
    engines = Engines()
    # Existing workers which have not loaded the new reader still get the
    # five-field response. Memory collection cannot invalidate GPU evidence.
    started = os.getenv('EDITOR_SAMPLE_FROM')
    memory = None
    if started:
        try:
            memory = Memory(int(started))
        except (OSError, AttributeError, ValueError):
            pass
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
            extra = []
            if memory:
                try:
                    extra = memory.sample(at, editors)
                except (OSError, AttributeError, ValueError, OverflowError):
                    memory.close()
                    memory = None
            print(at, previous or 0, -1 if peak is None else int(peak),
                  -1 if focus is None else int(focus), int(exclusive), *extra, flush=True)
            previous, owner = (at if current else None), foreign
    finally:
        engines.close()
        if memory:
            memory.close()


if __name__ == '__main__':
    observe([int(value) for value in sys.argv[1:]])
