"""One reading of every process that belongs to Herdr, as JSON on stdout.

Counters are cumulative (CPU seconds, disk bytes); the mod subtracts two
readings to get rates. Standard library only, and Python 3.9 compatible, since
it runs with macOS's own python3. On other machines the mod sends this source
with `python3 -c`. It reads; it never signals or writes anything.

usage: sampler.py [--home <herdr-app home>]   (--home adds the mods' disk use)
"""
import ctypes
import json
import os
import re
import subprocess
import sys
import time

MAC = sys.platform == "darwin"
APP_PATH = "/Herdr.app/Contents/MacOS/Herdr"


def process_table():
    """pid -> {ppid, args} for everything the system lists."""
    out = subprocess.run(["ps", "-axww", "-o", "pid=,ppid=,uid=,args="] if MAC
                         else ["ps", "-eww", "-o", "pid=,ppid=,uid=,args="],
                         stdout=subprocess.PIPE).stdout.decode("utf-8", "replace")
    table = {}
    for line in out.splitlines():
        parts = line.split(None, 3)
        if len(parts) == 4:
            table[int(parts[0])] = {"ppid": int(parts[1]), "uid": int(parts[2]), "args": parts[3]}
    return table


def role_of(args):
    """"app" or "core" for Herdr's own programs, else None."""
    if args.split(" --")[0].endswith(APP_PATH):
        return "app"
    # The core's path holds a space on macOS ("Herdr Core.app").
    if re.match(r"^(/.*/)?herdr-core( |$)", args):
        return "core"
    if re.match(r"^(\S*/)?herdr-app$", args):
        return "app"
    return None


class Mac:
    def __init__(self):
        self.lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        ratio = (ctypes.c_uint32 * 2)()
        self.lib.mach_timebase_info(ctypes.byref(ratio))
        self.seconds = ratio[0] / ratio[1] / 1e9
        self.usage = (ctypes.c_uint64 * 40)()
        self.buffer = ctypes.create_string_buffer(1 << 20)
        self.now = self.lib.mach_absolute_time
        self.now.restype = ctypes.c_uint64

    def read(self, pid):
        # rusage_info_v2: 16 bytes of uuid, then 64-bit fields in header order.
        u = self.usage
        if self.lib.proc_pid_rusage(pid, 2, ctypes.byref(u)) != 0:
            return None
        return {
            "cpu": (u[2] + u[3]) * self.seconds,
            "childCpu": (u[12] + u[13]) * self.seconds,
            "mem": u[9],
            "read": u[18],
            "written": u[19],
            "start": u[10],
            "age": (self.now() - u[10]) * self.seconds,
        }

    def terminal(self, pid):
        mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
        size = ctypes.c_size_t(len(self.buffer))
        if self.lib.sysctl(mib, 3, self.buffer, ctypes.byref(size), None, 0) != 0:
            return None
        return terminal_in(ctypes.string_at(self.buffer, size.value))


class Linux:
    def __init__(self):
        self.tick = os.sysconf("SC_CLK_TCK")
        self.page = os.sysconf("SC_PAGE_SIZE")
        with open("/proc/uptime") as f:
            self.uptime = float(f.read().split()[0])

    def read(self, pid):
        try:
            with open("/proc/%d/stat" % pid) as f:
                s = f.read().rsplit(")", 1)[1].split()
        except (OSError, IndexError):
            return None
        io = {}
        try:
            with open("/proc/%d/io" % pid) as f:
                io = dict(line.strip().split(": ") for line in f)
        except (OSError, ValueError):
            pass
        return {
            "cpu": (int(s[11]) + int(s[12])) / self.tick,
            "childCpu": (int(s[13]) + int(s[14])) / self.tick,
            "mem": int(s[21]) * self.page,
            "read": int(io["read_bytes"]) if "read_bytes" in io else None,
            "written": int(io["write_bytes"]) if "write_bytes" in io else None,
            "start": int(s[19]),
            "age": self.uptime - int(s[19]) / self.tick,
        }

    def terminal(self, pid):
        try:
            with open("/proc/%d/environ" % pid, "rb") as f:
                return terminal_in(f.read())
        except OSError:
            return None


def terminal_in(blob):
    """The HC_TERMINAL_ID in a process's environment. Nothing else leaves here."""
    found = re.search(rb"\0HC_TERMINAL_ID=([A-Za-z0-9_-]+)\0", b"\0" + blob + b"\0")
    return found.group(1).decode() if found else None


def collect():
    table = process_table()
    children = {}
    for pid, p in table.items():
        children.setdefault(p["ppid"], []).append(pid)

    # This reading is itself a child of the app: leave it and its `ps` out.
    skip = {os.getpid()}
    inside = {}
    roots = [pid for pid, p in table.items() if role_of(p["args"])]
    stack = list(roots)
    while stack:
        pid = stack.pop()
        if pid in inside or pid in skip:
            continue
        inside[pid] = True
        stack.extend(children.get(pid, []))

    system = Mac() if MAC else Linux()
    processes = []
    for pid, p in table.items():
        detached = None
        if pid not in inside:
            # Started in a Herdr terminal, then left its tree (a daemon, a
            # server whose shell ended). Only readable for the same user.
            if pid in skip or p["ppid"] in skip or p["uid"] != os.getuid():
                continue
            detached = system.terminal(pid)
            if not detached:
                continue
        usage = system.read(pid)
        if usage is None:
            continue
        usage.update(pid=pid, ppid=p["ppid"], args=p["args"][:240],
                     role=role_of(p["args"]), detached=detached)
        processes.append(usage)
    return processes


def folder_size(path):
    total = 0
    for base, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(base, name)).st_size
            except OSError:
                pass
    return total


def timers(folder):
    """Intervals of the repeating timers a mod's source declares, in ms."""
    found = []
    for name in sorted(os.listdir(folder)):
        if not name.endswith(".js") or name.endswith(".test.js"):
            continue
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as f:
                source = f.read()
        except (OSError, UnicodeDecodeError):
            continue
        for value in re.findall(r"timer\.every\(\s*([\w$]+)", source):
            if not value[0].isdigit():
                const = re.search(r"\bconst\s+" + re.escape(value) + r"\s*=\s*([\d_]+)\s*[;\n]", source)
                value = const.group(1) if const else ""
            value = value.replace("_", "")
            if value.isdigit():
                found.append(int(value))
    return sorted(found)


def mods(home):
    """What each installed mod keeps on disk, and how often it wakes up."""
    result = {}
    base = os.path.join(home, "mods")
    for name in sorted(os.listdir(base)):
        folder = os.path.join(base, name)
        if os.path.isdir(folder):
            data = os.path.join(home, "data", name)
            result[name] = {"data": folder_size(data) if os.path.isdir(data) else 0,
                            "timers": timers(folder)}
    shared = {"size": 0, "keys": []}
    path = os.path.join(home, "shared.json")
    try:
        shared["size"] = os.path.getsize(path)
        with open(path, encoding="utf-8") as f:
            content = json.load(f)
        sizes = [(key, len(json.dumps(value))) for key, value in content.items()]
        shared["keys"] = sorted(sizes, key=lambda item: -item[1])[:5]
    except (OSError, ValueError, AttributeError):
        pass
    return {"mods": result, "shared": shared}


def main():
    reading = {"processes": collect(), "t": time.time()}
    if "--home" in sys.argv:
        reading["storage"] = mods(sys.argv[sys.argv.index("--home") + 1])
    json.dump(reading, sys.stdout)


if __name__ == "__main__":
    main()
