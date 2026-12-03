# openimages-set.py OUT: a set of photos of categories to browse by, labelled by people, for categories.py
# (MEASURE_SET=OUT): from Open Images V7 (annotations CC BY 4.0, images listed as CC BY 2.0), its image-level labels
# verified by people, in its validation and test sets: a photo is of a category if verified for one of its classes, not
# of it if verified not to be of its first class (the rest, unverified, is left out of that category). Those verified
# not to be of a class were proposed for it by a model and rejected: the hardest photos for it, not a library's mix.
# Takes up to POSITIVE photos of each category and NEGATIVE verified not to be, and OTHERS of anything, downloaded from
# the dataset's public bucket (scaled to at most 640 pixels), into OUT/val2017 and OUT/labels.json (as browse-set.py).
#   ~/.local/tools/calib-venv/bin/python -I misc/measure/openimages-set.py ~/.cache/immich-calibration/openimages-set
import csv
import io
import json
import random
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image

CACHE = Path.home() / ".cache" / "immich-calibration" / "openimages"
ANNOTATIONS = "https://storage.googleapis.com/openimages/v7"
IMAGES = "https://open-images-dataset.s3.amazonaws.com"
SPLITS = ("validation", "test")
POSITIVE, NEGATIVE, OTHERS = 300, 500, 3000
# categories to browse by: the classes of Open Images of them (the first: what "not of it" is verified for)
CATEGORIES = {
    "mountain": ["Mountain", "Hill"],
    "snow": ["Snow"],
    "beach": ["Beach"],
    "sea": ["Sea", "Ocean"],
    "waterfall": ["Waterfall"],
    "river or lake": ["River", "Lake"],
    "grassland": ["Grassland"],
    "flowers": ["Flower", "Rose", "Sunflower", "Tulip"],
    "fireworks": ["Fireworks"],
    "moon": ["Moon"],
    "christmas tree": ["Christmas tree"],
    "skyscraper": ["Skyscraper"],
    "stadium": ["Stadium"],
    "swimming pool": ["Swimming pool"],
    "tower": ["Tower"],
    "lighthouse": ["Lighthouse"],
    "statue": ["Statue", "Sculpture"],
    "cat": ["Cat"],
    "dog": ["Dog"],
    "bird": ["Bird"],
    "fish": ["Fish"],
    "insect": ["Insect"],
    "horse": ["Horse"],
    "baby": ["Baby"],
    "food": ["Food", "Cake", "Pizza", "Bread", "Fruit", "Vegetable", "Seafood", "Dessert"],
    "cake": ["Cake"],
    "fruit": ["Fruit"],
    "drink": ["Drink", "Wine", "Beer"],
    "car": ["Car"],
    "bicycle": ["Bicycle"],
    "airplane": ["Aircraft"],
    "train": ["Train"],
    "boat": ["Boat"],
    "toy": ["Toy"],
    "book": ["Book"],
    "painting": ["Painting"],
    "drawing or cartoon": ["Drawing", "Cartoon"],
    "map": ["Map"],
    "poster": ["Poster"],
    "screenshot": ["Screenshot"],
}


def fetch(url: str, path: Path) -> Path:
    if not path.exists():
        urllib.request.urlretrieve(url, path.with_suffix(".part"))
        path.with_suffix(".part").rename(path)
    return path


def main() -> None:
    out = Path(sys.argv[1])
    (out / "val2017").mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    names_path = fetch(f"{ANNOTATIONS}/oidv7-class-descriptions.csv", CACHE / "oidv7-class-descriptions.csv")
    by_name: dict[str, list[str]] = {}
    for row in csv.reader(names_path.open()):
        by_name.setdefault(row[1], []).append(row[0])
    classes = {label: (category, index) for category, names in CATEGORIES.items() for index, name in enumerate(names)
               for label in by_name[name]}  # fmt: skip
    # image -> split, and for each category: verified of it / verified not of its first class
    split_of: dict[str, str] = {}
    positive: dict[str, set[str]] = {category: set() for category in CATEGORIES}
    negative: dict[str, set[str]] = {category: set() for category in CATEGORIES}
    every: list[str] = []
    for split in SPLITS:
        name = {"validation": "val"}.get(split, split)
        path = fetch(
            f"{ANNOTATIONS}/oidv7-{name}-annotations-human-imagelabels.csv",
            CACHE / f"oidv7-{name}-annotations-human-imagelabels.csv",
        )
        for row in csv.DictReader(path.open()):
            image = row["ImageID"]
            if image not in split_of:
                split_of[image] = split
                every.append(image)
            if row["LabelName"] in classes:
                category, index = classes[row["LabelName"]]
                if float(row["Confidence"]) == 1:
                    positive[category].add(image)
                elif index == 0:
                    negative[category].add(image)
    rng = random.Random(0)
    chosen: set[str] = set()
    for category in CATEGORIES:
        negative[category] -= positive[category]
        chosen |= set(rng.sample(sorted(positive[category]), min(POSITIVE, len(positive[category]))))
        chosen |= set(rng.sample(sorted(negative[category]), min(NEGATIVE, len(negative[category]))))
    chosen |= set(rng.sample(sorted(set(every) - chosen), OTHERS))
    images = sorted(chosen)

    # the photos, kept by their id (scaled to at most 640 pixels), whichever set they are taken in
    photos = CACHE / "images"
    photos.mkdir(exist_ok=True)

    def download(image: str) -> bool:
        target = photos / f"{image}.jpg"
        if target.exists():
            return True
        try:
            with urllib.request.urlopen(f"{IMAGES}/{split_of[image]}/{image}.jpg", timeout=60) as response:
                photo = Image.open(io.BytesIO(response.read())).convert("RGB")
        except Exception:
            return False
        photo.thumbnail((640, 640))
        photo.save(target.with_suffix(".part"), "JPEG", quality=90)
        target.with_suffix(".part").rename(target)
        return True

    with ThreadPoolExecutor(32) as pool:
        downloaded = list(pool.map(download, images))
    kept = [image for image, ok in zip(images, downloaded) if ok]
    index = {image: n for n, image in enumerate(kept)}
    files = []
    for n, image in enumerate(kept):
        target = out / "val2017" / f"{n:06d}.jpg"
        target.unlink(missing_ok=True)
        target.hardlink_to(photos / f"{image}.jpg")
        files.append(target.name)
    labels = {
        "files": files,
        "categories": {
            category: {
                "positive": sorted(index[i] for i in positive[category] if i in index),
                # every photo neither verified of it nor verified not to be: left out
                "ignore": sorted(
                    set(index.values()) - {index[i] for i in positive[category] | negative[category] if i in index}
                ),
            }
            for category in CATEGORIES
        },
        "verifiedNot": {
            category: sorted(index[i] for i in negative[category] if i in index) for category in CATEGORIES
        },
    }
    (out / "labels.json").write_text(json.dumps(labels))
    for category, sets in labels["categories"].items():
        print(f"{category}: {len(sets['positive'])} of it, {len(labels['verifiedNot'][category])} verified not")
    print(f"{len(files)} photos ({len(images) - len(files)} could not be downloaded)")


if __name__ == "__main__":
    main()
