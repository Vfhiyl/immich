# coco-from-parquet.py PARQUET_DIR COCO_DIR: COCO val2017 as search-cutoff.py reads it (val2017/*.jpg and
# annotations/instances_val2017.json), from the Hugging Face mirror detection-datasets/coco (data/val-*.parquet,
# 4,952 photos: those of val2017 with objects), much faster to download than images.cocodataset.org here.
# Needs pyarrow (not in the service's virtualenv): e.g. `uv venv` + `uv pip install pyarrow`.
import json
import sys
from pathlib import Path

import pyarrow.parquet as pq

# the 80 kinds of objects of COCO, in the order of their numbers in the mirror (0-79)
NAMES = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat", "traffic light",
    "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat", "dog", "horse", "sheep", "cow", "elephant",
    "bear", "zebra", "giraffe", "backpack", "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard",
    "sports ball", "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket", "bottle",
    "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich", "orange", "broccoli",
    "carrot", "hot dog", "pizza", "donut", "cake", "chair", "couch", "potted plant", "bed", "dining table", "toilet",
    "tv", "laptop", "mouse", "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
    "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
]  # fmt: skip


def main() -> None:
    source, target = Path(sys.argv[1]), Path(sys.argv[2])
    (target / "val2017").mkdir(parents=True, exist_ok=True)
    (target / "annotations").mkdir(parents=True, exist_ok=True)
    images, annotations = [], []
    for path in sorted(source.glob("val-*.parquet")):
        table = pq.ParquetFile(path)
        for group in range(table.num_row_groups):
            for row in table.read_row_group(group).to_pylist():
                name = f"{row['image_id']:012d}.jpg"
                (target / "val2017" / name).write_bytes(row["image"]["bytes"])
                images.append({"id": row["image_id"], "file_name": name, "width": row["width"], "height": row["height"]})
                objects = row["objects"]
                for category, area in zip(objects["category"], objects["area"]):
                    annotations.append({"image_id": row["image_id"], "category_id": category, "area": area})
    categories = [{"id": number, "name": name} for number, name in enumerate(NAMES)]
    (target / "annotations" / "instances_val2017.json").write_text(
        json.dumps({"images": images, "annotations": annotations, "categories": categories})
    )
    print(f"{len(images)} photos, {len(annotations)} objects")


if __name__ == "__main__":
    main()
