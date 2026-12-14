# search-tiers.py [MODEL ...]: where smart search by text draws the line between the photos that match a query and
# the rest, shown after them as less relevant
#
# A search by text orders the library by the debiased similarity of each photo to the query (search-hubs.py); the
# server shows those above a line as matching. Until now the line was SMART_SEARCH_CUTOFF (search-cutoff.py): 3
# standard deviations above the mean of the query's scores over a sample of the library. A reported library about
# half of which were photos of children found none for "小朋友": photos of what makes much of a library do not stand
# out of it. This measures rules for the line in the cases a library can be in, all on debiased scores:
#   - natural: the set as it is (COCO val2017: 80 kinds of objects, "person" in 40% of its photos; browse-set.py:
#     scenes of Places365 and documents among photos of anything);
#   - concentrated: libraries where the photos of the query make 5%, 20% or 50% of them (its photos and others of
#     none of it, sampled);
#   - absent: the set without any photo of the query: what is shown as matching is wrong;
#   - hubs: the cards of a big word of search-hubs.py added: how often one is shown as matching;
#   - queries of children ("baby", "小朋友", "孩子"...): the photos of babies of Open Images (openimages-set.py,
#     verified by people) and those verified not to be, among the photos of COCO with no person in them.
# Rules, all on debiased similarities: z (k deviations above the mean of the sample: the rule before, at 3), absolute
# (a similarity of the model), either (z at 3, or the absolute), mixture (k deviations above the mean of the photos the
# query is not about: the lower of two normal distributions fitted to the sample, background()), z or mixture. For
# each rule, the constant of the best mean F1 over every case of COCO and browse, of those whose absent queries show no
# more than with the rule before (median and 90th percentile), and the mixture at MEASURE_MIXTURE (5) for every model.
# Reported: precision, recall and F1 of each case, how many an absent query shows (median, 90th percentile, share of
# absent queries showing any) and how often a card is shown. Every photo is still shown, after those that match: the
# order (relevant of the first 20) is reported for the debiased and the raw similarity, as the bank of the bias has
# words that are queries too ("baby", "孩子"). MEASURE_SETS: the sets (coco,browse,children), MEASURE_SERVICE_ENV as
# for models.py (a large model takes longer to prepare than the service's worker timeout:
# {"MACHINE_LEARNING_WORKER_TIMEOUT": "3600"}).
# Prints a report and writes JSON (MEASURE_OUT, default /tmp/search-tiers.json). Run with the service's virtualenv:
#   machine-learning/.venv/bin/python misc/measure/search-tiers.py [ViT-B-16-SigLIP2__webli ViT-B-32__openai]
import importlib.util
import json
import os
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).parent


