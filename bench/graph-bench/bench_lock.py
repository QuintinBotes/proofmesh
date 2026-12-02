"""The shared benchmark lock: a bounded wait that names its holder, and a holder that does not outlive its parent (#818)."""

import contextlib
import fcntl
import os
from pathlib import Path
import signal
import sys
import threading
import time


def _holder(handle):
    handle.seek(0)
    return handle.read().strip() or "an unknown holder (the lock file names none)"


def _release_with_parent(parent):
    # shortcut: polls once a second and ends only this process, not containers it started; upgrade if orphaned docker runs appear.
    while os.getppid() == parent:
        time.sleep(1)
    os.kill(os.getpid(), signal.SIGTERM)


@contextlib.contextmanager
def bench_lock():
    lock = Path(os.environ.get("PROOFMESH_BENCH_LOCK") or Path.home() / ".cache/agent-locks/proofmesh-bench")
    wait = float(os.environ.get("PROOFMESH_BENCH_LOCK_WAIT", 600))
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open("a+") as handle:
        start = time.monotonic()
        reported = start
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                now = time.monotonic()
                if now - start >= wait:
                    raise SystemExit(f"Gave up after {wait:g} s waiting for {lock}, held by: {_holder(handle)}. "
                                     "Set PROOFMESH_BENCH_LOCK_WAIT to wait longer or PROOFMESH_BENCH_LOCK to use another lock file.")
                if now - reported >= 60:
                    reported = now
                    print(f"Waiting for {lock}, held by: {_holder(handle)}", file=sys.stderr, flush=True)
                time.sleep(min(0.2, max(0.0, wait - (now - start))))
        handle.seek(0)
        handle.truncate()
        started = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        handle.write(f"pid {os.getpid()}, started {started}, command: {' '.join(sys.argv)}\n")
        handle.flush()
        threading.Thread(target=_release_with_parent, args=(os.getppid(),), daemon=True).start()
        yield


if __name__ == "__main__":
    # python3 bench_lock.py COMMAND [ARG...]: runs the command while holding the lock (run-large.sh table).
    import subprocess
    with bench_lock():
        sys.exit(subprocess.call(sys.argv[1:]))
