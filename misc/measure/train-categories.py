# train-categories.py [MODEL ...]: the heads the server tells the categories of photos with (photo-categories.data.ts)
#
# For each model and category: a logistic regression on the image embedding the server keeps (normalized), trained on
# 85% of the photos of train-set.py (of sources whose licences let the weights be shipped: Open Images' training split,
# CORD, DocLayNet, MobileViews, and photos made by synthetic.py), and two thresholds chosen on the other 15%: of its
# best F1 (a photo is of the category) and of a precision of 0.98 (one sure of it, as a category is listed only with
# one: categories.py). Then measured on sets none of the photos it learned from is of (their embeddings cached by
# categories.py), for each category the precision and recall of photos of it, and how often it is listed in a
# library of 500 of them without any photo of it, or not with 5:
#   coco        COCO val2017: its objects (one of at least 5% of a photo; smaller ones left out), complete for its kinds
#   openimages  Open Images V7 validation and test (openimages-set.py): verified of a category; the rest not of it
#   browse      browse-set.py: Places365's scenes (snow, stadium), RVL-CDIP documents, CORD validation receipts,
#               MIDV-500 identity documents, screenshots of AndroidControl and of the app
# A set says nothing of the categories it has no labels of (Places365 of animals), except what is surely not there (no
# cat in a scanned document). Writes server/src/utils/photo-categories.data.ts and prints the measures.
#   machine-learning/.venv/bin/python misc/measure/train-categories.py [ViT-B-32__openai ViT-B-16-SigLIP2__webli]
import base64
import importlib.util
import json
import os
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent
REPO = HERE.parent.parent
OUT = REPO / "server" / "src" / "utils" / "photo-categories.data.ts"