def load(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


cutoff = load("cutoff", "search-cutoff.py")
hubs = load("hubs", "search-hubs.py")

CALIBRATION = Path.home() / ".cache" / "immich-calibration"
OUT = Path(os.environ.get("MEASURE_OUT", "/tmp/search-tiers.json"))
WEIGHT, NEIGHBOURS = 1.25, 128  # SMART_SEARCH_DEBIAS
SHARES = (0.05, 0.2, 0.5)
LARGEST = 2000  # photos of a concentrated library, at most
ABSOLUTE = np.round(np.arange(-0.30, 0.40, 0.0025), 4)

BROWSE_ZH = {
    "beach": "海滩", "mountain": "山", "snow": "雪景", "forest": "森林", "lake or river": "湖泊或河流",
    "city street": "城市街道", "garden": "花园", "countryside": "乡村田野", "desert": "沙漠", "temple": "寺庙",
    "amusement park": "游乐园", "stadium": "体育场", "document": "文件", "receipt": "收据", "identity document": "身份证",
    "screenshot": "手机截图",
}  # fmt: skip
CHILDREN = [
    "baby", "a photo of a baby", "child", "a child", "kids playing", "宝宝", "婴儿", "小朋友", "孩子", "儿童",
    "小孩子在玩耍",
]  # fmt: skip


class Set:
    """A labelled set: its photos' embeddings, and for each query the photos relevant and those left out of it"""

    def __init__(self, name: str, images: np.ndarray, queries: list[tuple[str, np.ndarray, set[int], set[int]]]):
        self.name, self.images, self.queries = name, images, queries


def coco(model: str) -> Set:
    cutoff.COCO, cutoff.CACHE = CALIBRATION / "coco", CALIBRATION / "coco" / "embeddings"
    files, relevant, present = cutoff.load_coco()
    kinds = sorted(relevant)
    texts = [f"a photo of a {k}" for k in kinds] + kinds
    texts += [f"一张{cutoff.CHINESE[k]}的照片" for k in kinds] + [cutoff.CHINESE[k] for k in kinds]
    images, vectors = cutoff.embeddings(model, files, texts)
    queries = [
        (text, vector, relevant[kind], present[kind] - relevant[kind])
        for text, vector, kind in zip(texts, vectors, kinds * 4)
    ]
    return Set("coco", images, queries)


def browse(model: str) -> Set:
    root = CALIBRATION / "browse"
    cutoff.COCO, cutoff.CACHE = root, root / "embeddings"
    labels = json.loads((root / "labels.json").read_text())
    files, kinds = labels["files"], sorted(labels["categories"])
    prompts = load("categories", "categories.py").PROMPTS
    texts = (
        [prompts[k] for k in kinds]
        + kinds
        + [f"一张{BROWSE_ZH[k]}的照片" for k in kinds]
        + [BROWSE_ZH[k] for k in kinds]
    )
    images, vectors = cutoff.embeddings(model, files, texts)
    queries = []
    for text, vector, kind in zip(texts, vectors, kinds * 4):
        category = labels["categories"][kind]
        queries.append((text, vector, set(category["positive"]), set(category["ignore"])))
    return Set("browse", images, queries)


def children(model: str) -> Set:
    """Photos of babies of Open Images (verified by people) and those verified not to be, among the photos of COCO
    with no person in them"""
    root = CALIBRATION / "openimages-set"
    cutoff.COCO, cutoff.CACHE = root, root / "embeddings"
    labels = json.loads((root / "labels.json").read_text())
    babies, vectors = cutoff.embeddings(model, labels["files"], CHILDREN)
    category = labels["categories"]["baby"]
    chosen = sorted(category["positive"]) + sorted(set(labels["verifiedNot"]["baby"]) - set(category["positive"]))
    cutoff.COCO, cutoff.CACHE = CALIBRATION / "coco", CALIBRATION / "coco" / "embeddings"
    files, _, present = cutoff.load_coco()
    photos, _ = cutoff.embeddings(model, files, ["dog"])
    others = sorted(set(range(len(files))) - present["person"])
    images = np.concatenate([babies[chosen], photos[others]])
    relevant = set(range(len(category["positive"])))
    return Set("children", images, [(text, vector, relevant, set()) for text, vector in zip(CHILDREN, vectors)])


def bias_of(images: np.ndarray, bank: np.ndarray) -> np.ndarray:
    scores = images @ bank.T
    return np.sort(scores, axis=1)[:, -NEIGHBOURS:].mean(axis=1)


def sample_of(library: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    return library if len(library) <= cutoff.SAMPLE * 1.5 else rng.choice(library, size=cutoff.SAMPLE, replace=False)


def background(sample: np.ndarray, iterations: int = 100) -> tuple[float, float]:
    """The mean and deviation of the scores of the photos a query is not about: the lower of two normal distributions
    fitted to the scores of the sample (expectation-maximization; a score distribution model of IR, Arampatzis et al.
    SIGIR 2009), the photos it is about making the other if there are many of them"""
    x = np.asarray(sample, dtype=np.float64)
    mean, deviation = x.mean(), x.std()
    means = np.array([np.percentile(x, 25), np.percentile(x, 90)])
    deviations = np.array([deviation, deviation])
    weights = np.array([0.5, 0.5])
    for _ in range(iterations):
        density = weights * np.exp(-0.5 * ((x[:, None] - means) / deviations) ** 2) / deviations
        resp = density / np.maximum(density.sum(axis=1, keepdims=True), 1e-300)
        total = resp.sum(axis=0)
        if np.any(total < 1e-9):
            return mean, deviation
        weights = total / len(x)
        means = (resp * x[:, None]).sum(axis=0) / total
        deviations = np.sqrt(
            np.maximum((resp * (x[:, None] - means) ** 2).sum(axis=0) / total, (deviation * 0.05) ** 2)
        )
    low = int(np.argmin(means))
    return float(means[low]), float(deviations[low])


Z = np.round(np.arange(1.5, 6.01, 0.25), 2)
RULES = {"z": Z, "absolute": ABSOLUTE, "either": ABSOLUTE, "mixture": Z, "z or mixture": Z}
CURRENT = ("z", 3.0)
MIXTURE = float(os.environ.get("MEASURE_MIXTURE", "5"))


def keep(scores: np.ndarray, sample: np.ndarray) -> dict[str, np.ndarray]:
    """For each rule, a matrix (constants x photos) of what it shows as matching"""
    sampled = scores[sample]
    mean, deviation = sampled.mean(), sampled.std()
    mixture_mean, mixture_deviation = background(sampled)
    z3 = scores >= mean + 3 * deviation
    absolute = scores[None, :] >= ABSOLUTE[:, None]
    mixture = scores[None, :] >= (mixture_mean + Z * mixture_deviation)[:, None]
    return {
        "z": scores[None, :] >= (mean + Z * deviation)[:, None],
        "absolute": absolute,
        "either": absolute | z3[None, :],
        "mixture": mixture,
        "z or mixture": mixture | z3[None, :],
    }


def f1s(kept: np.ndarray, relevant: np.ndarray, ignored: np.ndarray) -> np.ndarray:
    """Precision, recall, F1 of each row (constants x 3)"""
    counted = kept & ~ignored[None, :]
    hits = (counted & relevant[None, :]).sum(axis=1)
    chosen = counted.sum(axis=1)
    wanted = max(int(relevant.sum()), 1)
    precision = np.where(chosen > 0, hits / np.maximum(chosen, 1), 0.0)
    recall = hits / wanted
    f1 = np.where(precision + recall > 0, 2 * precision * recall / np.maximum(precision + recall, 1e-9), 0.0)
    return np.stack([precision, recall, f1], axis=1)


def measure_set(data: Set, bank: np.ndarray, cards: np.ndarray) -> dict:
    rng = np.random.default_rng(0)
    n = len(data.images)
    bias = bias_of(data.images, bank)
    card_bias = bias_of(cards, bank)
    results: dict = {"natural": [], "absent": [], "cards": [], "order": []}
    for share in SHARES:
        results[f"{share:.0%}"] = []
    for text, vector, relevant_set, ignored_set in data.queries:
        if not relevant_set:
            continue
        raw = data.images @ vector
        scores = raw - WEIGHT * bias
        relevant = np.zeros(n, dtype=bool)
        relevant[list(relevant_set)] = True
        ignored = np.zeros(n, dtype=bool)
        ignored[list(ignored_set)] = True
        measured = ~ignored

        # natural, with the cards of big words among the photos
        card_scores = cards @ vector - WEIGHT * card_bias
        with_cards = np.concatenate([scores, card_scores])
        sample = sample_of(np.arange(len(with_cards)), rng)
        kept = keep(with_cards, sample)
        rows = {}
        for rule, matrix in kept.items():
            rows[rule] = f1s(matrix[:, :n], relevant, ignored).tolist()
        results["natural"].append({"query": text, "rows": rows, "share": float(relevant[measured].mean())})
        results["cards"].append({rule: matrix[:, n:].any(axis=1).tolist() for rule, matrix in kept.items()})

        # the order: of the measured photos, the relevant among the first 20 (debiased, raw)
        order = {}
        for name, by in (("debiased", scores), ("raw", raw)):
            first = [i for i in np.argsort(-by) if measured[i]][:20]
            order[name] = float(relevant[first].mean())
        results["order"].append({"query": text, **order})

        # absent: the measured photos of none of it
        absent = np.flatnonzero(measured & ~relevant)
        kept_absent = keep(scores[absent], sample_of(np.arange(len(absent)), rng))
        results["absent"].append({rule: matrix.sum(axis=1).tolist() for rule, matrix in kept_absent.items()})

        # concentrated
        positives = np.flatnonzero(relevant)
        negatives = np.flatnonzero(measured & ~relevant)
        for share in SHARES:
            take = min(len(positives), int(LARGEST * share), int(len(negatives) * share / (1 - share)))
            if take < 10:
                continue
            chosen = np.concatenate(
                [
                    rng.choice(positives, size=take, replace=False),
                    rng.choice(negatives, size=int(take * (1 - share) / share), replace=False),
                ]
            )
            local = keep(scores[chosen], sample_of(np.arange(len(chosen)), rng))
            results[f"{share:.0%}"].append(
                {
                    rule: f1s(matrix, relevant[chosen], np.zeros(len(chosen), dtype=bool)).tolist()
                    for rule, matrix in local.items()
                }
            )
    return results


CASES = ["natural", *(f"{s:.0%}" for s in SHARES)]


def rows_of(results: dict, case: str, rule: str) -> np.ndarray:
    """queries x constants x (precision, recall, F1)"""
    return np.array([e["rows"][rule] if case == "natural" else e[rule] for e in results[case]])


def summarize(results: dict, rule: str, index: int) -> dict:
    """The mean of each case for a rule at a constant"""
    row = {}
    for case in CASES:
        if results[case]:
            row[case] = rows_of(results, case, rule)[:, index].mean(axis=0).round(3).tolist()
    counts = np.array([e[rule][index] for e in results["absent"]])
    row["absent"] = [float(np.median(counts)), float(np.percentile(counts, 90)), float((counts > 0).mean())]
    row["cards"] = float(np.mean([e[rule][index] for e in results["cards"]]))
    return row


def choose(sets: dict[str, dict], rule: str) -> int:
    """The constant of a rule of the best mean F1 over every case of COCO and browse, of those whose absent queries
    show no more than with the current rule (median and 90th percentile, of each set)"""
    f1 = np.zeros(len(RULES[rule]))
    fine = np.ones(len(RULES[rule]), dtype=bool)
    current = int(np.argmin(np.abs(RULES[CURRENT[0]] - CURRENT[1])))
    for name in [name for name in ("coco", "browse") if name in sets]:
        results = sets[name]
        f1 += sum(rows_of(results, case, rule)[:, :, 2].mean(axis=0) for case in CASES)
        counts = np.array([e[rule] for e in results["absent"]])
        base = np.array([e[CURRENT[0]][current] for e in results["absent"]])
        fine &= (np.median(counts, axis=0) <= np.median(base)) & (
            np.percentile(counts, 90, axis=0) <= np.percentile(base, 90)
        )
    return int(np.argmax(np.where(fine, f1, -1)))


def main() -> None:
    report = {}
    for model in sys.argv[1:] or ["ViT-B-16-SigLIP2__webli", "ViT-B-32__openai"]:
        cutoff.COCO, cutoff.CACHE = CALIBRATION / "coco", CALIBRATION / "coco" / "embeddings"
        bank_words = list(dict.fromkeys(hubs.BANK))
        cards_images = [hubs.card(w, hubs.COLORS[i % len(hubs.COLORS)]) for i, w in enumerate(hubs.CARD_WORDS)]
        # (the bank of the server: that of search-hubs.py, none of its words a query of COCO)
        coco_queries = {f"a photo of a {k}" for k in cutoff.CHINESE} | set(cutoff.CHINESE)
        coco_queries |= {f"一张{v}的照片" for v in cutoff.CHINESE.values()} | set(cutoff.CHINESE.values())
        bank_words = [w for w in bank_words if w not in coco_queries]
        cards, bank = hubs.embed_extra(model, cards_images, bank_words)
        sets = {}
        for loader in [globals()[name] for name in os.environ.get("MEASURE_SETS", "coco,browse,children").split(",")]:
            try:
                data = loader(model)
            except FileNotFoundError as error:
                print(f"   ({loader.__name__}: {error})")
                continue
            sets[data.name] = measure_set(data, bank, cards)
        report[model] = {}
        print(f"\n== {model}")
        chosen = {rule: choose(sets, rule) for rule in RULES}
        chosen["z"] = int(np.argmin(np.abs(Z - CURRENT[1])))
        for name, results in sets.items():
            report[model][name] = {"results": results, "summary": {}}
            print(f"-- {name} ({len(results['natural'])} queries): P R F1 by case | absent median p90 any | cards")
            # (the mixture at one constant for every model: for a model without a measured line)
            fixed = [("mixture", int(np.argmin(np.abs(Z - MIXTURE))))]
            for rule, index in [*chosen.items(), *fixed]:
                row = summarize(results, rule, index)
                label = f"{rule} {RULES[rule][index]:g}"
                report[model][name]["summary"][label] = row
                cases = "  ".join(f"{case} {' '.join(f'{v:.2f}' for v in row[case])}" for case in CASES if case in row)
                absent = row["absent"]
                print(
                    f"   {label:16s} {cases} | absent {absent[0]:g} {absent[1]:g} {absent[2]:.0%} | cards {row['cards']:.0%}"
                )
            order = results["order"]
            print(
                f"   order: relevant of the first 20, debiased {np.mean([o['debiased'] for o in order]):.2f},"
                f" raw {np.mean([o['raw'] for o in order]):.2f}"
            )
            if name == "children":
                index = chosen["mixture"]
                for entry, absent in zip(results["natural"], results["absent"]):
                    f = np.array(entry["rows"]["z"])[chosen["z"]]
                    m = np.array(entry["rows"]["mixture"])[index]
                    print(f"     {entry['query']:14s} z3 P{f[0]:.2f} R{f[1]:.2f}  mixture P{m[0]:.2f} R{m[1]:.2f}")
        OUT.write_text(json.dumps(report))


if __name__ == "__main__":
    main()
