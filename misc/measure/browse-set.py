# browse-set.py OUT [SCREENSHOTS]: a set of labelled photos of the categories browsing needs that COCO has not, for
# categories.py (MEASURE_SET=OUT): scenes (Places365's validation photos, in categories of several of its classes) and
# what is not a photo of something (documents, receipts, identity documents, screenshots), among photos of anything.
# From the Hugging Face mirrors, downloaded by this script into ~/.cache/immich-calibration (only to measure: some of
# them are licensed for research alone):
#   places365-val  dpdl-benchmark/Places365-Validation (36,500 photos, 100 of each of 365 classes) and its class names
#   rvlcdip        jordyvl/rvl_cdip_100_examples_per_class, test (400 scanned documents of 16 kinds)
#   cord           naver-clova-ix/cord-v2, validation (100 photos of receipts, CC BY 4.0)
#   midv500        Noaman/midv500, train and validation (279 photos of identity documents)
#   android-control smolagents/android-control, 6 parts of its test (screenshots of phones, 2 of each task: those of a
#                  task look alike, and would be on both sides of a fold)
#   coco           the photos of search-cutoff.py (COCO val2017): photos of anything
# SCREENSHOTS: a folder of more screenshots (PNG), if given.
# Writes OUT/val2017/<n>.jpg and OUT/labels.json: {"files": [...], "categories": {name: {"positive": [...],
# "ignore": [...]}}} (ignored: neither right nor wrong for that category, as a coast for beaches). Needs pyarrow:
#   ~/.local/tools/calib-venv/bin/python -I misc/measure/browse-set.py ~/.cache/immich-calibration/browse [DIR]
import base64
import io
import json
import random
import sys
import urllib.request
from pathlib import Path

import pyarrow.parquet as pq
from PIL import Image

CACHE = Path.home() / ".cache" / "immich-calibration"
HF = "https://huggingface.co/api/datasets"
SOURCES = {
    "places365-val": [f"dpdl-benchmark/Places365-Validation/parquet/default/train/{n}.parquet" for n in range(5)],
    "rvlcdip": ["jordyvl/rvl_cdip_100_examples_per_class/parquet/default/test/0.parquet"],
    "cord": ["naver-clova-ix/cord-v2/parquet/default/validation/0.parquet"],
    # real screenshots of phones (1080 x 2400) of hundreds of apps, as people use them (Google's AndroidControl)
    "android-control": [f"smolagents/android-control/parquet/default/test/{n}.parquet" for n in range(6)],
    "midv500": [
        "Noaman/midv500/parquet/default/train/0.parquet",
        "Noaman/midv500/parquet/default/validation/0.parquet",
    ],
}
PLACES_NAMES = "https://raw.githubusercontent.com/CSAILVision/places365/master/categories_places365.txt"
# scenes: Places365 classes that are of it, and those too near it to count either way
SCENES = {
    "beach": (["beach"], ["coast", "ocean", "sandbar", "islet", "beach_house", "boardwalk", "lagoon"]),
    "mountain": (
        ["mountain", "mountain_path", "mountain_snowy", "valley"],
        [
            "canyon",
            "volcano",
            "glacier",
            "cliff",
            "butte",
            "ski_slope",
            "ski_resort",
            "crevasse",
            "rock_arch",
            "badlands",
        ],
    ),
    "snow": (
        ["snowfield", "ski_slope", "ski_resort", "mountain_snowy", "glacier", "iceberg", "igloo"],
        ["ice_skating_rink/outdoor", "ice_floe", "ice_shelf", "crevasse", "mountain"],
    ),
    "forest": (
        ["forest/broadleaf", "forest_path", "forest_road", "bamboo_forest", "rainforest"],
        ["park", "tree_farm", "tree_house", "swamp", "mountain_path", "botanical_garden", "japanese_garden"],
    ),
    "lake or river": (
        ["lake/natural", "river", "waterfall", "swimming_hole"],
        ["pond", "creek", "harbor", "boathouse", "lagoon", "marsh", "fishpond", "canal/natural", "dam"],
    ),
    "city street": (
        ["street", "downtown", "skyscraper"],
        ["alley", "crosswalk", "plaza", "office_building", "building_facade", "shopfront", "highway", "bazaar/outdoor"],
    ),
    "garden": (
        ["formal_garden", "botanical_garden", "japanese_garden", "topiary_garden", "zen_garden", "roof_garden"],
        ["vegetable_garden", "park", "yard", "lawn", "greenhouse/outdoor", "orchard", "courtyard", "patio"],
    ),
    "countryside": (
        ["field/wild", "field/cultivated", "wheat_field", "corn_field", "hayfield"],
        ["field_road", "pasture", "rice_paddy", "vineyard", "orchard", "farm", "vegetable_garden", "lawn", "barn"],
    ),
    "desert": (["desert/sand", "desert/vegetation", "desert_road"], ["badlands", "butte", "canyon", "dune"]),
    "temple": (
        ["temple/asia", "pagoda"],
        ["church/outdoor", "mosque/outdoor", "synagogue/outdoor", "palace", "castle", "oriental_pavilion", "tower"],
    ),
    "amusement park": (
        ["amusement_park", "water_park", "playground"],
        ["carrousel", "amusement_arcade", "arena/rodeo"],
    ),
    "stadium": (
        ["stadium/baseball", "stadium/football", "stadium/soccer", "soccer_field", "baseball_field", "football_field"],
        ["athletic_field/outdoor", "arena/hockey", "arena/performance", "racecourse", "volleyball_court/outdoor"],
    ),
}
OTHER_PLACES = 8000  # photos of the other classes of Places365, as photos of anything
# Places365 gives a photo one class, of classes that overlap (a beach is often a coast's, a pier's, a harbor's): a photo
# of another class is not taken as not of a scene, unless it is indoors (IO_places365.txt) or of a scene that is
# surely another (a beach is no forest), else left out
NATURE = {"beach", "mountain", "snow", "forest", "lake or river", "countryside", "desert"}
BUILT = {"city street", "temple", "amusement park", "stadium"}
APART = {
    *((a, b) for a in NATURE for b in BUILT),
    *(("garden", b) for b in ("beach", "desert", "snow", "city street", "stadium")),
    ("beach", "forest"), ("beach", "snow"), ("desert", "forest"), ("desert", "snow"), ("desert", "lake or river"),
}  # fmt: skip
PLACES_IO = "https://raw.githubusercontent.com/CSAILVision/places365/master/IO_places365.txt"


