# train-categories.py [MODEL ...]: the heads the server tells the categories of photos with (photo-categories.data.ts)
#
# For each model and category: a logistic regression on the image embedding the server keeps (normalized), trained on
# 80% of the labelled photos, and two thresholds chosen on the other 20%: of its best F1 (a photo is of the category)
# and of a precision of 0.98 (one sure of it, as a category is listed only with one: categories.py). Photos, from what
# the measures downloaded (their embeddings cached by categories.py):
#   coco        COCO val2017: its objects (one of at least 5% of a photo; smaller ones left out), complete for its kinds
#   openimages  Open Images V7 (openimages-set.py): verified of a category; the rest taken as not of it (most are not)
#   browse      browse-set.py: Places365's scenes (snow, stadium), documents, receipts, identity documents, screenshots
# A source says nothing of the categories it has no labels of (Places365 of animals), except what is surely not there
# (no cat in a scanned document). Writes server/src/utils/photo-categories.data.ts and prints the measure on the 20%.
#   machine-learning/.venv/bin/python misc/measure/train-categories.py [ViT-B-32__openai ViT-B-16-SigLIP2__webli]
import base64
import importlib.util
import json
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
    "stadium": {"openimages": "stadium", "browse": "stadium"},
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


def sources(model: str):
    """For each source: embeddings, and for each category labels (1 of it, 0 not, -1 nothing said)"""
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


def main() -> None:
    models = sys.argv[1:] or ["ViT-B-32__openai", "ViT-B-16-SigLIP2__webli"]
    data: dict[str, dict] = {}
    for model in models:
        parts = list(sources(model))
        x = cutoff.unit(np.concatenate([images for _, images, _ in parts]).astype(np.float64))
        rng = np.random.default_rng(0)
        test = rng.random(len(x)) < 0.2
        heads = {}
        print(f"\n== {model}: {len(x)} photos")
        print("   category            photos  of it | precision recall (20% held out) | sure: precision recall")
        for category in CATEGORIES:
            y = np.concatenate([labels[category] for _, _, labels in parts])
            known = y >= 0
            train, held = known & ~test, known & test
            mean, std = x[train].mean(axis=0), x[train].std(axis=0) + 1e-6
            w, b = measures.train_heads(((x[train] - mean) / std), y[train][:, None], np.ones((train.sum(), 1)))
            w, b = w[:, 0], float(b[0])
            # folded: a logit of the normalized embedding itself
            weights = w / std
            bias = b - float(mean @ weights)
            logits = x[held] @ weights + bias
            threshold = measures.best_threshold(logits, y[held])
            sure = max(threshold, measures.best_threshold(logits, y[held], 0.98))
            kept, of_it = logits >= threshold, y[held] > 0
            surely = logits >= sure
            precision = (kept & of_it).sum() / max(1, kept.sum())
            recall = (kept & of_it).sum() / max(1, of_it.sum())
            sure_precision = (surely & of_it).sum() / max(1, surely.sum())
            sure_recall = (surely & of_it).sum() / max(1, of_it.sum())
            print(
                f"   {category:18s} {known.sum():7d} {int((y > 0).sum()):6d} | {precision:.3f}     {recall:.3f}"
                f"                  | {sure_precision:.3f}     {sure_recall:.3f}"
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
