# categories.py [MODEL ...]: can the embedding of smart search tell the categories of photos to browse by?
#
# Browsing by category ("cats", "beaches", "documents") needs, for each photo and category, a yes or no that holds on
# every library: a category is listed only if photos of it are there. This measures two ways of deciding it from the
# image embedding the server already keeps (no other model run on the photos):
#   - zero-shot: the similarity of the photo to a text of the category ("a photo of a cat"), above a threshold of that
#     category, chosen on other photos;
#   - a head: a logistic regression for each category on the embeddings (as Apple's Photos, a small head on a shared
#     embedding), trained on other photos, its threshold chosen on a part of them held out.
# A category is listed with LISTED photos above its threshold (of the best F1, or of a precision of 0.9), and,
# "sure", only if one of them is above that of a precision of 0.98.
# On COCO val2017 (search-cutoff.py: its photos and 80 kinds of objects; relevant where one takes at least 2% of the
# photo, smaller ones left out), in folds (trained and chosen on one half, measured on the other, both ways, 3 times).
# For each way: precision, recall, F1 of the categories (macro, those with at least 40 photos), and on libraries of 500
# photos of the measured half: how often a category is listed in one with none of its photos (at least 3 photos taken
# for it), and how often it is not listed in one with 5 of its photos.
#   machine-learning/.venv/bin/python misc/measure/categories.py [ViT-B-16-SigLIP2__webli ViT-B-32__openai]
import importlib.util
import json
import os
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("cutoff", HERE / "search-cutoff.py")
assert spec and spec.loader
cutoff = importlib.util.module_from_spec(spec)
sys.modules["cutoff"] = cutoff
spec.loader.exec_module(cutoff)

OUT = Path(os.environ.get("MEASURE_OUT", "/tmp/categories.json"))
MIN_PHOTOS = 40  # categories measured: with at least this many relevant photos
LISTED = 3  # a category is listed with at least this many photos taken for it
LIBRARY = 500


def best_threshold(scores: np.ndarray, labels: np.ndarray, precision: float | None = None) -> float:
    """The threshold of the best F1 on these scores (labels 1, 0), or the lowest one of at least this precision"""
    order = np.argsort(-scores)
    hits = np.cumsum(labels[order])
    taken = np.arange(1, len(scores) + 1)
    total = labels.sum()
    if total == 0:
        return float(scores.max() + 1)
    if precision is not None:
        good = np.flatnonzero(hits / taken >= precision)
        return float(scores[order][good[-1]]) if len(good) else float(scores.max() + 1)
    f1 = 2 * hits / (taken + total)
    return float(scores[order][int(np.argmax(f1))])


def train_heads(x: np.ndarray, y: np.ndarray, mask: np.ndarray, steps: int = 400) -> tuple[np.ndarray, np.ndarray]:
    """Logistic regressions, one for each column of y, where mask is 1 (Adam, L2), on standardized x"""
    n, d = x.shape
    w = np.zeros((d, y.shape[1]))
    b = np.zeros(y.shape[1])
    m = [np.zeros_like(w), np.zeros_like(b)]
    v = [np.zeros_like(w), np.zeros_like(b)]
    rate, decay = 0.01, 1e-3
    for step in range(1, steps + 1):
        p = 1 / (1 + np.exp(-(x @ w + b)))
        g = (p - y) * mask / max(1, n)
        grads = [x.T @ g + decay * w, g.sum(axis=0)]
        for k, (param, grad) in enumerate(zip((w, b), grads)):
            m[k] = 0.9 * m[k] + 0.1 * grad
            v[k] = 0.999 * v[k] + 0.001 * grad**2
            param -= rate * (m[k] / (1 - 0.9**step)) / (np.sqrt(v[k] / (1 - 0.999**step)) + 1e-8)
    return w, b


