"""How much memory this service has and uses, for the server to slow down its jobs before the memory runs out.

The memory of the container when it has a limit (cgroup v2, else v1), else of the machine; in use means without the
page cache the kernel gives back when it needs to (as `docker stats` counts it). Pressure is the share of time tasks
waited for memory over the last 10 seconds (PSI), of the container or else the machine, when the kernel tells it.
"""

import os
from pathlib import Path

from typing_extensions import TypedDict

# cgroup v1 reports "no limit" as the largest multiple of the page size
_UNLIMITED = 1 << 60


class Memory(TypedDict):
    used: int
    limit: int
    source: str  # cgroup2, cgroup1 or meminfo


class Pressure(TypedDict):
    some: float
    full: float


class Resources(TypedDict):
    memory: Memory | None
    pressure: Pressure | None
    # the swap this service may still use: free swap, within the swap limit of its container (cgroup v2)
    swap: int | None
    # the cores it may use: those it may run on, fewer with a quota of its container
    cores: float
    # the processes the kernel killed as memory ran out, of the container or else the machine (see read_oom_kills)
    oomKills: int | None
    # the boot of the machine it runs on: the server tells by it whether they share a machine
    bootId: str | None


class OutOfMemory(MemoryError):
    """The memory ran out for work of this service that did not end it (a child process killed, an allocation failed)"""


def is_out_of_memory(error: BaseException) -> bool:
    """Whether `error` is memory running out: Python's MemoryError, or ONNX Runtime failing to allocate"""
    if isinstance(error, MemoryError):
        return True
    message = str(error)
    return "Failed to allocate memory" in message or "bad_alloc" in message


def _read(path: Path) -> str | None:
    try:
        return path.read_text()
    except OSError:
        return None


def _stat(text: str | None) -> dict[str, int]:
    values: dict[str, int] = {}
    for line in (text or "").splitlines():
        key, _, value = line.partition(" ")
        if value.strip().isdigit():
            values[key] = int(value)
    return values


def _cgroup2(root: Path) -> Memory | None:
    folder = root / "sys/fs/cgroup"
    limit, current = _read(folder / "memory.max"), _read(folder / "memory.current")
    if limit is None or current is None or limit.strip() == "max":
        return None
    cache = _stat(_read(folder / "memory.stat")).get("inactive_file", 0)
    return {"used": max(int(current) - cache, 0), "limit": int(limit), "source": "cgroup2"}


def _cgroup1(root: Path) -> Memory | None:
    folder = root / "sys/fs/cgroup/memory"
    limit, usage = _read(folder / "memory.limit_in_bytes"), _read(folder / "memory.usage_in_bytes")
    if limit is None or usage is None or int(limit) >= _UNLIMITED:
        return None
    cache = _stat(_read(folder / "memory.stat")).get("total_inactive_file", 0)
    return {"used": max(int(usage) - cache, 0), "limit": int(limit), "source": "cgroup1"}


def _meminfo(root: Path) -> Memory | None:
    values = _meminfo_values(root)
    if "MemTotal" not in values or "MemAvailable" not in values:
        return None
    return {"used": values["MemTotal"] - values["MemAvailable"], "limit": values["MemTotal"], "source": "meminfo"}


def _pressure(root: Path) -> Pressure | None:
    for path in (root / "sys/fs/cgroup/memory.pressure", root / "proc/pressure/memory"):
        text = _read(path)
        if not text:
            continue
        found: dict[str, float] = {}
        for line in text.splitlines():
            kind, *fields = line.split()
            averages = dict(field.split("=", 1) for field in fields if "=" in field)
            if "avg10" in averages:
                found[kind] = float(averages["avg10"])
        if "some" in found:
            return {"some": found["some"], "full": found.get("full", 0.0)}
    return None


def _meminfo_values(root: Path) -> dict[str, int]:
    values: dict[str, int] = {}
    for line in (_read(root / "proc/meminfo") or "").splitlines():
        key, _, value = line.partition(":")
        if value.strip().endswith("kB"):
            values[key] = int(value.split()[0]) * 1024
    return values


def read_swap(root: Path = Path("/")) -> int | None:
    free = _meminfo_values(root).get("SwapFree")
    if free is None:
        return None
    folder = root / "sys/fs/cgroup"
    limit, current = _read(folder / "memory.swap.max"), _read(folder / "memory.swap.current")
    if limit is not None and current is not None and limit.strip() != "max":
        free = min(free, max(int(limit) - int(current), 0))
    return free


def _cores(root: Path) -> float:
    cores = float(len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1)
    quota: float | None = None
    v2 = _read(root / "sys/fs/cgroup/cpu.max")
    if v2:
        limit, _, period = v2.strip().partition(" ")
        if limit != "max" and period:
            quota = int(limit) / int(period)
    else:
        folder = root / "sys/fs/cgroup/cpu"
        limit_v1, period_v1 = _read(folder / "cpu.cfs_quota_us"), _read(folder / "cpu.cfs_period_us")
        if limit_v1 and period_v1 and int(limit_v1) > 0:
            quota = int(limit_v1) / int(period_v1)
    return min(cores, quota) if quota else cores


def read_oom_kills(root: Path = Path("/")) -> int | None:
    """
    The processes the kernel killed as memory ran out, so far: of the container (cgroup v2 memory.events, v1
    memory.oom_control: "killed by any kind of OOM killer"), else of the machine (/proc/vmstat), Linux 4.13+
    """
    for path in (
        root / "sys/fs/cgroup/memory.events",
        root / "sys/fs/cgroup/memory/memory.oom_control",
        root / "proc/vmstat",
    ):
        count = _stat(_read(path)).get("oom_kill")
        if count is not None:
            return count
    return None


def read_resources(root: Path = Path("/")) -> Resources:
    boot_id = _read(root / "proc/sys/kernel/random/boot_id")
    return {
        "memory": _cgroup2(root) or _cgroup1(root) or _meminfo(root),
        "pressure": _pressure(root),
        "swap": read_swap(root),
        "cores": _cores(root),
        "oomKills": read_oom_kills(root),
        "bootId": boot_id.strip() if boot_id else None,
    }
