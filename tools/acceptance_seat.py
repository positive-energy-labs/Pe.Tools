"""Hold the SDK desktop test mutex across acceptance commands until teardown."""

import ctypes as c
import json
import os
import subprocess
import sys
import time
from contextlib import contextmanager
from ctypes import wintypes as w
from datetime import datetime, timedelta
from functools import cache
from pathlib import Path

WAIT_MS = 30_000
PREFIX = "Local\\Pe.Revit.Seat.TestSerial."
children = {}
# A remote job ends everything it started. Only a kept run may outlive it, or a killed job would hold the seat.
OUTLIVE_JOB = getattr(subprocess, "CREATE_BREAKAWAY_FROM_JOB", 0)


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


def desktop_target():
    """Match SeatScope.DesktopInputMutexName and SeatTestSerial.Acquire in the SDK."""
    session = w.DWORD()
    check(kernel("ProcessIdToSessionId", w.BOOL, w.DWORD, c.POINTER(w.DWORD))(
        os.getpid(), c.byref(session)))
    token = w.HANDLE()
    process = kernel("GetCurrentProcess", w.HANDLE)()
    check(api("advapi32", "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))(
        process, 0x0008, c.byref(token)))  # TOKEN_QUERY
    try:
        token_info = api("advapi32", "GetTokenInformation", w.BOOL,
                         w.HANDLE, w.INT, c.c_void_p, w.DWORD, c.POINTER(w.DWORD))
        size = w.DWORD()
        token_info(token, 1, None, 0, c.byref(size))  # TokenUser
        check(size.value)
        user = c.create_string_buffer(size.value)
        check(token_info(token, 1, user, size, c.byref(size)))
        sid_pointer = c.cast(user, c.POINTER(c.c_void_p))[0]  # TOKEN_USER.User.Sid
        sid = w.LPWSTR()
        check(api("advapi32", "ConvertSidToStringSidW", w.BOOL, c.c_void_p, c.POINTER(w.LPWSTR))(
            sid_pointer, c.byref(sid)))
        try:
            name = f"{PREFIX}{sid.value}.{session.value}"
        finally:
            kernel("LocalFree", w.HLOCAL, w.HLOCAL)(c.cast(sid, w.HLOCAL))
    finally:
        close(token)
    local = c.create_unicode_buffer(w.MAX_PATH)
    # The SDK uses the LocalApplicationData known folder, even with redirected SDK roots.
    if api("shell32", "SHGetFolderPathW", w.LONG, w.HWND, w.INT, w.HANDLE, w.DWORD, w.LPWSTR)(
            None, 0x001C, None, 0, local):
        raise OSError("Cannot resolve the desktop's LocalApplicationData folder")
    return name, Path(local.value) / "Pe.Revit.Sdk" / "test-locks" / (name.removeprefix("Local\\") + ".json")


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


def holder_description(record):
    try:
        holder = read(record)
        return f"Holder PID {holder['pid']}, test {holder['test']}, run {holder['runId']}."
    except (OSError, ValueError, TypeError, KeyError):
        return f"Holder record is unavailable at {record}."


def keep(folder, name, record, run, wait_ms):
    """The same thread owns the mutex and publishes and removes its holder record."""
    ready, release = folder / "ready.json", folder / "release"
    try:
        mutex = check(kernel("CreateMutexW", w.HANDLE, c.c_void_p, w.BOOL, w.LPCWSTR)(None, False, name))
        try:
            result = kernel("WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)(mutex, wait_ms)
            if result == 258:  # WAIT_TIMEOUT
                raise TimeoutError(f"Timed out waiting for {name}. {holder_description(record)}")
            if result not in (0, 128):  # WAIT_OBJECT_0 or WAIT_ABANDONED
                raise c.WinError(c.get_last_error())
            holder = {**identity(os.getpid()), "test": "Pe.Tools acceptance", "runId": run}
            try:
                record.parent.mkdir(parents=True, exist_ok=True)
                publish(record, holder)
                publish(ready, holder)
                while not release.exists():
                    time.sleep(0.1)
            finally:
                try:
                    if record.exists() and read(record) == holder:
                        record.unlink()
                finally:
                    kernel("ReleaseMutex", w.BOOL, w.HANDLE)(mutex)
        finally:
            close(mutex)
    except Exception as error:
        publish(folder / "error.json", str(error))
    finally:
        if release.exists():
            release.unlink()
            ready.unlink(missing_ok=True)


def seat_folder(run_root):
    return run_root / "ev" / "seat"


@contextmanager
def transition(run_root):
    """Serialize launch and teardown for the same acceptance run."""
    if os.name != "nt":
        yield
        return
    import msvcrt

    path = run_root / "ev" / "seat.transition"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as file:
        file.seek(0)
        try:
            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise SystemExit("An acceptance launch or teardown is already in progress for this run")
        yield


def reserve(run_root, run, keep=False):
    name, record = desktop_target()
    folder = seat_folder(run_root)
    folder.mkdir(parents=True, exist_ok=True)
    ready, error = folder / "ready.json", folder / "error.json"
    if ready.exists():
        holder = read(ready)
        current = identity(holder["pid"])
        if (current and all(holder[key] == value for key, value in current.items())
                and holder["runId"] == run and record.exists() and read(record) == holder):
            return
        raise SystemExit("The acceptance seat holder cannot be verified. Run acceptance teardown.")

    error.unlink(missing_ok=True)
    signal = folder / "release"
    if signal.exists():
        raise SystemExit("A previous acceptance seat request is still releasing. Retry after it settles.")
    child = subprocess.Popen(
        [sys.executable, str(Path(__file__).resolve()), str(folder), name, str(record), run, str(WAIT_MS)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP | (OUTLIVE_JOB if keep else 0),
    )
    acquired = False
    try:
        deadline = time.monotonic() + WAIT_MS / 1000 + 5
        while child.poll() is None and not ready.exists() and not error.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        acquired = ready.exists() and read(ready)["pid"] == child.pid and child.poll() is None
        if acquired:
            return
        raise SystemExit(read(error) if error.exists() else f"Could not acquire {name}.")
    finally:
        if not acquired and child.poll() is None and not error.exists():
            signal.touch()
        if child.poll() is None:
            children[folder] = child


def reserved(run_root):
    return (seat_folder(run_root) / "ready.json").exists()


def release(run_root):
    folder = seat_folder(run_root)
    ready = folder / "ready.json"
    if not ready.exists():
        return
    holder = read(ready)
    current = identity(holder["pid"])
    if not current or any(holder[key] != value for key, value in current.items()):
        # The keeper has already exited. A stale shared record is the next mutex owner's to replace.
        ready.unlink()
        return
    (folder / "release").touch()
    deadline = time.monotonic() + 5
    while ready.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    if ready.exists():
        raise SystemExit(f"The acceptance seat holder has not acknowledged release. See {folder}.")
    child = children.pop(folder, None)
    if child:
        child.wait(timeout=5)


if __name__ == "__main__":
    folder, name, record, run, wait_ms = sys.argv[1:]
    keep(Path(folder), name, Path(record), run, int(wait_ms))
