"""Which processes an acceptance run started: exact Windows process identities, and one launch or teardown at a time per run."""

import ctypes as c
import json
import os
from contextlib import contextmanager
from ctypes import wintypes as w
from datetime import datetime, timedelta
from functools import cache


@cache
def api(library, name, result, *args):
    fn = getattr(c.WinDLL(library, use_last_error=True), name)
    fn.restype, fn.argtypes = result, args
    return fn


def kernel(name, result, *args):
    return api("kernel32", name, result, *args)


def check(result):
    if not result:
        raise c.WinError(c.get_last_error())
    return result


def close(handle):
    kernel("CloseHandle", w.BOOL, w.HANDLE)(handle)


def identity(pid):
    process = kernel("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)(0x1000, False, pid)
    if not process:
        if c.get_last_error() == 87:  # ERROR_INVALID_PARAMETER: no such PID
            return None
        check(process)
    try:
        started, ended, kernel_time, user_time = (w.FILETIME() for _ in range(4))
        check(kernel("GetProcessTimes", w.BOOL, w.HANDLE, *(c.POINTER(w.FILETIME),) * 4)(
            process, *(c.byref(value) for value in (started, ended, kernel_time, user_time))))
        if ended.dwHighDateTime or ended.dwLowDateTime:
            return None
        ticks = (started.dwHighDateTime << 32) | started.dwLowDateTime
        seconds, fraction = divmod(ticks, 10_000_000)
        instant = datetime(1601, 1, 1) + timedelta(seconds=seconds)
        image = c.create_unicode_buffer(32768)
        size = w.DWORD(len(image))
        check(kernel("QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))(
            process, 0, image, c.byref(size)))
        return {"pid": pid, "image": image.value, "processStartUtc": f"{instant.isoformat()}.{fraction:07}Z"}
    finally:
        close(process)


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def publish(path, value):
    temp = path.with_suffix(".tmp")
    try:
        temp.write_text(json.dumps(value), encoding="utf-8")
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


@contextmanager
def transition(run_root):
    """Serialize launch and teardown for the same acceptance run."""
    if os.name != "nt":
        yield
        return
    import msvcrt

    path = run_root / "ev" / "launch.transition"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as file:
        file.seek(0)
        try:
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise SystemExit("An acceptance launch or teardown is already in progress for this run")
        yield