def measure(scores, thresholds, y, mask, kinds: list[int], rng, seeds: np.ndarray | None = None):
    """Precision, recall and F1 (macro over kinds), and on libraries of LIBRARY photos: listed without photos, missed"""
    kept = scores >= thresholds
    # listed: LISTED photos taken, and one of them beyond `seeds` if given (a category is listed only with a photo
    # surely of it)
    sure = scores >= seeds if seeds is not None else np.ones_like(kept)

    def listed(library: np.ndarray, c: int) -> bool:
        return bool(kept[library, c].sum() >= LISTED and sure[library, c].any())

    precision, recall, f1 = [], [], []
    for c in kinds:
        valid = mask[:, c] > 0
        hits = (kept[valid, c] & (y[valid, c] > 0)).sum()
        chosen, total = kept[valid, c].sum(), y[valid, c].sum()
        p = hits / chosen if chosen else 0.0
        r = hits / total if total else 0.0
        precision.append(p), recall.append(r), f1.append(2 * p * r / (p + r) if p + r else 0.0)
    false_listed, missed, absent_cases, present_cases = 0, 0, 0, 0
    per_kind = {}
    for c in kinds:
        before = (false_listed, missed)
        # the photos with the object, however small, count as photos of it
        present = (y[:, c] > 0) | (mask[:, c] == 0)
        without, having = np.flatnonzero(~present), np.flatnonzero(y[:, c] > 0)
        for _ in range(20):
            # a library without any photo of it
            library = rng.choice(without, size=min(LIBRARY, len(without)), replace=False)
            absent_cases += 1
            false_listed += listed(library, c)
            # one with 5 photos of it
            if len(having) >= 5:
                library = np.concatenate(
                    [
                        rng.choice(without, size=min(LIBRARY - 5, len(without)), replace=False),
                        rng.choice(having, 5, replace=False),
                    ]
                )
                present_cases += 1
                missed += not listed(library, c)
        per_kind[c] = ((false_listed - before[0]) / 20, (missed - before[1]) / 20)
    # libraries of photos of anything: those not taken as of the category (left out included) as not of it, as a
    # library is (of sets where what is left out is mostly not of it, as Open Images, whose photos verified not to be
    # are the hardest for it)
    any_listed, any_missed = 0, 0
    per_kind_any = {}
    for c in kinds:
        before = (any_listed, any_missed)
        without, having = np.flatnonzero(y[:, c] == 0), np.flatnonzero(y[:, c] > 0)
        for _ in range(20):
            library = rng.choice(without, size=min(LIBRARY, len(without)), replace=False)
            any_listed += listed(library, c)
            if len(having) >= 5:
                library = np.concatenate([library[: LIBRARY - 5], rng.choice(having, 5, replace=False)])
                any_missed += not listed(library, c)
        per_kind_any[c] = ((any_listed - before[0]) / 20, (any_missed - before[1]) / 20)
    return {
        "anyListedWithout": any_listed / max(1, 20 * len(kinds)),
        "anyMissed": any_missed / max(1, 20 * len(kinds)),
        "precision": float(np.mean(precision)),
        "recall": float(np.mean(recall)),
        "f1": float(np.mean(f1)),
        "listedWithout": false_listed / max(1, absent_cases),
        "missed": missed / max(1, present_cases),
        "perKind": per_kind,
        "perKindAny": per_kind_any,
    }


# texts of the categories of browse-set.py, for zero-shot
PROMPTS = {
    "beach": "a photo of a beach",
    "mountain": "a photo of mountains",
    "snow": "a photo of snow",
    "forest": "a photo of a forest",
    "lake or river": "a photo of a lake or a river",
    "city street": "a photo of a city street",
    "garden": "a photo of a garden",
    "countryside": "a photo of fields in the countryside",
    "desert": "a photo of a desert",
    "temple": "a photo of a temple",
    "amusement park": "a photo of an amusement park",
    "stadium": "a photo of a stadium",
    "document": "a scanned document",
    "receipt": "a photo of a receipt",
    "identity document": "a photo of an identity card",
    "screenshot": "a screenshot of a phone",
}


def load() -> tuple[list[str], list[str], np.ndarray, np.ndarray, list[str]]:
    """The photos, the categories, labels (photos x categories: 1 of it, 0 not), the mask of those measured, prompts"""
    if "MEASURE_SET" in os.environ:
        # a set of browse-set.py, in place of COCO
        root = Path(os.environ["MEASURE_SET"])
        cutoff.COCO, cutoff.CACHE = root, root / "embeddings"
        labels = json.loads((root / "labels.json").read_text())
        files, kinds = labels["files"], sorted(labels["categories"])
        y, mask = np.zeros((len(files), len(kinds))), np.ones((len(files), len(kinds)))
        for c, kind in enumerate(kinds):
            y[labels["categories"][kind]["positive"], c] = 1
            mask[labels["categories"][kind]["ignore"], c] = 0
        return files, kinds, y, mask, [PROMPTS.get(kind, f"a photo of {kind}") for kind in kinds]
    # a photo of a category: one of its objects takes at least this share of it (smaller ones left out)
    cutoff.MIN_AREA = float(os.environ.get("MEASURE_SUBJECT", "0.02"))
    files, relevant, present = cutoff.load_coco()
    kinds = sorted(relevant)
    y, mask = np.zeros((len(files), len(kinds))), np.ones((len(files), len(kinds)))
    for c, kind in enumerate(kinds):
        y[list(relevant[kind]), c] = 1
        mask[list(present[kind] - relevant[kind]), c] = 0
    return files, kinds, y, mask, [f"a photo of a {kind}" for kind in kinds]