def module(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    assert spec and spec.loader
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[name] = loaded
    spec.loader.exec_module(loaded)
    return loaded


cutoff = module("cutoff", "search-cutoff.py")
measures = module("categories", "categories.py")
CALIBRATION = cutoff.COCO.parent
COCO = cutoff.COCO
# categories a model tells too poorly to list (measured: misc/measure/categories.py, cos-design research): the horses of
# ViT-B-32 are donkeys, cows and zebras too
LEFT_OUT = {"ViT-B-32__openai": {"horse"}}
# the precision of the threshold of a photo surely of a category (a category is listed only with one)
SURE = float(os.environ.get("MEASURE_SURE", "0.95"))
# the categories, and their name in each source
CATEGORIES = {
    "cat": {"coco": "cat", "openimages": "cat"},
    "dog": {"coco": "dog", "openimages": "dog"},
    "bird": {"coco": "bird", "openimages": "bird"},
    "horse": {"coco": "horse", "openimages": "horse"},
    "baby": {"openimages": "baby"},
    "fireworks": {"openimages": "fireworks"},
    "waterfall": {"openimages": "waterfall"},
    "snow": {"openimages": "snow", "browse": "snow"},
    "swimming-pool": {"openimages": "swimming pool"},
    "train": {"coco": "train", "openimages": "train"},
    "airplane": {"coco": "airplane", "openimages": "airplane"},
    "boat": {"coco": "boat", "openimages": "boat"},
    "bus": {"coco": "bus"},
    "motorcycle": {"coco": "motorcycle"},
    "cake": {"coco": "cake", "openimages": "cake"},
    "pizza": {"coco": "pizza"},
    "moon": {"openimages": "moon"},
    "screenshot": {"openimages": "screenshot", "browse": "screenshot"},
    "document": {"browse": "document"},
    "receipt": {"browse": "receipt"},
    "identity-document": {"browse": "identity document"},
}
UTILITY = {"screenshot", "document", "receipt", "identity-document"}
SUBJECT = 0.05  # a COCO object of at least this share of a photo makes it of its kind


def evaluations(model: str):
    """For each source: embeddings, and for each category labels (1 of it, 0 not, -1 nothing said)"""
    cutoff.COCO, cutoff.CACHE = COCO, COCO / "embeddings"
    # COCO
    cutoff.MIN_AREA = SUBJECT
    files, relevant, present = cutoff.load_coco()
    images = np.load(cutoff.CACHE / f"{model}.images.npy")
    labels = {}
    for category, names in CATEGORIES.items():
        y = np.zeros(len(files)) if "coco" in names or category in UTILITY else np.full(len(files), -1.0)
        if "coco" in names:
            y[list(present[names["coco"]])] = -1
            y[list(relevant[names["coco"]])] = 1
        labels[category] = y
    yield "coco", images, labels
    # Open Images: what is not verified of a category taken as not of it
    root = CALIBRATION / "openimages-set"
    data = json.loads((root / "labels.json").read_text())
    images = np.load(root / "embeddings" / f"{model}.images.npy")
    labels = {}
    for category, names in CATEGORIES.items():
        y = np.zeros(len(data["files"]))
        if "openimages" in names:
            y[data["categories"][names["openimages"]]["positive"]] = 1
        elif category not in UTILITY:
            y[:] = -1  # (a category of other sources: Open Images has bus, pizza unlabelled)
        labels[category] = y
    yield "openimages", images, labels
    # browse-set.py: without its COCO photos (the first source has them)
    root = CALIBRATION / "browse"
    data = json.loads((root / "labels.json").read_text())
    images = np.load(root / "embeddings" / f"{model}.images.npy")
    n = len(data["files"])
    coco = np.zeros(n, dtype=bool)
    utility = np.zeros(n, dtype=bool)
    for name in ("document", "receipt", "identity document", "screenshot"):
        utility[data["categories"][name]["positive"]] = True
    # (its COCO photos: the 4,952 just before the screenshots of AndroidControl, the last photos, after a gap in the
    # screenshots: those of a folder come before COCO)
    shots = np.array(sorted(data["categories"]["screenshot"]["positive"]))
    first_android = int(shots[int(np.argmax(np.diff(shots))) + 1]) if len(shots) > 1 else n
    coco[first_android - 4952 : first_android] = True
    keep = ~coco
    labels = {}
    for category, names in CATEGORIES.items():
        if "browse" in names:
            sets = data["categories"][names["browse"]]
            y = np.zeros(n)
            y[sets["ignore"]] = -1
            y[sets["positive"]] = 1
        elif category in UTILITY:
            y = np.zeros(n)  # (no other document, receipt in scenes or the other documents)
            for other in ("document", "receipt", "identity document", "screenshot"):
                y[data["categories"][other]["positive"]] = 0
        else:
            # of animals, vehicles, food: nothing said of scenes; nothing of it in documents and screenshots
            y = np.where(utility, 0.0, -1.0)
        labels[category] = y[keep]
    yield "browse", images[keep], labels


def training(model: str) -> tuple[np.ndarray, dict[str, np.ndarray]]:
    """The embeddings of the photos of train-set.py (made now if not yet) and their labels for each category"""
    root = CALIBRATION / "train-set"
    data = json.loads((root / "labels.json").read_text())
    cutoff.COCO, cutoff.CACHE = root, root / "embeddings"
    # (all made at once the first time: a set of its own, not one grown since)
    images, _ = cutoff.embeddings(model, data["files"], ["a photo"])
    sources = json.loads((root / "sources.json").read_text())
    labels = {}
    for category in CATEGORIES:
        y = np.zeros(len(data["files"]))
        y[data["categories"][category]["positive"]] = 1
        labels[category] = y
    # "Screenshot" of Open Images is mostly not one of a phone or a computer (posters, frames of films and games,
    # photos of screens): left out, neither of it nor not; the screenshots are those of MobileViews and synthetic.py
    for index, source in enumerate(sources):
        if source == "openimages" and labels["screenshot"][index] > 0:
            labels["screenshot"][index] = -1
    return images, labels


def main() -> None:
    models = sys.argv[1:] or ["ViT-B-32__openai", "ViT-B-16-SigLIP2__webli"]
    data: dict[str, dict] = {}
    for model in models:
        x, labels = training(model)
        x = cutoff.unit(x.astype(np.float64))
        held = np.random.default_rng(0).random(len(x)) < 0.15
        parts = list(evaluations(model))
        heads = {}
        print(f"\n== {model}: trained on {int((~held).sum())} photos, thresholds on {int(held.sum())}")
        print(
            "   category            of it | held out: P     R    | elsewhere: P     R    | listed without, not with 5"
        )
        for category in CATEGORIES:
            if category in LEFT_OUT.get(model, set()):
                continue
            y = labels[category]
            known = y >= 0
            train = ~held & known
            chosen_on = held & known
            mean, std = x[train].mean(axis=0), x[train].std(axis=0) + 1e-6
            w, b = measures.train_heads(((x[train] - mean) / std), y[train][:, None], np.ones((train.sum(), 1)))
            w, b = w[:, 0], float(b[0])
            # folded: a logit of the normalized embedding itself
            weights = w / std
            bias = b - float(mean @ weights)
            logits = x[chosen_on] @ weights + bias
            threshold = measures.best_threshold(logits, y[chosen_on])
            sure = max(threshold, measures.best_threshold(logits, y[chosen_on], SURE))
            kept, of_it = logits >= threshold, y[chosen_on] > 0
            precision = (kept & of_it).sum() / max(1, kept.sum())
            recall = (kept & of_it).sum() / max(1, of_it.sum())
            # elsewhere: the sets of the measures, as libraries of 500 photos
            hits = chosen = total = 0
            listed_without = missed = without_cases = with_cases = 0
            rng = np.random.default_rng(1)
            for _, images, other in parts:
                z = other[category]
                known = z >= 0
                if not (z > 0).any():
                    continue
                scores = cutoff.unit(images.astype(np.float64)) @ weights + bias
                taken = scores >= threshold
                hits += int((taken & (z > 0)).sum())
                chosen += int((taken & known).sum())
                total += int((z > 0).sum())
                without, having = np.flatnonzero(z == 0), np.flatnonzero(z > 0)
                for _ in range(20):
                    library = rng.choice(without, size=min(500, len(without)), replace=False)
                    without_cases += 1
                    listed_without += bool(taken[library].sum() >= 3 and (scores[library] >= sure).any())
                    if len(having) >= 5:
                        library = np.concatenate([library[:495], rng.choice(having, 5, replace=False)])
                        with_cases += 1
                        missed += not bool(taken[library].sum() >= 3 and (scores[library] >= sure).any())
            print(
                f"   {category:18s} {int((y > 0).sum()):6d} | {precision:.3f} {recall:.3f} |"
                f" {hits / max(1, chosen):.3f} {hits / max(1, total):.3f} ({total:5d}) |"
                f" {listed_without / max(1, without_cases):.0%}, {missed / max(1, with_cases):.0%}"
            )
            heads[category] = {
                "weights": base64.b64encode(weights.astype("<f4").tobytes()).decode(),
                "bias": round(bias, 6),
                "threshold": round(float(threshold), 6),
                "sure": round(float(sure), 6),
            }
        data[model] = {"dimensions": int(x.shape[1]), "categories": heads}
    head_type = "{ weights: string; bias: number; threshold: number; sure: number }"
    lines = [
        "// Generated by misc/measure/train-categories.py: the heads that tell the categories of a photo from its",
        "// image embedding (normalized), for each model: weights (float32, little-endian, base64) and bias of a",
        "// logistic regression, the threshold of a photo of it and of one sure of it. Do not edit: train again.",
        f"export type PhotoCategoryHead = {head_type};",
        "export const PHOTO_CATEGORY_HEADS: Record<",
        "  string,",
        "  { dimensions: number; categories: Record<string, PhotoCategoryHead> }",
        "> = " + json.dumps(data, indent=2) + ";",
        "",
    ]
    OUT.write_text("\n".join(lines))
    print(f"\nwrote {OUT.relative_to(REPO)}")


if __name__ == "__main__":
    main()
