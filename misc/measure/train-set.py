# train-set.py OUT: the photos the heads of the categories of photos are trained on (train-categories.py), of sources
# whose licences let the weights trained on them be shipped with the server (no set licensed for research only):
#   Open Images V7, its training split only, the photos of its public bucket (annotations CC BY 4.0, images listed as
#     CC BY 2.0): photos of each
#     category verified by people (up to POSITIVE), photos verified not to be of it (up to HARD), photos of anything
#     (OTHERS); a photo is taken as not of a category unless verified to be (its labels are sparse)
#   CORD v2 (CC BY 4.0, naver-clova-ix/cord-v2, train): photos of receipts
#   DocLayNet (CDLA-Permissive-1.0, pierreguillou/DocLayNet-base, train): pages of documents, photographed (synthetic.py)
#   MobileViews (MIT, mllmTeam/MobileViews): screenshots of the apps of phones
#   synthetic.py: receipts, identity documents, pages and screenshots made here (SYNTHETIC of each), many of them
#     photographed onto photos of Open Images
# The evaluation sets of the measures (COCO, Places365, Open Images validation and test, RVL-CDIP, AndroidControl,
# MIDV-500) are none of these. Writes OUT/val2017/<n>.jpg and OUT/labels.json (as browse-set.py: for each category the
# photos of it, and those left out of it), and OUT/sources.json (where each photo comes from).
#   ~/.local/tools/calib-venv/bin/python -I misc/measure/train-set.py ~/.cache/immich-calibration/train-set
import importlib.util
import io
import json
import random
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pyarrow.parquet as pq
from PIL import Image

HERE = Path(__file__).parent
CALIBRATION = Path.home() / ".cache" / "immich-calibration"
OPEN_IMAGES = CALIBRATION / "openimages"
HF = "https://huggingface.co"
IMAGES = "https://open-images-dataset.s3.amazonaws.com/train"
POSITIVE, HARD, OTHERS, SYNTHETIC = 2500, 800, 20000, 1500
MOBILEVIEWS = f"{HF}/datasets/mllmTeam/MobileViews/resolve/main/MobileViews_Screenshots_ViewHierarchies/Parquets/MobileViews_400000-522301.parquet"
MOBILEVIEWS_GROUPS = 6  # of 500 screenshots each, every 40th row group of the file
DOCLAYNET = [
    f"{HF}/api/datasets/pierreguillou/DocLayNet-base/parquet/DocLayNet_2022.08_processed_on_2023.01/train/{n}.parquet"
    for n in range(2)
]
CORD = [f"{HF}/api/datasets/naver-clova-ix/cord-v2/parquet/default/train/{n}.parquet" for n in range(4)]
# the categories, and the classes of Open Images of them (the first: what "not of it" is verified for)
CATEGORIES = {
    "cat": ["Cat"],
    "dog": ["Dog"],
    "bird": ["Bird"],
    "horse": ["Horse"],
    "baby": ["Baby"],
    "fireworks": ["Fireworks"],
    "waterfall": ["Waterfall"],
    "snow": ["Snow"],
    "swimming-pool": ["Swimming pool"],
    "stadium": ["Stadium"],
    "train": ["Train"],
    "airplane": ["Aircraft", "Airplane"],
    "boat": ["Boat"],
    "bus": ["Bus"],
    "motorcycle": ["Motorcycle"],
    "cake": ["Cake"],
    "pizza": ["Pizza"],
    "moon": ["Moon"],
    "screenshot": ["Screenshot"],
    "document": ["Document"],
    "receipt": ["Receipt"],
    "identity-document": [
        "Identity document", "Passport", "License", "Credit card", "Payment card", "Debit card", "Business card",
        "United states passport", "European union passports", "British passport",
    ],
}  # fmt: skip

spec = importlib.util.spec_from_file_location("synthetic", HERE / "synthetic.py")
assert spec and spec.loader
synthetic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(synthetic)