def download(name: str) -> list[Path]:
    folder = CACHE / name
    folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for source in SOURCES[name]:
        path = folder / source.replace("/", "_")
        if not path.exists():
            urllib.request.urlretrieve(f"{HF}/{source}", path.with_suffix(".part"))
            path.with_suffix(".part").rename(path)
        paths.append(path)
    return paths


def jpeg(data: bytes) -> bytes:
    image = Image.open(io.BytesIO(data)).convert("RGB")
    out = io.BytesIO()
    image.save(out, "JPEG", quality=92)
    return out.getvalue()


def main() -> None:
    out = Path(sys.argv[1])
    (out / "val2017").mkdir(parents=True, exist_ok=True)
    files: list[str] = []
    categories: dict[str, dict[str, set[int]]] = {}

    def add(data: bytes, positive: list[str] = (), ignore: list[str] = ()) -> None:
        name = f"{len(files):06d}.jpg"
        (out / "val2017" / name).write_bytes(jpeg(data))
        for category in positive:
            categories.setdefault(category, {"positive": set(), "ignore": set()})["positive"].add(len(files))
        for category in ignore:
            categories.setdefault(category, {"positive": set(), "ignore": set()})["ignore"].add(len(files))
        files.append(name)

    # scenes
    names_path = CACHE / "places365-val" / "categories_places365.txt"
    io_path = CACHE / "places365-val" / "IO_places365.txt"
    for url, path in ((PLACES_NAMES, names_path), (PLACES_IO, io_path)):
        if not path.exists():
            urllib.request.urlretrieve(url, path)
    names = {int(n): c.split("/", 2)[2] for c, n in (line.split() for line in names_path.read_text().splitlines())}
    indoors = {c.split("/", 2)[2] for c, io in (line.split() for line in io_path.read_text().splitlines()) if io == "1"}
    of_scene = {place: scene for scene, (positive, _) in SCENES.items() for place in positive}

    def scene_labels(place: str) -> tuple[list[str], list[str]]:
        """The scenes a photo of this class of Places365 is of, and those it is left out of"""
        positive = [scene for scene, (places, _) in SCENES.items() if place in places]
        ignore = []
        for scene in SCENES:
            if scene in positive or place in indoors:
                continue
            others = [other for other, (places, _) in SCENES.items() if place in places]
            if not others or not all((scene, o) in APART or (o, scene) in APART for o in others):
                ignore.append(scene)
        return positive, ignore

    wanted = set(of_scene) | {place for _, ignored in SCENES.values() for place in ignored}
    others = []
    for path in download("places365-val"):
        table = pq.ParquetFile(path)
        for group in range(table.num_row_groups):
            for row in table.read_row_group(group).to_pylist():
                place = names[row["label"]]
                if place in wanted:
                    add(row["image"]["bytes"], *scene_labels(place))
                else:
                    others.append((row["image"]["bytes"], place))
    for data, place in random.Random(0).sample(others, OTHER_PLACES):
        add(data, *scene_labels(place))
    del others
    scenes = list(SCENES)

    # what is not a photo of something: the scenes say nothing of it
    def rows(name: str, column: str):
        for path in download(name):
            yield from (row[column]["bytes"] for row in pq.read_table(path, columns=[column]).to_pylist())

    for data in rows("rvlcdip", "image"):
        add(data, ["document"], scenes)
    for data in rows("cord", "image"):
        add(data, ["receipt"], ["document", *scenes])
    for data in rows("midv500", "pixel_values"):
        add(data, ["identity document"], ["document", *scenes])
    if len(sys.argv) > 2:
        for path in sorted(Path(sys.argv[2]).glob("*.png")):
            add(path.read_bytes(), ["screenshot"], ["document", *scenes])
    # photos of anything: of no category of what is not a photo, of any scene
    coco = CACHE / "coco" / "val2017"
    for path in sorted(coco.glob("*.jpg")):
        add(path.read_bytes(), [], scenes)
    # (after the others, so that the embeddings of those made before stay where they were)
    for path in download("android-control"):
        for shots in pq.read_table(path, columns=["screenshots_b64"]).column(0).to_pylist():
            for position in sorted({len(shots) // 3, 2 * len(shots) // 3}):
                add(base64.b64decode(shots[position]), ["screenshot"], ["document", *scenes])

    labels = {
        "files": files,
        "categories": {
            name: {"positive": sorted(sets["positive"]), "ignore": sorted(sets["ignore"] - sets["positive"])}
            for name, sets in categories.items()
        },
    }
    (out / "labels.json").write_text(json.dumps(labels))
    for name, sets in labels["categories"].items():
        print(f"{name}: {len(sets['positive'])} photos, {len(sets['ignore'])} left out")
    print(f"{len(files)} photos")


if __name__ == "__main__":
    main()
