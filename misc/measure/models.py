# models.py [TASK:MODEL ...]: what the models of the machine learning service take, memory and CPU
#
# Runs the service as it is deployed (python -m immich_ml: gunicorn and its worker), sends the requests the server
# sends, and samples the whole process tree (the worker, and the child that prepares a model's graph the first time)
# every few milliseconds. For each model, on a service of its own with only that model loaded:
#   - the service idle, without the model (the framework);
#   - preparing the graph the first time (a child process), and loading it;
#   - each input: the peak during the request, and which pages of the model's files it touched (the referenced bits
#     of /proc/PID/smaps, cleared before): the part of the weights each run reads, which must stay in memory;
#   - after all the inputs three times (what the runtime keeps after a run: its arena);
#   - requests at once (2 and 4), each with the largest input;
#   - the threads of a run (1, 2, 4): time, CPU and memory.
# Tasks: clip-visual, clip-textual, face, ocr. Default: the default models and SigLIP2.
# Prints a report and writes JSON (MEASURE_OUT, default /tmp/models.json). Run with the service's virtualenv:
#   machine-learning/.venv/bin/python misc/measure/models.py
# Memory: RssAnon (anonymous: only swap takes it), RssFile (mapped files: the kernel can drop them, at the cost of
# reading them again when touched), MiB.
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from io import BytesIO
from pathlib import Path

import httpx
from PIL import Image, ImageDraw, ImageFont

REPO = Path(__file__).resolve().parents[2]
ML = REPO / "machine-learning"
CACHE = Path(os.environ.get("MEASURE_CACHE", Path.home() / ".cache" / "immich-measure-ml"))
OUT = Path(os.environ.get("MEASURE_OUT", "/tmp/models.json"))
MiB = 1024 * 1024
PAGE = os.sysconf("SC_PAGE_SIZE")

DEFAULT = [
    "clip-visual:ViT-B-32__openai",
    "clip-textual:ViT-B-32__openai",
    "face:buffalo_l",
    "ocr:PP-OCRv5_mobile",
    "clip-visual:ViT-B-16-SigLIP2__webli",
    "clip-textual:ViT-B-16-SigLIP2__webli",
]


# ---------------------------------------------------------------------------------------------------------------- inputs
def jpeg(image: Image.Image) -> bytes:
    out = BytesIO()
    image.convert("RGB").save(out, "JPEG", quality=85)
    return out.getvalue()


def preview(image: Image.Image, short: int = 1440) -> Image.Image:
    """As the server's preview: the short side 1440"""
    scale = short / min(image.size)
    return image.resize((round(image.width * scale), round(image.height * scale)), Image.Resampling.LANCZOS)


