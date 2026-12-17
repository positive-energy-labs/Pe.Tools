"""Slot and backend-host steps for a hold that is not driven by run.py or verbs.py (for example `pe-revit test`).

    python tools/space-proof/slot.py take "<what>"     ORDER's first line must be PE_PROOF_SESSION; mkdir the slot, delete that line, write holder
    python tools/space-proof/slot.py host-start        backend-only host for this checkout (reused by session start)
    python tools/space-proof/slot.py host-stop         stop this checkout's host stack
    python tools/space-proof/slot.py release "<what>"  remove holder/owner and the slot dir, log RELEASE
"""
import datetime, os, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHECKOUT = HERE.parents[1]
ROOT = Path(subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=CHECKOUT, capture_output=True, text=True).stdout.strip()).resolve().parent
LOCK = ROOT / ".artifacts" / "locks" / "revit-slot-1"
ORDER = LOCK.parent / "ORDER"
SID = os.environ.get("PE_PROOF_SESSION", "probe-h")


def utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def slot_log(message):
    with (LOCK.parent / "QUEUE.txt").open("a", encoding="utf8") as stream:
        stream.write(f"\n{SID} {CHECKOUT.name} {utc()}: {message}\n")


def acquire_slot():
    # ORDER is the sole admission authority. QUEUE.txt is only the human log.
    lines = ORDER.read_text(encoding="utf-8-sig").splitlines()
    if not lines or lines[0] != SID:
        raise RuntimeError(f"Not {SID}'s turn: ORDER starts with {lines[:1]}")
    LOCK.mkdir()  # atomic; never adopt another owner's directory
    try:
        lines = ORDER.read_text(encoding="utf-8-sig").splitlines()
        if not lines or lines[0] != SID:
            raise RuntimeError("ORDER changed before acquisition; no session started")
        ORDER.write_text("\n".join(lines[1:]) + ("\n" if len(lines) > 1 else ""), encoding="utf8")
    except Exception:
        LOCK.rmdir()  # this call's newly created, still-empty directory only
        raise
    (LOCK / "holder").write_text(f"{SID} harness {CHECKOUT.name} {utc()}\n")
    slot_log("TAKING slot-1")




def main():
    sys.path.insert(0, str(HERE))
    import run as R  # noqa: PLC0415  (host start/stop only; the slot order above needs no Revit harness)

    cmd = sys.argv[1]
    what = sys.argv[2] if len(sys.argv) > 2 else ""
    if cmd == "take":
        acquire_slot()
        (LOCK / "holder").write_text(f"{SID} {CHECKOUT} {utc()} {what}\n")
        print("slot taken")
    elif cmd == "host-start":
        R.ensure_backend_host()
        print("host pid", R.service_pid())
    elif cmd == "host-stop":
        print("stopped", R.stop_dev_host())
    elif cmd == "release":
        for f in ("owner.txt", "holder"):
            (LOCK / f).unlink(missing_ok=True)
        LOCK.rmdir()
        slot_log(f"RELEASE slot-1; {what}")
        print("slot released")


if __name__ == "__main__":
    main()
