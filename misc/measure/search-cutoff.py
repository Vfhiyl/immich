# search-cutoff.py [MODEL ...]: how many results of smart search to show, calibrated for each model
#
# Smart search orders a library by the similarity of each photo to the query. Which of them are relevant differs
# from query to query (the scores of a model shift with the query, its length and language), so a cut-off is a rule
# on the scores of the query itself, with a few constants for each model, which this script measures:
#   - a library: the photos of COCO val2017 in MEASURE_COCO (default ~/.cache/immich-calibration/coco): val2017.zip and
#     instances_val2017.json of annotations_trainval2017.zip of images.cocodataset.org unzipped, or the 4,952 of them
#     with objects from the Hugging Face mirror (coco-from-parquet.py), much faster to download;
#   - queries: its 80 kinds of objects, in English and in Chinese ("a photo of a dog", "dog", "一张狗的照片", "狗"),
#     for every model (one trained on English text alone does poorly in Chinese: that is measured too), each language
#     also on its own;
#     relevant: the photos where one takes at least 2% of the photo; those where it is smaller are left out of the
#     measure (neither right nor wrong);
#   - queries of what is not in the library: each kind of object, on the library without the photos of it;
#   - embeddings by the service as deployed (python -m immich_ml, misc/measure/models.py), cached;
#   - rules: an absolute similarity; the mean of the query's similarity to a fixed sample of the library (as the
#     server would take it) plus k standard deviations; a margin below the best; the largest drop among the top;
#     each over a grid of its constant, by the mean F1 of the queries, and on a library of 1,000 photos too.
# Prints a report and writes JSON (MEASURE_OUT, default /tmp/search-cutoff.json). Run with the service's virtualenv:
#   machine-learning/.venv/bin/python misc/measure/search-cutoff.py [ViT-B-32__openai ViT-B-16-SigLIP2__webli]
import json
import os
import sys
import threading
from collections import defaultdict
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import models as measure  # noqa: E402

COCO = Path(os.environ.get("MEASURE_COCO", Path.home() / ".cache" / "immich-calibration" / "coco"))
OUT = Path(os.environ.get("MEASURE_OUT", "/tmp/search-cutoff.json"))
CACHE = COCO / "embeddings"
SAMPLE = 2000  # the photos the server takes the scores of a query on, for their mean and spread
MIN_AREA = 0.02  # an object at least this share of the photo makes it relevant
CHINESE = {
    "person": "人", "bicycle": "自行车", "car": "汽车", "motorcycle": "摩托车", "airplane": "飞机", "bus": "公交车",
    "train": "火车", "truck": "卡车", "boat": "船", "traffic light": "红绿灯", "fire hydrant": "消防栓",
    "stop sign": "停车标志", "parking meter": "停车计时器", "bench": "长椅", "bird": "鸟", "cat": "猫", "dog": "狗",
    "horse": "马", "sheep": "羊", "cow": "牛", "elephant": "大象", "bear": "熊", "zebra": "斑马", "giraffe": "长颈鹿",
    "backpack": "背包", "umbrella": "雨伞", "handbag": "手提包", "tie": "领带", "suitcase": "行李箱", "frisbee": "飞盘",
    "skis": "滑雪板", "snowboard": "单板滑雪", "sports ball": "球", "kite": "风筝", "baseball bat": "棒球棒",
    "baseball glove": "棒球手套", "skateboard": "滑板", "surfboard": "冲浪板", "tennis racket": "网球拍",
    "bottle": "瓶子", "wine glass": "酒杯", "cup": "杯子", "fork": "叉子", "knife": "刀", "spoon": "勺子", "bowl": "碗",
    "banana": "香蕉", "apple": "苹果", "sandwich": "三明治", "orange": "橙子", "broccoli": "西兰花", "carrot": "胡萝卜",
    "hot dog": "热狗", "pizza": "披萨", "donut": "甜甜圈", "cake": "蛋糕", "chair": "椅子", "couch": "沙发",
    "potted plant": "盆栽", "bed": "床", "dining table": "餐桌", "toilet": "马桶", "tv": "电视", "laptop": "笔记本电脑",
    "mouse": "鼠标", "remote": "遥控器", "keyboard": "键盘", "cell phone": "手机", "microwave": "微波炉", "oven": "烤箱",
    "toaster": "烤面包机", "sink": "水槽", "refrigerator": "冰箱", "book": "书", "clock": "钟", "vase": "花瓶",
    "scissors": "剪刀", "teddy bear": "泰迪熊", "hair drier": "吹风机", "toothbrush": "牙刷",
}  # fmt: skip


