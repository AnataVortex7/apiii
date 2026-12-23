"""Gives memory back quickly: drops the OS page cache of temp / cache files and trims free heap.

A file that was just downloaded or read stays in RAM (page cache) even after the request is over.
Every MEMCLEAN_SECONDS this flushes such files to disk and tells the kernel to forget them.
The files themselves are not touched. MEMCLEAN_SECONDS=0 switches it off."""
import ctypes, os, tempfile, threading, time

SECONDS = float(os.environ.get("MEMCLEAN_SECONDS", "3") or 0)
_T = tempfile.gettempdir()
DIRS = [os.environ.get("CACHE_DIR", "/var/tmp/tg_cache"), os.environ.get("TMP_DL_DIR", "/tmp/tg_dl"),
        os.path.join(_T, "tgcache"), os.path.join(_T, "tgup"),
        os.path.join(os.environ.get("DATA_DIR", "/data"), "cache")]    # not the rest of /data: databases are read often
_seen = {}                                   # path -> (size, mtime) already written to disk


def drop(path, flush=True):
    fd = os.open(path, os.O_RDONLY)
    try:
        if flush:
            os.fdatasync(fd)                 # unwritten pages cannot be dropped
        os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    finally:
        os.close(fd)


def sweep():
    alive = set()
    for top in DIRS:
        for root, _, names in os.walk(top):
            for n in names:
                p = os.path.join(root, n)
                try:
                    st = os.stat(p)
                    alive.add(p)
                    sig = (st.st_size, st.st_mtime)
                    # always drop (a cached file may have been read again); flush only if it changed
                    drop(p, _seen.get(p) != sig)
                    _seen[p] = sig
                except OSError:
                    pass
    for p in [p for p in _seen if p not in alive]:
        _seen.pop(p, None)


def start():
    if SECONDS <= 0 or not hasattr(os, "posix_fadvise"):
        return
    try:
        trim = ctypes.CDLL("libc.so.6").malloc_trim
    except (OSError, AttributeError):
        trim = None

    def run():
        n = 0
        while True:
            time.sleep(SECONDS)
            try:
                sweep()
                n += 1
                if trim and n % 6 == 0:      # about every 30 s: freed memory goes back to the OS
                    trim(0)
            except Exception as e:
                print(f"[memclean] {e}", flush=True)

    threading.Thread(target=run, daemon=True, name="memclean").start()
