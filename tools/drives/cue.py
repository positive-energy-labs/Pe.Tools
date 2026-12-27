"""A small window that stays on top and tells the person watching a drive what happens now. It never takes the focus.

    python tools/drives/cue.py <process id of Revit>

Every line on stdin is JSON: {"title", "text", "limit"}. `limit` is how many seconds the step should take at most.
It says so when a step takes longer or Revit shows a dialog. It closes when stdin does.
"""
import ctypes, json, queue, sys, threading, time, tkinter
from ctypes import wintypes

user = ctypes.windll.user32
user.SetProcessDPIAware()


def dialog(pid):
    found = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(window, _):
        owner, kind, title = wintypes.DWORD(), ctypes.create_unicode_buffer(64), ctypes.create_unicode_buffer(200)
        user.GetWindowThreadProcessId(window, ctypes.byref(owner))
        if owner.value == pid and user.IsWindowVisible(window):
            user.GetClassNameW(window, kind, 64)
            user.GetWindowTextW(window, title, 200)
            if kind.value == "#32770":
                found.append(title.value or "a question")
        return True

    user.EnumWindows(each, 0)
    return found and found[0]


said = queue.Queue()
threading.Thread(target=lambda: [said.put(json.loads(line)) for line in sys.stdin] and None or said.put(None), daemon=True).start()
root = tkinter.Tk()
root.overrideredirect(True)
width, height = root.winfo_screenwidth(), root.winfo_screenheight()
box = (round(width * .32), round(height * .13))
root.geometry(f"{box[0]}x{box[1]}+{width - box[0] - round(width * .01)}+{round(height * .17)}")
root.configure(bg="#ffd84d")
title = tkinter.Label(root, bg="#ffd84d", fg="#111", font=("Segoe UI", 20, "bold"), anchor="w")
text = tkinter.Label(root, bg="#ffd84d", fg="#111", font=("Segoe UI", 16), anchor="nw", justify="left", wraplength=round(box[0] * .94))
title.pack(fill="x", padx=24, pady=(14, 0))
text.pack(fill="both", expand=True, padx=24, pady=(4, 12))
root.update()
window = user.GetAncestor(root.winfo_id(), 2)
user.SetWindowLongW(window, -20, user.GetWindowLongW(window, -20) | 0x08000000 | 0x00000008 | 0x00000080)
now, since = {"title": "", "text": ""}, time.monotonic()


def tick():
    global now, since
    while not said.empty():
        now, since = said.get(), time.monotonic()
        if now is None:
            return root.destroy()
    asked = dialog(int(sys.argv[1]))
    late = now.get("limit") and time.monotonic() - since > now["limit"]
    title["text"] = "Stopped" if asked else now["title"]
    text["text"] = (f'Revit is asking "{asked}". Go back to T3 Code.' if asked else
                    f"{now['text']}\nSlower than expected, still working." if late else now["text"])
    placed = user.SetWindowPos(window, wintypes.HWND(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x0040)
    if not placed:
        print("the cue window could not be put on top", file=sys.stderr, flush=True)
    root.after(500, tick)


root.after(100, tick)
root.mainloop()