def load_coco() -> tuple[list[str], dict[str, set[int]], dict[str, set[int]]]:
    """The photos, and for each kind of object the photos it is relevant in and those it is in at all"""
    annotations = json.loads((COCO / "annotations" / "instances_val2017.json").read_text())
    images = sorted(annotations["images"], key=lambda image: image["id"])
    index = {image["id"]: position for position, image in enumerate(images)}
    area = {image["id"]: image["width"] * image["height"] for image in images}
    names = {category["id"]: category["name"] for category in annotations["categories"]}
    relevant: dict[str, set[int]] = defaultdict(set)
    present: dict[str, set[int]] = defaultdict(set)
    for annotation in annotations["annotations"]:
        name, image = names[annotation["category_id"]], annotation["image_id"]
        present[name].add(index[image])
        if annotation["area"] / area[image] >= MIN_AREA:
            relevant[name].add(index[image])
    return [image["file_name"] for image in images], relevant, present


def unit(vectors: np.ndarray) -> np.ndarray:
    return vectors / np.linalg.norm(vectors, axis=-1, keepdims=True)


def embed(service: measure.Service, model: str, task: str, payloads: list[bytes | str], threads: int) -> np.ndarray:
    results: list[np.ndarray | None] = [None] * len(payloads)
    entries = json.dumps(measure.entries(task, model))
    lock = threading.Lock()
    pending = list(range(len(payloads)))

    def work() -> None:
        while True:
            with lock:
                if not pending:
                    return
                position = pending.pop()
            payload = payloads[position]
            if isinstance(payload, str):
                response = service.client.post("/predict", data={"entries": entries, "text": payload})
            else:
                response = service.client.post("/predict", data={"entries": entries}, files={"image": ("i", payload)})
            response.raise_for_status()
            results[position] = np.array(json.loads(response.json()["clip"]), dtype=np.float32)

    workers = [threading.Thread(target=work) for _ in range(threads)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    return unit(np.stack([result for result in results if result is not None]))


def embeddings(model: str, files: list[str], queries: list[str]) -> tuple[np.ndarray, np.ndarray]:
    CACHE.mkdir(parents=True, exist_ok=True)
    images_path, texts_path = CACHE / f"{model}.images.npy", CACHE / f"{model}.texts.json"
    cached_texts = json.loads(texts_path.read_text()) if texts_path.exists() else {}
    missing = [query for query in queries if query not in cached_texts]
    if images_path.exists() and not missing:
        return np.load(images_path), unit(np.array([cached_texts[query] for query in queries], dtype=np.float32))
    service = measure.Service({"MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": model, "MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL": model})
    try:
        if not images_path.exists():
            photos = [(COCO / "val2017" / name).read_bytes() for name in files]
            np.save(images_path, embed(service, model, "clip-visual", photos, threads=8))
        if missing:
            vectors = embed(service, model, "clip-textual", list(missing), threads=4)
            cached_texts.update({query: vector.tolist() for query, vector in zip(missing, vectors)})
            texts_path.write_text(json.dumps(cached_texts))
    finally:
        service.stop()
    return np.load(images_path), unit(np.array([cached_texts[query] for query in queries], dtype=np.float32))


# ------------------------------------------------------------------------------------------------------------ the rules
def keep_absolute(scores: np.ndarray, _sample: np.ndarray, value: float) -> np.ndarray:
    return scores >= value


def keep_z(scores: np.ndarray, sample: np.ndarray, value: float) -> np.ndarray:
    return scores >= sample.mean() + value * sample.std()


def keep_below_best(scores: np.ndarray, _sample: np.ndarray, value: float) -> np.ndarray:
    return scores >= scores.max() - value


def keep_drop(scores: np.ndarray, _sample: np.ndarray, value: float) -> np.ndarray:
    """Up to the largest drop between neighbours among the top `value` (at least 5)"""
    top = np.sort(scores)[::-1][: int(value)]
    if len(top) < 6:
        return scores >= top[-1]
    drops = top[4:-1] - top[5:]
    return scores >= top[4 + int(np.argmax(drops))]


def keep_z3_floor(scores: np.ndarray, sample: np.ndarray, value: float) -> np.ndarray:
    """z at 3 (where it is best for every model and language), and no lower than an absolute similarity"""
    return keep_z(scores, sample, 3.0) & (scores >= value)


RULES = {
    "absolute": (keep_absolute, np.round(np.arange(0.0, 0.40, 0.005), 3)),
    "z": (keep_z, np.round(np.arange(0.5, 8.01, 0.25), 2)),
    "below_best": (keep_below_best, np.round(np.arange(0.005, 0.15, 0.005), 3)),
    "drop": (keep_drop, np.array([20, 50, 100, 200, 500, 1000])),
    "z3_floor": (keep_z3_floor, np.round(np.arange(-0.1, 0.35, 0.01), 2)),
}


def score(kept: np.ndarray, relevant: set[int], ignored: set[int]) -> tuple[float, float, float, int]:
    """Precision, recall and F1 of what a rule keeps (photos with the object too small to tell left out)"""
    chosen = {int(i) for i in np.flatnonzero(kept)} - ignored
    hits = len(chosen & relevant)
    precision = hits / len(chosen) if chosen else 0.0
    recall = hits / len(relevant) if relevant else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return precision, recall, f1, len(chosen)


def evaluate(images: np.ndarray, texts: np.ndarray, queries: list[tuple[str, str]], relevant, present, library: np.ndarray):
    """For each rule and constant: mean precision, recall and F1 of the queries, and what the absent ones return"""
    rng = np.random.default_rng(0)
    sample = rng.choice(library, size=min(SAMPLE, len(library)), replace=False)
    inside = np.zeros(len(images), dtype=bool)
    inside[library] = True
    in_library = set(library.tolist())
    prepared = []
    for (_, kind), text in zip(queries, texts):
        scores = images @ text
        without = inside.copy()
        without[list(present[kind])] = False
        prepared.append(
            (
                np.where(inside, scores, -np.inf),
                np.where(without, scores, -np.inf),
                scores[sample],
                relevant[kind] & in_library,
                present[kind] - relevant[kind],
            )
        )
    results = {}
    for name, (rule, values) in RULES.items():
        rows = []
        for value in values:
            precision, recall, f1, absent_returned = [], [], [], []
            for scores, absent_scores, sampled, wanted, ignored in prepared:
                if wanted:
                    p, r, f, _ = score(rule(scores, sampled, float(value)) & np.isfinite(scores), wanted, ignored)
                    precision.append(p), recall.append(r), f1.append(f)
                # the same query on the library without any photo of it
                kept = rule(absent_scores, sampled, float(value)) & np.isfinite(absent_scores)
                absent_returned.append(int(kept.sum()))
            rows.append(
                {
                    "value": float(value),
                    "precision": float(np.mean(precision)),
                    "recall": float(np.mean(recall)),
                    "f1": float(np.mean(f1)),
                    "absentReturned": float(np.median(absent_returned)),
                }
            )
        results[name] = rows
    return results


def main() -> None:
    files, relevant, present = load_coco()
    kinds = sorted(relevant)
    report = {}
    for model in sys.argv[1:] or ["ViT-B-32__openai", "ViT-B-16-SigLIP2__webli"]:
        languages = {
            "en": [(f"a photo of a {kind}", kind) for kind in kinds] + [(kind, kind) for kind in kinds],
            "zh": [(f"一张{CHINESE[kind]}的照片", kind) for kind in kinds] + [(CHINESE[kind], kind) for kind in kinds],
        }
        queries = languages["en"] + languages["zh"]
        images, all_texts = embeddings(model, files, [query for query, _ in queries])
        texts = dict(zip([query for query, _ in queries], all_texts))
        everything = np.arange(len(files))
        smaller = np.random.default_rng(1).choice(everything, size=1000, replace=False)
        report[model] = {}
        print(f"\n== {model} ({len(files)} photos)")
        for language, chosen in [("all", queries), *languages.items()]:
            vectors = np.stack([texts[query] for query, _ in chosen])
            whole = evaluate(images, vectors, chosen, relevant, present, everything)
            small = evaluate(images, vectors, chosen, relevant, present, smaller)
            report[model][language] = {"5000": whole, "1000": small}
            print(f"-- {language} ({len(chosen)} queries)")
            for rule, rows in whole.items():
                best = max(rows, key=lambda row: row["f1"])
                at = next(row for row in small[rule] if row["value"] == best["value"])
                small_best = max(small[rule], key=lambda row: row["f1"])
                print(
                    f"{rule:11s} best {best['value']:<7g} F1 {best['f1']:.3f} (P {best['precision']:.3f} R {best['recall']:.3f}),"
                    f" absent returns {best['absentReturned']:.0f} | 1,000 photos: F1 {at['f1']:.3f} at it,"
                    f" best {small_best['f1']:.3f} at {small_best['value']:g}"
                )
        OUT.write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
