"""
Which requests a worker was running when it died, and whether the kernel killed it as memory ran out, for the server
to tell a photo that needs more memory than there is from the service being away.

A worker keeps a file for each request it runs (named by the request's id, which the server sends), in a folder of
its own, with the kernel's count of processes killed for memory as it started (resources.read_oom_kills). When it
dies, the master (gunicorn's child_exit hook) reads what it left: the requests it was running, and whether the count
grew meanwhile (killed for memory: the kernel kills with SIGKILL, which leaves nothing else). The deaths of the last
minutes are told on `/resources`.
"""

import json
import os
import re
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from shutil import rmtree

from typing_extensions import TypedDict

from immich_ml.resources import read_oom_kills

# where the folders are: one for each master (several services may share a machine), one for each worker in it
ROOT = Path(tempfile.gettempdir())
# deaths are told for this long
KEPT_S = 600
_OOM_KILLS = ".oom-kills"
_LOADING = ".loading-"
_DEATHS = "deaths.jsonl"
_REQUEST_ID = re.compile(r"^[\w-]{1,100}$")


class Death(TypedDict):
    at: float  # seconds since the epoch
    requests: list[str]
    outOfMemory: bool
    # the model it was loading, if it was: memory ran out for the model, not for the photo
    loading: str | None


def _folder(master: int) -> Path:
    return ROOT / f"immich-ml-{master}"


def worker_started() -> None:
    """In a worker as it starts: its folder, with the count of kills for memory so far"""
    folder = _folder(os.getppid()) / str(os.getpid())
    folder.mkdir(parents=True, exist_ok=True)
    count = read_oom_kills()
    (folder / _OOM_KILLS).write_text("" if count is None else str(count))


@contextmanager
def running(request_id: str | None) -> Iterator[None]:
    """In a worker, while it runs the request `request_id` (ignored when absent or not a plain id)"""
    path = _folder(os.getppid()) / str(os.getpid()) / request_id if request_id else None
    if path is not None and _REQUEST_ID.match(request_id or ""):
        try:
            path.touch()
        except OSError:
            path = None
    else:
        path = None
    try:
        yield
    finally:
        if path is not None:
            path.unlink(missing_ok=True)


@contextmanager
def loading(model_name: str) -> Iterator[None]:
    """In a worker, while it loads the model `model_name` (see Death.loading)"""
    path = _folder(os.getppid()) / str(os.getpid()) / f"{_LOADING}{model_name}"
    try:
        path.touch()
    except OSError:
        pass
    try:
        yield
    finally:
        path.unlink(missing_ok=True)


def worker_exited(pid: int) -> Death | None:
    """In the master, once the worker `pid` exited: what it was running, kept as a death when it was running any"""
    master = _folder(os.getpid())
    folder = master / str(pid)
    try:
        names = [path.name for path in folder.iterdir()]
        requests = sorted(name for name in names if not name.startswith("."))
        models = sorted(name.removeprefix(_LOADING) for name in names if name.startswith(_LOADING))
        before = (folder / _OOM_KILLS).read_text().strip()
    except OSError:
        return None
    finally:
        rmtree(folder, ignore_errors=True)
    if not requests:
        return None
    now = read_oom_kills()
    death: Death = {
        "at": time.time(),
        "requests": requests,
        "outOfMemory": bool(before) and now is not None and now > int(before),
        "loading": models[0] if models else None,
    }
    # the deaths no longer told go as one more is kept
    kept = [*_read_deaths(master), death]
    (master / _DEATHS).write_text("".join(json.dumps(each) + "\n" for each in kept))
    return death


def master_started() -> None:
    """In the master as it starts: the folders of masters that ended without removing theirs (killed) go"""
    for folder in ROOT.glob("immich-ml-*"):
        pid = folder.name.removeprefix("immich-ml-")
        if not pid.isdigit():
            continue
        try:
            os.kill(int(pid), 0)
        except ProcessLookupError:
            rmtree(folder, ignore_errors=True)
        except PermissionError:
            pass  # another user's process: running


def master_exited() -> None:
    """In the master as it ends: its folder goes"""
    rmtree(_folder(os.getpid()), ignore_errors=True)


def recent_deaths() -> list[Death]:
    """In a worker: the deaths of workers of its master in the last KEPT_S seconds"""
    return _read_deaths(_folder(os.getppid()))


def _read_deaths(master: Path) -> list[Death]:
    try:
        lines = (master / _DEATHS).read_text().splitlines()
    except OSError:
        return []
    since = time.time() - KEPT_S
    deaths: list[Death] = []
    for line in lines:
        try:
            death: Death = json.loads(line)
        except ValueError:
            continue
        if death["at"] >= since:
            deaths.append(death)
    return deaths