def fetch(url: str, path: Path) -> Path:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(url, path.with_suffix(".part"))
        path.with_suffix(".part").rename(path)
    return path


def open_images(rng: random.Random) -> tuple[list[str], dict[str, set[str]]]:
    """Ids of the photos of the training split to take, and for each category those verified of it"""
    by_name: dict[str, list[str]] = {}
    for line in (OPEN_IMAGES / "oidv7-class-descriptions.csv").read_text().splitlines():
        label, name = line.split(",", 1)
        by_name.setdefault(name.strip('"'), []).append(label)
    classes = {label: (category, index) for category, names in CATEGORIES.items() for index, name in enumerate(names)
               for label in by_name.get(name, [])}  # fmt: skip
    faces = set(by_name["Human face"])
    # only the photos the public bucket has (those with boxes, 1.7 million; the labels are of 9 million)
    listed = fetch(
        "https://storage.googleapis.com/openimages/2018_04/train/train-images-boxable-with-rotation.csv",
        OPEN_IMAGES / "train-images-boxable.csv",
    )
    with listed.open() as lines:
        lines.readline()
        bucket = {line.split(",", 1)[0] for line in lines}
    positive = {category: set() for category in CATEGORIES}
    negative = {category: set() for category in CATEGORIES}
    every: set[str] = set()
    portraits: set[str] = set()
    path = fetch("https://storage.googleapis.com/openimages/v7/oidv7-train-annotations-human-imagelabels.csv",
                 OPEN_IMAGES / "oidv7-train-annotations-human-imagelabels.csv")  # fmt: skip
    with path.open() as lines:
        lines.readline()
        for line in lines:
            image, _, label, confidence = line.rstrip("\n").split(",")
            if image not in bucket:
                continue
            every.add(image)
            verified = float(confidence) == 1
            if label in faces and verified:
                portraits.add(image)
            if label in classes:
                category, index = classes[label]
                if verified:
                    positive[category].add(image)
                elif index == 0:
                    negative[category].add(image)
    chosen: set[str] = set()
    for category in CATEGORIES:
        negative[category] -= positive[category]
        chosen |= set(rng.sample(sorted(positive[category]), min(POSITIVE, len(positive[category]))))
        chosen |= set(rng.sample(sorted(negative[category]), min(HARD, len(negative[category]))))
    chosen |= set(rng.sample(sorted(every - chosen), OTHERS))
    positive["portrait"] = set(rng.sample(sorted(portraits - chosen), 600))
    return sorted(chosen | positive["portrait"]), positive


def download(images: list[str]) -> dict[str, Path]:
    """The photos of Open Images, kept by their id, scaled to at most 640 pixels"""
    folder = OPEN_IMAGES / "images"
    folder.mkdir(parents=True, exist_ok=True)

    def one(image: str) -> tuple[str, Path | None]:
        target = folder / f"{image}.jpg"
        if target.exists():
            return image, target
        try:
            with urllib.request.urlopen(f"{IMAGES}/{image}.jpg", timeout=60) as response:
                photo = Image.open(io.BytesIO(response.read())).convert("RGB")
        except Exception:
            return image, None
        photo.thumbnail((640, 640))
        photo.save(target.with_suffix(".part"), "JPEG", quality=90)
        target.with_suffix(".part").rename(target)
        return image, target

    with ThreadPoolExecutor(32) as pool:
        return {image: path for image, path in pool.map(one, images) if path is not None}


def rows(urls: list[str], column: str, folder: str):
    for n, url in enumerate(urls):
        path = fetch(url, CALIBRATION / folder / f"{n}.parquet")
        table = pq.ParquetFile(path)
        for group in range(table.num_row_groups):
            for row in table.read_row_group(group, columns=[column]).column(0).to_pylist():
                yield row["bytes"]