def text_page(width: int, height: int, lines: int) -> Image.Image:
    page = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(page)
    try:
        font = ImageFont.truetype("DejaVuSans.ttf", size=max(14, height // (lines * 2)))
    except OSError:
        font = ImageFont.load_default(size=max(14, height // (lines * 2)))
    words = "photo album travel receipt total amount street station market coffee 2024 invoice".split()
    for line in range(lines):
        text = " ".join(words[(line + i) % len(words)] for i in range(12))
        draw.text((20, 10 + line * height // lines), text, fill="black", font=font)
    return page


def inputs() -> dict[str, list[tuple[str, bytes | str]]]:
    assets = REPO / "e2e" / "test-assets"
    photo = Image.open(assets / "albums" / "nature" / "el_torcal_rocks.jpg")
    portrait = Image.open(assets / "metadata" / "faces" / "portrait.jpg")
    crowd = Image.new("RGB", (portrait.width * 4, portrait.height * 4))
    for i in range(16):
        crowd.paste(portrait, ((i % 4) * portrait.width, (i // 4) * portrait.height))
    long = Image.new("RGB", (1440, 11000))  # a long screenshot's preview: at most 16 MP
    tile = preview(photo).crop((0, 0, 1440, 1000))
    for top in range(0, 11000, 1000):
        long.paste(tile, (0, top))
    sign = Image.open(assets / "albums" / "text" / "japanese-shop.jpg")
    images = {
        "small 256²": jpeg(photo.resize((256, 256))),
        "photo 1440×1920": jpeg(preview(photo)),
        "long 1440×11000": jpeg(long),
    }
    return {
        "clip-visual": list(images.items()),
        "clip-textual": [
            ("a short query", "a dog on the beach"),
            ("a long query", " ".join(["a photo of a red car parked beside a lake in the mountains at dusk"] * 20)),
        ],
        "face": [
            ("no face", images["photo 1440×1920"]),
            ("one face", jpeg(preview(portrait))),
            ("16 faces", jpeg(preview(crowd))),
        ],
        "ocr": [
            ("no text", images["photo 1440×1920"]),
            ("a sign", jpeg(preview(sign))),
            ("a page of text", jpeg(text_page(1440, 1920, 60))),
            ("a long screenshot", jpeg(text_page(1440, 11000, 300))),
        ],
    }


def entries(task: str, model: str) -> dict[str, object]:
    return {
        "clip-visual": {"clip": {"visual": {"modelName": model}}},
        "clip-textual": {"clip": {"textual": {"modelName": model, "options": {"language": "en"}}}},
        "face": {
            "facial-recognition": {
                "detection": {"modelName": model, "options": {"minScore": 0.7}},
                "recognition": {"modelName": model},
            }
        },
        "ocr": {
            "ocr": {
                "detection": {"modelName": model, "options": {"minScore": 0.5, "maxResolution": 736}},
                "recognition": {"modelName": model, "options": {"minScore": 0.8}},
            }
        },
    }[task]


def preload(task: str, model: str) -> dict[str, str]:
    prefix = "MACHINE_LEARNING_PRELOAD__"
    return {
        "clip-visual": {f"{prefix}CLIP__VISUAL": model},
        "clip-textual": {f"{prefix}CLIP__TEXTUAL": model},
        "face": {f"{prefix}FACIAL_RECOGNITION__DETECTION": model, f"{prefix}FACIAL_RECOGNITION__RECOGNITION": model},
        "ocr": {f"{prefix}OCR__DETECTION": model, f"{prefix}OCR__RECOGNITION": model},
    }[task]


# --------------------------------------------------------------------------------------------------------------- process
def tree(root: int) -> list[int]:
    children: dict[int, list[int]] = {}
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                ppid = int(open(f"/proc/{entry}/stat").read().rsplit(")", 1)[1].split()[1])
            except (OSError, IndexError, ValueError):
                continue
            children.setdefault(ppid, []).append(int(entry))
    found, todo = [], [root]
    while todo:
        pid = todo.pop()
        found.append(pid)
        todo.extend(children.get(pid, []))
    return found


def status(pid: int) -> dict[str, int]:
    text = open(f"/proc/{pid}/status").read()
    return {key: int(re.search(rf"{key}:\s+(\d+)", text).group(1)) * 1024 for key in ("RssAnon", "RssFile", "VmSwap")}


def cpu_seconds(pids: list[int]) -> float:
    total = 0
    for pid in pids:
        try:
            fields = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
            total += sum(int(value) for value in fields[11:15])  # utime stime cutime cstime
        except (OSError, IndexError):
            pass
    return total / os.sysconf("SC_CLK_TCK")


class Sampler:
    """The memory of a process tree, every 5 ms: now, and the peak since `reset`"""

    def __init__(self, root: int) -> None:
        self.root = root
        self.peak = {"RssAnon": 0, "RssFile": 0, "child": 0}
        self.lock = threading.Lock()
        self.running = True
        threading.Thread(target=self._run, daemon=True).start()

    def now(self) -> dict[str, int]:
        total = {"RssAnon": 0, "RssFile": 0, "VmSwap": 0, "child": 0}
        for pid in tree(self.root):
            try:
                values = status(pid)
                cmd = open(f"/proc/{pid}/cmdline").read()
            except (OSError, AttributeError):
                continue
            for key in ("RssAnon", "RssFile", "VmSwap"):
                total[key] += values[key]
            if "immich_ml.sessions.prepare" in cmd:
                total["child"] += values["RssAnon"]
        return total

    def _run(self) -> None:
        while self.running:
            values = self.now()
            with self.lock:
                for key in self.peak:
                    self.peak[key] = max(self.peak[key], values[key])
            time.sleep(0.005)

    def reset(self) -> None:
        with self.lock:
            self.peak = {key: 0 for key in self.peak}

    def peaks(self) -> dict[str, int]:
        with self.lock:
            return dict(self.peak)


def worker(root: int) -> int:
    """The gunicorn worker, which runs the models: the gunicorn process whose parent is gunicorn (the master)"""
    gunicorn = [pid for pid in tree(root) if pid != root and "gunicorn" in open(f"/proc/{pid}/cmdline").read()]
    for pid in gunicorn:
        parent = int(open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()[1])
        if parent in gunicorn:
            return pid
    raise RuntimeError("no worker")


def smaps(pid: int) -> dict[str, dict[str, int]]:
    """Of each mapped file under the cache, and of all anonymous memory: size, resident, referenced, bytes"""
    groups: dict[str, dict[str, int]] = {}
    current = None
    for line in open(f"/proc/{pid}/smaps"):
        head = line.split()
        if re.match(r"^[0-9a-f]+-[0-9a-f]+ ", line):
            path = head[5] if len(head) > 5 else ""
            current = (
                Path(path).relative_to(CACHE).as_posix()
                if path.startswith(str(CACHE))
                else ("anonymous" if not path or path.startswith("[") else "other files")
            )
            groups.setdefault(current, {"Size": 0, "Rss": 0, "Referenced": 0, "Anonymous": 0})
        elif current and head[0].rstrip(":") in ("Size", "Rss", "Referenced", "Anonymous"):
            groups[current][head[0].rstrip(":")] += int(head[1]) * 1024
    return groups


def clear_refs(pid: int) -> None:
    with open(f"/proc/{pid}/clear_refs", "w") as file:
        file.write("1")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class Service:
    def __init__(self, env: dict[str, str], cpus: str | None = None) -> None:
        self.port = free_port()
        command = [sys.executable, "-m", "immich_ml"]
        if cpus:
            command = ["taskset", "-c", cpus, *command]
        self.process = subprocess.Popen(
            command,
            cwd=ML,
            env={
                **{k: v for k, v in os.environ.items() if not k.startswith("MACHINE_LEARNING_")},
                "PATH": f"{Path(sys.executable).parent}:{os.environ['PATH']}",  # it starts `python`: this one
                "MACHINE_LEARNING_CACHE_FOLDER": str(CACHE),
                "IMMICH_HOST": "127.0.0.1",
                "IMMICH_PORT": str(self.port),
                "MACHINE_LEARNING_MODEL_TTL": "0",
                # settings of the service to measure under, as JSON (e.g. {"MACHINE_LEARNING_MODEL_ARENA": "false"})
                **json.loads(os.environ.get("MEASURE_SERVICE_ENV", "{}")),
                **env,
            },
            stdout=subprocess.DEVNULL,
            stderr=open(CACHE / "service.log", "a"),
            start_new_session=True,
        )
        self.sampler = Sampler(self.process.pid)
        self.client = httpx.Client(base_url=f"http://127.0.0.1:{self.port}", timeout=900)
        started = time.monotonic()
        while True:
            if self.process.poll() is not None:
                raise RuntimeError(f"the service ended: see {CACHE / 'service.log'}")
            try:
                if self.client.get("/ping").status_code == 200:
                    break
            except httpx.TransportError:
                pass
            if time.monotonic() - started > 1800:
                raise RuntimeError("the service did not start")
            time.sleep(0.2)
        self.started_in = time.monotonic() - started
        self.worker = worker(self.process.pid)

    def predict(self, task: str, model: str, payload: bytes | str) -> None:
        data = {"entries": json.dumps(entries(task, model))}
        if isinstance(payload, str):
            response = self.client.post("/predict", data={**data, "text": payload})
        else:
            response = self.client.post("/predict", data=data, files={"image": ("image", payload)})
        if response.status_code != 200:
            raise RuntimeError(f"{task} {model}: {response.status_code} {response.text[:300]}")

    def stop(self) -> None:
        self.sampler.running = False
        os.killpg(self.process.pid, signal.SIGTERM)
        self.process.wait(30)


# --------------------------------------------------------------------------------------------------------------- measure
def mb(value: float) -> int:
    return round(value / MiB)


def files_of(task: str, model: str) -> list[Path]:
    folder = {"clip-visual": "clip", "clip-textual": "clip", "face": "facial-recognition", "ocr": "ocr"}[task]
    return sorted(path for path in (CACHE / folder / model).rglob("*") if path.is_file())


def prepared(task: str, model: str) -> list[Path]:
    """The graphs prepared from a model for the CPU (`<model type>/cpu/<kind>/<shape>`), to remove for a measure of
    preparing them"""
    folder = {"clip-visual": "clip", "clip-textual": "clip", "face": "facial-recognition", "ocr": "ocr"}[task]
    return [path for path in (CACHE / folder / model).glob("*/cpu") if path.is_dir()]


def measure(task: str, model: str, data: list[tuple[str, bytes | str]]) -> dict[str, object]:
    result: dict[str, object] = {"task": task, "model": model}

    idle = Service({})
    time.sleep(1)
    result["idle"] = idle.sampler.now()
    idle.stop()

    # the files once (downloaded by a service that loads it), then prepared again from them
    if not files_of(task, model):
        Service(preload(task, model)).stop()
    for folder in prepared(task, model):
        subprocess.run(["rm", "-rf", "--", str(folder)], check=True)
    files = files_of(task, model)
    result["files"] = {path.relative_to(CACHE).as_posix(): path.stat().st_size for path in files if path.stat().st_size > MiB}

    service = Service(preload(task, model))
    result["prepare"] = {"seconds": service.started_in, "peak": service.sampler.peaks()}
    service.stop()

    # loaded from what was prepared, as on every later start
    service = Service(preload(task, model))
    time.sleep(1)
    result["load"] = {"seconds": service.started_in, "peak": service.sampler.peaks(), "after": service.sampler.now()}
    result["load"]["smaps"] = smaps(service.worker)

    runs = []
    for name, payload in data:
        clear_refs(service.worker)
        service.sampler.reset()
        before, cpu = service.sampler.now(), cpu_seconds(tree(service.process.pid))
        started = time.monotonic()
        service.predict(task, model, payload)
        seconds = time.monotonic() - started
        used = cpu_seconds(tree(service.process.pid)) - cpu
        maps = smaps(service.worker)
        touched = {
            key: value["Referenced"]
            for key, value in maps.items()
            if key not in ("anonymous", "other files") and value["Referenced"] > 0
        }
        runs.append(
            {
                "input": name,
                "seconds": seconds,
                "cpu": used,
                "before": before,
                "peak": service.sampler.peaks(),
                "after": service.sampler.now(),
                "touched": touched,
                "anonymousReferenced": maps["anonymous"]["Referenced"],
            }
        )
    result["runs"] = runs

    for _ in range(3):
        for _, payload in data:
            service.predict(task, model, payload)
    result["afterRepeats"] = service.sampler.now()
    time.sleep(7)  # the service gives freed memory back to the system 5 s after its last request (allocator.release)
    result["afterRepeatsSettled"] = service.sampler.now()

    largest = data[-1][1]
    at_once = {}
    for count in (2, 4):
        service.sampler.reset()
        threads = [
            threading.Thread(target=lambda: [service.predict(task, model, largest) for _ in range(3)])
            for _ in range(count)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        after = service.sampler.now()
        time.sleep(7)
        at_once[count] = {"peak": service.sampler.peaks(), "after": after, "settled": service.sampler.now()}
    result["atOnce"] = at_once
    service.stop()

    # the threads of a run, on as many cores
    typical = data[1][1]
    by_threads = {}
    for threads in (1, 2, 4):
        service = Service(
            {**preload(task, model), "MACHINE_LEARNING_MODEL_INTRA_OP_THREADS": str(threads)},
            cpus=f"0-{threads - 1}",
        )
        service.predict(task, model, typical)  # the first run sets up what later ones reuse
        service.sampler.reset()
        cpu, started = cpu_seconds(tree(service.process.pid)), time.monotonic()
        for _ in range(5):
            service.predict(task, model, typical)
        by_threads[threads] = {
            "seconds": (time.monotonic() - started) / 5,
            "cpu": (cpu_seconds(tree(service.process.pid)) - cpu) / 5,
            "peak": service.sampler.peaks(),
        }
        service.stop()
    result["threads"] = by_threads

    # on 4 cores, as many photos as can be done in 10 s: requests at once × threads of a run = 4
    throughput = {}
    for at_once, threads in ((4, 1), (2, 2), (1, 4)):
        service = Service(
            {**preload(task, model), "MACHINE_LEARNING_MODEL_INTRA_OP_THREADS": str(threads)}, cpus="0-3"
        )
        service.predict(task, model, typical)
        done = []
        service.sampler.reset()
        until = time.monotonic() + 10

        def client() -> None:
            while time.monotonic() < until:
                service.predict(task, model, typical)
                done.append(1)

        clients = [threading.Thread(target=client) for _ in range(at_once)]
        for thread in clients:
            thread.start()
        for thread in clients:
            thread.join()
        throughput[f"{at_once}x{threads}"] = {"perSecond": len(done) / 10, "peak": service.sampler.peaks()}
        service.stop()
    result["throughput"] = throughput
    return result


def report(result: dict) -> None:
    print(f"\n== {result['task']} {result['model']}")
    files = result["files"]
    print("files: " + ", ".join(f"{name} {mb(size)}" for name, size in files.items()))
    idle = result["idle"]
    print(f"idle service: anon {mb(idle['RssAnon'])} file {mb(idle['RssFile'])}")
    prep = result["prepare"]
    print(
        f"first load (prepare): {prep['seconds']:.1f} s, peak anon {mb(prep['peak']['RssAnon'])} "
        f"(child {mb(prep['peak']['child'])}), file {mb(prep['peak']['RssFile'])}"
    )
    load = result["load"]
    print(
        f"load: {load['seconds']:.1f} s, peak anon {mb(load['peak']['RssAnon'])}; "
        f"after anon {mb(load['after']['RssAnon'])} file {mb(load['after']['RssFile'])}"
    )
    for name, value in load["smaps"].items():
        if name != "other files" and value["Size"] > MiB:
            print(f"   {name}: size {mb(value['Size'])} resident {mb(value['Rss'])}")
    for run in result["runs"]:
        touched = ", ".join(f"{Path(k).name} {mb(v)}" for k, v in run["touched"].items() if v > MiB)
        print(
            f"run {run['input']}: {run['seconds']:.2f} s cpu {run['cpu']:.2f} s, peak anon "
            f"{mb(run['peak']['RssAnon'])} (+{mb(run['peak']['RssAnon'] - run['before']['RssAnon'])}), after "
            f"{mb(run['after']['RssAnon'])}; touched: {touched or '-'}"
        )
    print(
        f"after 3 rounds: anon {mb(result['afterRepeats']['RssAnon'])}, "
        f"settled {mb(result['afterRepeatsSettled']['RssAnon'])}"
    )
    for count, value in result["atOnce"].items():
        print(
            f"{count} at once: peak anon {mb(value['peak']['RssAnon'])}, after {mb(value['after']['RssAnon'])}, "
            f"settled {mb(value['settled']['RssAnon'])}"
        )
    for threads, value in result["threads"].items():
        print(
            f"{threads} thread(s) on {threads} core(s): {value['seconds']:.2f} s, cpu {value['cpu']:.2f} s, "
            f"peak anon {mb(value['peak']['RssAnon'])}"
        )


def report_throughput(result: dict) -> None:
    for combo, value in result.get("throughput", {}).items():
        at_once, threads = combo.split("x")
        print(
            f"4 cores, {at_once} at once × {threads} thread(s): {value['perSecond']:.1f}/s, "
            f"peak anon {mb(value['peak']['RssAnon'])}"
        )


def main() -> None:
    CACHE.mkdir(parents=True, exist_ok=True)
    data = inputs()
    results = []
    for spec in sys.argv[1:] or DEFAULT:
        task, model = spec.split(":", 1)
        result = measure(task, model, data[task])
        report(result)
        report_throughput(result)
        results.append(result)
        OUT.write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