def extend(model: str, files: list[str]) -> None:
    """The embeddings of the photos added to a set since they were made (at its end), with those made before"""
    path = cutoff.CACHE / f"{model}.images.npy"
    if not path.exists() or len(np.load(path, mmap_mode="r")) >= len(files):
        return
    made = np.load(path)
    service = cutoff.measure.Service({"MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": model})
    try:
        photos = [(cutoff.COCO / "val2017" / name).read_bytes() for name in files[len(made) :]]
        added = cutoff.embed(service, model, "clip-visual", photos, threads=8)
    finally:
        service.stop()
    np.save(path, np.concatenate([made, added]))


def main() -> None:
    files, kinds, y, mask, prompts = load()
    n = len(files)
    measured = [c for c in range(len(kinds)) if y[:, c].sum() >= MIN_PHOTOS]
    report = {}
    for model in sys.argv[1:] or ["ViT-B-16-SigLIP2__webli", "ViT-B-32__openai"]:
        extend(model, files)
        images, texts = cutoff.embeddings(model, files, prompts)
        zero = images @ texts.T
        rows: dict[str, list] = {}
        rng = np.random.default_rng(0)
        for repeat in range(3):
            order = np.random.default_rng(repeat).permutation(n)
            halves = [order[: n // 2], order[n // 2 :]]
            for train, test in (halves, halves[::-1]):
                fit, hold = train[: int(len(train) * 0.7)], train[int(len(train) * 0.7) :]
                mean, std = images[fit].mean(axis=0), images[fit].std(axis=0) + 1e-6
                standard = (images - mean) / std
                # (MEASURE_TRAIN_UNLABELED=negative: what is left out taken as not of it, to train and choose on, as
                # photos not labelled for a category mostly are not of it)
                taught = np.ones_like(mask) if os.environ.get("MEASURE_TRAIN_UNLABELED") == "negative" else mask
                w, b = train_heads(standard[fit], y[fit], taught[fit])
                logits = standard @ w + b
                for way, scores, chosen_on in [("zero-shot", zero, train), ("head", logits, hold)]:
                    choose = lambda target: np.array(  # noqa: E731
                        [
                            best_threshold(
                                scores[chosen_on, c][taught[chosen_on, c] > 0],
                                y[chosen_on, c][taught[chosen_on, c] > 0],
                                target,
                            )
                            for c in range(len(kinds))
                        ]
                    )
                    best, p90, p98 = choose(None), choose(0.9), choose(0.98)
                    for name, thresholds, seeds in [
                        ("best F1", best, None),
                        ("P>=0.9", p90, None),
                        ("best F1, sure", best, p98),
                        ("P>=0.9, sure", p90, p98),
                    ]:
                        rows.setdefault(f"{way} {name}", []).append(
                            measure(scores[test], thresholds, y[test], mask[test], measured, rng, seeds)
                        )
        report[model] = {
            way: {k: float(np.mean([r[k] for r in runs])) for k in runs[0] if not k.startswith("perKind")}
            for way, runs in rows.items()
        }
        for way, runs in rows.items():
            report[model][way]["perKindAny"] = {
                kinds[c]: [float(np.mean([r["perKindAny"][c][i] for r in runs])) for i in (0, 1)] for c in measured
            }
            report[model][way]["perKind"] = {
                kinds[c]: [float(np.mean([r["perKind"][c][i] for r in runs])) for i in (0, 1)] for c in measured
            }
        print(f"\n== {model}: {len(measured)} categories, libraries of {LIBRARY} photos")
        print("   way                      precision recall  F1     listed without  not listed with 5  (any photos)")
        for way, r in report[model].items():
            print(
                f"   {way:24s} {r['precision']:.3f}     {r['recall']:.3f}   {r['f1']:.3f}  {r['listedWithout']:.1%}"
                f"                  {r['missed']:.1%}              {r['anyListedWithout']:.1%} / {r['anyMissed']:.1%}"
            )
        for way in ("head best F1, sure", "head P>=0.9, sure"):
            per = report[model][way]["perKind"]
            bad = sorted(per, key=lambda kind: -(per[kind][0] + per[kind][1]))
            good = [kind for kind in bad if per[kind][0] <= 0.05 and per[kind][1] <= 0.1]
            print(f"   {way}: worst", ", ".join(f"{k} {per[k][0]:.0%}/{per[k][1]:.0%}" for k in bad[:12]))
            print(f"   {way}: good ({len(good)}, at most 5% listed without, 10% not listed)", ", ".join(good))
        OUT.write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