def mobileviews():
    """Screenshots of MobileViews, some row groups of a file read by ranges (the file is 16 GB)"""
    import fsspec

    folder = CALIBRATION / "mobileviews"
    folder.mkdir(parents=True, exist_ok=True)
    kept = sorted(folder.glob("*.png"))
    if not kept:
        with fsspec.filesystem("http").open(MOBILEVIEWS, block_size=8 * 1024 * 1024) as file:
            table = pq.ParquetFile(file)
            for group in range(0, table.num_row_groups, max(1, table.num_row_groups // MOBILEVIEWS_GROUPS))[
                :MOBILEVIEWS_GROUPS
            ]:
                for n, row in enumerate(table.read_row_group(group, columns=["image_content"]).column(0).to_pylist()):
                    (folder / f"{group:03d}-{n:03d}.png").write_bytes(row if isinstance(row, bytes) else row["bytes"])
        kept = sorted(folder.glob("*.png"))
    for path in kept:
        yield path.read_bytes()


def main() -> None:
    out = Path(sys.argv[1])
    (out / "val2017").mkdir(parents=True, exist_ok=True)
    rng = random.Random(0)
    files: list[str] = []
    sources: list[str] = []
    labels: dict[str, set[int]] = {category: set() for category in CATEGORIES}

    def add(image: Image.Image | bytes, source: str, categories: tuple[str, ...] = ()) -> None:
        photo = Image.open(io.BytesIO(image)) if isinstance(image, bytes) else image
        photo = photo.convert("RGB")
        photo.thumbnail((800, 800))
        name = f"{len(files):06d}.jpg"
        photo.save(out / "val2017" / name, "JPEG", quality=90)
        for category in categories:
            labels[category].add(len(files))
        files.append(name)
        sources.append(source)

    images, positive = open_images(rng)
    paths = download(images)
    print(f"Open Images: {len(paths)} of {len(images)} photos")
    for image in images:
        if image in paths and image not in positive["portrait"]:
            of = tuple(category for category in CATEGORIES if image in positive[category])
            add(paths[image].read_bytes(), "openimages", of)
    backgrounds = [paths[image] for image in rng.sample(sorted(paths), 3000)]
    portraits = [paths[image] for image in positive["portrait"] if image in paths]

    def background() -> Image.Image:
        return Image.open(rng.choice(backgrounds))

    for data in rows(CORD, "image", "cord-train"):
        add(data, "cord", ("receipt",))
    pages = list(rows(DOCLAYNET, "image", "doclaynet"))
    for data in rng.sample(pages, min(len(pages), SYNTHETIC)):
        page = synthetic.document(rng, Image.open(io.BytesIO(data)))
        add(synthetic.photograph(rng, page, background()) if rng.random() < 0.6 else page, "doclaynet", ("document",))
    for data in mobileviews():
        add(data, "mobileviews", ("screenshot",))
    pictures = [Image.open(rng.choice(backgrounds)).copy() for _ in range(200)]
    for _ in range(SYNTHETIC):
        add(
            synthetic.photograph(rng, synthetic.receipt(rng), background())
            if rng.random() < 0.8
            else synthetic.receipt(rng),
            "synthetic",
            ("receipt",),
        )
        card = synthetic.identity_document(
            rng, Image.open(rng.choice(portraits)) if portraits and rng.random() < 0.8 else None
        )
        add(synthetic.photograph(rng, card, background()), "synthetic", ("identity-document",))
        page = synthetic.document(rng)
        add(synthetic.photograph(rng, page, background()) if rng.random() < 0.6 else page, "synthetic", ("document",))
        add(synthetic.screenshot(rng, pictures), "synthetic", ("screenshot",))

    (out / "labels.json").write_text(
        json.dumps(
            {"files": files, "categories": {c: {"positive": sorted(p), "ignore": []} for c, p in labels.items()}}
        )
    )
    (out / "sources.json").write_text(json.dumps(sources))
    for category, of in labels.items():
        print(f"{category}: {len(of)} photos")
    print(f"{len(files)} photos")


if __name__ == "__main__":
    main()
