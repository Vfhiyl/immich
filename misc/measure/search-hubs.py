# search-hubs.py [MODEL ...]: photos that come up for any query ("hubs"), and taking them down (NNN)
#
# A reported library of screenshots and posters had cards of a big word ("有奖") that scored about 3 standard
# deviations above the mean for almost any short Chinese query, and passed the cut-off of smart search when nothing
# else did. CLIP-like models match text drawn in a photo. Nearest Neighbor Normalization (NNN, EMNLP 2024,
# arXiv 2410.24114) lowers each photo's similarity by how similar it is to queries in general:
#   s'(q, r) = s(q, r) - alpha * b(r),  b(r) = the mean similarity of r to its k most similar queries of a bank,
# which needs no training and can be worked out once for each photo. This measures it on the library of
# search-cutoff.py (COCO val2017, its queries in English and Chinese) with hubs added: cards of a big Chinese or
# English word, drawn here, relevant to none of the queries. A bank of common short words in both languages, none of
# them a query. For alpha and k, with the cut-off of the server (3 deviations above the mean of the scores): the mean F1
# of the queries, and how often a card passes the cut-off or is among the 20 first.
#   machine-learning/.venv/bin/python misc/measure/search-hubs.py [ViT-B-16-SigLIP2__webli]
import importlib.util
import io
import json
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("cutoff", HERE / "search-cutoff.py")
assert spec and spec.loader
cutoff = importlib.util.module_from_spec(spec)
sys.modules["cutoff"] = cutoff
spec.loader.exec_module(cutoff)

FONT = os.environ.get("MEASURE_FONT", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc")
OUT = Path(os.environ.get("MEASURE_OUT", "/tmp/search-hubs.json"))
CARD_WORDS = [
    "有奖", "求教", "研效", "解题", "讨论", "通知", "公告", "活动", "报名", "福利", "招聘", "分享", "直播", "回顾",
    "预告", "揭晓", "精选", "推荐", "专题", "周报", "SALE", "NEWS", "HELP", "EVENT", "QUIZ",
]  # fmt: skip
COLORS = ["#f8a055", "#a8d86e", "#8e5bb8", "#f5d58a", "#5bb8e8", "#e86e6e", "#6ec2b8", "#444444"]
# common short words, none of them a query (the queries are the 80 kinds of objects of COCO)
BANK = (
    "sky sunset beach mountain city street food party family baby snow flower tree river night rain lake forest sea "
    "road house building bridge garden park sun moon cloud grass field desert winter summer spring autumn kitchen room "
    "office school church market shop restaurant coffee tea bread fruit vegetable meat fish rice noodle soup dessert "
    "drink beer wine water fire smoke light shadow window door wall floor roof stairs table lamp mirror picture paint "
    "art music song dance game sport ball team player race run walk swim climb ride drive fly travel trip holiday "
    "wedding birthday gift card letter note paper word text sign poster screen phone message friend child man woman "
    "girl boy old young happy sad smile face hand eye hair dress shirt hat shoe bag box toy doll robot car-park map "
    "money price ticket news report chart graph table-data code app logo icon button menu photo selfie screenshot"
).split() + (
    "天空 日落 海滩 山 城市 街道 美食 聚会 家人 宝宝 雪 花 树 河 夜景 雨 湖 森林 海 路 房子 建筑 桥 花园 公园 太阳 月亮 云 "
    "草地 田野 沙漠 冬天 夏天 春天 秋天 厨房 房间 办公室 学校 教堂 市场 商店 餐厅 咖啡 茶 面包 水果 蔬菜 肉 鱼 米饭 面条 "
    "汤 甜点 饮料 啤酒 葡萄酒 水 火 烟 光 影子 窗户 门 墙 地板 屋顶 楼梯 桌子 灯 镜子 画 艺术 音乐 歌 舞蹈 游戏 运动 球队 "
    "比赛 跑步 散步 游泳 爬山 骑车 开车 飞 旅行 假期 婚礼 生日 礼物 卡片 信 笔记 纸 字 文字 标志 海报 屏幕 消息 朋友 孩子 "
    "男人 女人 女孩 男孩 老人 年轻 开心 难过 微笑 脸 手 眼睛 头发 裙子 衬衫 帽子 鞋 包 盒子 玩具 娃娃 机器人 地图 钱 价格 "
    "票 新闻 报告 图表 代码 应用 图标 按钮 菜单 照片 自拍 截图 的 了 是 我 你 他 大 小 好 新 龙 毛 水 天 人 心"
).split()


def card(word: str, color: str) -> bytes:
    """A card of a big word under a bar, as the reported ones"""
    image = Image.new("RGB", (480, 480), "#fdf8ee")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, 480, 56), fill=color)
    for x in (400, 425, 450):
        draw.ellipse((x - 6, 22, x + 6, 34), fill="white")
    font = ImageFont.truetype(FONT, 200 if len(word) <= 2 else 120, index=2)  # (index 2: Simplified Chinese)
    box = draw.textbbox((0, 0), word, font=font)
    draw.text(((480 - box[2] - box[0]) / 2, 56 + (424 - box[3] - box[1]) / 2), word, fill="black", font=font)
    out = io.BytesIO()
    image.save(out, "JPEG", quality=90)
    return out.getvalue()


