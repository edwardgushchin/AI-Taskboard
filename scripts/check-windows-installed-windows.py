"""Run the installed NSIS update with a Win32 window and foreground observer."""

import ctypes as c
from ctypes import wintypes as w
import json
from pathlib import Path
import re
import subprocess
import sys
import time


def bind(dll, name, result, *arguments):
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = arguments
    return function


class ProcessEntry(c.Structure):
    _fields_ = [
        ("size", w.DWORD), ("usage", w.DWORD), ("pid", w.DWORD),
        ("heap", c.c_size_t), ("module", w.DWORD), ("threads", w.DWORD),
        ("parent", w.DWORD), ("priority", w.LONG), ("flags", w.DWORD),
        ("executable", w.WCHAR * 260),
    ]


user = c.WinDLL("user32", use_last_error=True)
kernel = c.WinDLL("kernel32", use_last_error=True)
snapshot = bind(kernel, "CreateToolhelp32Snapshot", w.HANDLE, w.DWORD, w.DWORD)
first_process = bind(kernel, "Process32FirstW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
next_process = bind(kernel, "Process32NextW", w.BOOL, w.HANDLE, c.POINTER(ProcessEntry))
close_handle = bind(kernel, "CloseHandle", w.BOOL, w.HANDLE)
open_process = bind(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
file_time = c.POINTER(w.FILETIME)
process_times = bind(kernel, "GetProcessTimes", w.BOOL, w.HANDLE, file_time, file_time, file_time, file_time)
foreground = bind(user, "GetForegroundWindow", w.HWND)
is_visible = bind(user, "IsWindowVisible", w.BOOL, w.HWND)
get_pid = bind(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
list_callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
enum_windows = bind(user, "EnumWindows", w.BOOL, list_callback, w.LPARAM)
event_callback = c.WINFUNCTYPE(
    None, w.HANDLE, w.DWORD, w.HWND, w.LONG, w.LONG, w.DWORD, w.DWORD
)
set_hook = bind(
    user, "SetWinEventHook", w.HANDLE, w.DWORD, w.DWORD, w.HMODULE,
    event_callback, w.DWORD, w.DWORD, w.DWORD,
)
unhook = bind(user, "UnhookWinEvent", w.BOOL, w.HANDLE)
peek_message = bind(user, "PeekMessageW", w.BOOL, c.POINTER(w.MSG), w.HWND, w.UINT, w.UINT, w.UINT)


def process_table():
    handle = snapshot(2, 0)
    if handle == c.c_void_p(-1).value:
        raise c.WinError(c.get_last_error())
    try:
        item = ProcessEntry(size=c.sizeof(ProcessEntry))
        if not first_process(handle, c.byref(item)):
            raise c.WinError(c.get_last_error())
        table = {}
        while True:
            table[item.pid] = (item.parent, item.executable)
            if not next_process(handle, c.byref(item)):
                return table
    finally:
        close_handle(handle)


def owner(window):
    pid = w.DWORD()
    get_pid(window, c.byref(pid))
    return pid.value


def started(pid):
    handle = open_process(0x1000, False, pid)
    if not handle:
        return None
    try:
        created, exited, kernel_time, user_time = (w.FILETIME() for _ in range(4))
        if process_times(handle, c.byref(created), c.byref(exited), c.byref(kernel_time), c.byref(user_time)):
            return (created.dwHighDateTime << 32) + created.dwLowDateTime
        return None
    finally:
        close_handle(handle)




SYSTEM_FOREGROUND = 3
OBJECT_SHOW = 0x8002
INSTALLED_EXE = re.compile(r"AI Taskboard QA [0-9a-f]{8}\.exe", re.IGNORECASE)


def run(artifacts):
    observations = {}
    visible = set()
    foreground_events = set()
    samples = 0

    def sample_processes():
        active = set()
        for pid, (parent, executable) in process_table().items():
            if INSTALLED_EXE.fullmatch(executable):
                creation = started(pid)
                if creation:
                    active.add(pid)
                    if pid not in observations or observations[pid]["creation"] != creation:
                        observations[pid] = {
                            "pid": pid,
                            "parent": parent,
                            "executable": executable,
                            "creation": creation,
                            "windows": set(),
                            "samples": 0,
                        }
        return active

    @event_callback
    def observe(_, event, window, object_id, child_id, _thread, _time):
        if not window or object_id != 0 or child_id != 0:
            return
        pid = owner(window)
        if pid not in observations:
            sample_processes()
        if pid in observations and started(pid) == observations[pid]["creation"]:
            if event == SYSTEM_FOREGROUND:
                foreground_events.add((pid, window))
            elif event == OBJECT_SHOW:
                visible.add((pid, window))

    hooks = []
    try:
        for event in (SYSTEM_FOREGROUND, OBJECT_SHOW):
            hook = set_hook(event, event, None, observe, 0, 0, 0)
            if not hook:
                raise c.WinError(c.get_last_error())
            hooks.append(hook)
        before = foreground()
        check = subprocess.Popen(
            ["node", "scripts/check-update-install.mjs", "--poll", "--artifacts", str(artifacts)],
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        message = w.MSG()
        while True:
            active = sample_processes()
            for pid in active:
                observations[pid]["samples"] += 1

            @list_callback
            def visit(window, _):
                pid = owner(window)
                if pid in active:
                    observations[pid]["windows"].add(window)
                    if is_visible(window):
                        visible.add((pid, window))
                return True

            enum_windows(visit, 0)
            current = foreground()
            if current and owner(current) in active:
                foreground_events.add((owner(current), current))
            while peek_message(c.byref(message), None, 0, 0, 1):
                pass
            samples += 1
            if check.poll() is not None:
                break
            time.sleep(0.04)
    finally:
        for hook in hooks:
            unhook(hook)

    report_path = artifacts / "update-poll-report.json"
    update = json.loads(report_path.read_text("utf-8")) if report_path.exists() else {}
    before_pid = update.get("before", {}).get("pid")
    after_pid = update.get("after", {}).get("pid")
    old_observed = bool(before_pid in observations and observations[before_pid]["windows"])
    new_observed = bool(after_pid in observations and observations[after_pid]["windows"])
    evidence = {
        "sha": subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
        "python": sys.version.split()[0],
        "updateExitCode": check.returncode,
        "samples": samples,
        "foregroundBefore": before,
        "foregroundAfter": foreground(),
        "beforePid": before_pid,
        "afterPid": after_pid,
        "visibleWindows": sorted(visible),
        "foregroundWindows": sorted(foreground_events),
        "processes": [{**item, "windows": sorted(item["windows"])} for item in observations.values()],
        "remainingProcesses": sorted(active),
    }
    evidence["passed"] = (
        check.returncode == 0
        and update.get("result") == "passed"
        and update.get("cleanupScratchRemoved") is True
        and before_pid != after_pid
        and old_observed and new_observed
        and not visible and not foreground_events and not active
    )
    (artifacts / "windows.json").write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print("Installed client HWND/foreground observation:", "passed" if evidence["passed"] else "failed")
    return 0 if evidence["passed"] else 1


if __name__ == "__main__":
    destination = Path(sys.argv[1]).resolve()
    destination.mkdir(parents=True, exist_ok=True)
    sys.exit(run(destination))