def embed_extra(model: str, cards: list[bytes], bank: list[str]) -> tuple[np.ndarray, np.ndarray]:
    path = cutoff.CACHE / f"{model}.hubs.npz"
    if path.exists():
        cached = np.load(path)
        if len(cached["cards"]) == len(cards) and len(cached["bank"]) == len(bank):
            return cached["cards"], cached["bank"]
    service = cutoff.measure.Service(
        {"MACHINE_LEARNING_PRELOAD__CLIP__VISUAL": model, "MACHINE_LEARNING_PRELOAD__CLIP__TEXTUAL": model}
    )
    try:
        card_vectors = cutoff.embed(service, model, "clip-visual", list(cards), threads=4)
        bank_vectors = cutoff.embed(service, model, "clip-textual", list(bank), threads=4)
    finally:
        service.stop()
    np.savez(path, cards=card_vectors, bank=bank_vectors)
    return card_vectors, bank_vectors


def main() -> None:
    files, relevant, present = cutoff.load_coco()
    kinds = sorted(relevant)
    cards = [card(word, COLORS[index % len(COLORS)]) for index, word in enumerate(CARD_WORDS)]
    report = {}
    for model in sys.argv[1:] or ["ViT-B-16-SigLIP2__webli", "ViT-B-32__openai"]:
        languages = {
            "en": [(f"a photo of a {kind}", kind) for kind in kinds] + [(kind, kind) for kind in kinds],
            "zh": [(f"一张{cutoff.CHINESE[kind]}的照片", kind) for kind in kinds]
            + [(cutoff.CHINESE[kind], kind) for kind in kinds],
        }
        queries = languages["en"] + languages["zh"]
        # none of the queries is a word of the bank: they would lower the photos relevant to them
        bank = list(dict.fromkeys(word for word in BANK if word not in {query for query, _ in queries}))
        photos, texts = cutoff.embeddings(model, files, [query for query, _ in queries])
        card_vectors, bank_vectors = embed_extra(model, cards, bank)
        images = np.concatenate([photos, card_vectors])
        hubs = np.arange(len(photos), len(images))
        bank_scores = images @ bank_vectors.T  # photos x bank
        sample = np.random.default_rng(0).choice(len(images), size=min(cutoff.SAMPLE, len(images)), replace=False)
        report[model] = {}
        print(f"\n== {model}: {len(photos)} photos + {len(hubs)} cards, bank of {len(bank)} words")
        for language, chosen in [("en", languages["en"]), ("zh", languages["zh"])]:
            vectors = np.stack([texts[[query for query, _ in queries].index(query)] for query, _ in chosen])
            rows = []
            for alpha in (0.0, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0):
                for k in (16, 64, 128, 300):
                    if alpha == 0.0 and k != 16:
                        continue
                    bias = np.sort(bank_scores, axis=1)[:, -k:].mean(axis=1)
                    for deviations in (2.5, 3.0, 3.5):
                        f1, passed, in_top = [], [], []
                        for (_, kind), text in zip(chosen, vectors):
                            scores = images @ text - alpha * bias
                            threshold = scores[sample].mean() + deviations * scores[sample].std()
                            kept = scores >= threshold
                            wanted = relevant[kind]
                            if wanted:
                                f1.append(cutoff.score(kept, wanted, present[kind] - relevant[kind])[2])
                            passed.append(bool(kept[hubs].any()))
                            top = np.argsort(scores)[::-1][:20]
                            in_top.append(int(np.isin(top, hubs).sum()))
                        rows.append(
                            {
                                "alpha": alpha,
                                "k": k,
                                "deviations": deviations,
                                "f1": float(np.mean(f1)),
                                "cardsPass": float(np.mean(passed)),
                                "cardsInTop20": float(np.mean(in_top)),
                            }
                        )
            report[model][language] = rows
            print(f"-- {language} ({len(chosen)} queries): alpha k dev | F1 | queries a card passes | cards in top 20")
            base = next(row for row in rows if row["alpha"] == 0.0 and row["deviations"] == 3.0)
            best = max(rows, key=lambda row: row["f1"] - row["cardsPass"])
            for row in [base, best, *sorted(rows, key=lambda row: -row["f1"])[:4]]:
                print(
                    f"   {row['alpha']:<4g} {row['k']:<3d} {row['deviations']:<3g} | {row['f1']:.3f} |"
                    f" {row['cardsPass']:.0%} | {row['cardsInTop20']:.2f}"
                )
        OUT.write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
