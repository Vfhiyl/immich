# synthetic.py: photos made here of what people keep photos of besides scenes (receipts, identity documents, pages of
# documents, screenshots), varied, to train the categories of photos on (train-set.py) without data of others.
# Each maker takes a random generator and gives a picture (PIL, RGB); photograph() puts a flat one (a receipt, a card,
# a page) into a photo of a table or anything, at an angle, lit unevenly, as a phone takes it.
#   machine-learning/.venv/bin/python misc/measure/synthetic.py OUT [N]: N of each, to look at
import io
import math
import random
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps

FONTS = Path("/usr/share/fonts")
LATIN = [
    "truetype/liberation/LiberationSans-Regular.ttf",
    "truetype/liberation/LiberationSans-Bold.ttf",
    "truetype/liberation/LiberationSerif-Regular.ttf",
    "truetype/liberation/LiberationMono-Regular.ttf",
    "truetype/ubuntu/Ubuntu-R.ttf",
    "truetype/ubuntu/Ubuntu-B.ttf",
    "opentype/urw-base35/NimbusSans-Regular.otf",
    "opentype/urw-base35/NimbusRoman-Regular.otf",
    "opentype/urw-base35/NimbusMonoPS-Regular.otf",
    "opentype/urw-base35/C059-Roman.otf",
    "truetype/noto/NotoSans-Regular.ttf",
    "truetype/noto/NotoSerif-Regular.ttf",
    "truetype/noto/NotoSansMono-Regular.ttf",
]
MONO = [
    "truetype/liberation/LiberationMono-Regular.ttf",
    "truetype/liberation/LiberationMono-Bold.ttf",
    "opentype/urw-base35/NimbusMonoPS-Regular.otf",
    "truetype/noto/NotoSansMono-Regular.ttf",
    "truetype/wqy/wqy-microhei.ttc",
]
CJK = [
    ("opentype/noto/NotoSansCJK-Regular.ttc", 2),
    ("opentype/noto/NotoSansCJK-Bold.ttc", 2),
    ("opentype/noto/NotoSerifCJK-Regular.ttc", 2),
    ("truetype/wqy/wqy-microhei.ttc", 0),
    ("truetype/wqy/wqy-zenhei.ttc", 0),
]


def font(rng: random.Random, size: int, cjk: bool = False, mono: bool = False) -> ImageFont.FreeTypeFont:
    if cjk:
        candidates = [(path, index) for path, index in CJK if (FONTS / path).exists()]
        path, index = rng.choice(candidates)
        return ImageFont.truetype(str(FONTS / path), size, index=index)
    candidates = [path for path in (MONO if mono else LATIN) if (FONTS / path).exists()]
    return ImageFont.truetype(str(FONTS / rng.choice(candidates)), size)


# ------------------------------------------------------------------------------------------------------------- text
HANZI = (
    "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行"
    "学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然"
    "前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无"
    "系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组"
    "见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处府研质量店铺餐饮超市便利商品价格合计找零现金支付宝微信"
)
WORDS = (
    "the of and to in is for on with as by at from this that be are was it an or which you have not all can more has "
    "one new other will about their there when time been some would also into only its first over after any these "
    "price total item order receipt store tax cash card change date thank visit please keep coffee bread milk water "
    "chicken rice tea juice salad soup cake pizza burger sandwich noodle apple banana orange quantity amount service"
).split()


def hanzi(rng: random.Random, n: int) -> str:
    return "".join(rng.choice(HANZI) for _ in range(n))


def words(rng: random.Random, n: int) -> str:
    text = " ".join(rng.choice(WORDS) for _ in range(n))
    return text[:1].upper() + text[1:]


# ---------------------------------------------------------------------------------------------- taking a photo of it
def _perspective(src: list[tuple[float, float]], dst: list[tuple[float, float]]) -> list[float]:
    """The coefficients PIL's PERSPECTIVE transform takes to map dst (in the output) back to src"""
    import numpy as np

    rows = []
    for (x, y), (u, v) in zip(dst, src):
        rows.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        rows.append([0, 0, 0, x, y, 1, -v * x, -v * y])
    a = np.array(rows, dtype=float)
    b = np.array([c for point in src for c in point], dtype=float)
    return list(np.linalg.solve(a, b))


def photograph(rng: random.Random, flat: Image.Image, background: Image.Image | None) -> Image.Image:
    """`flat` (a receipt, a card, a page) as a phone photographs it: on `background` (a photo of anything, else a plain
    surface), filling much of the frame, at an angle, in perspective, unevenly lit, a little blurred, noisy, compressed"""
    width, height = rng.choice([(1200, 1600), (1600, 1200), (1080, 1440), (1440, 1080), (1000, 1000)])
    if background is None or rng.random() < 0.25:
        tone = rng.choice(
            [(205, 170, 125), (120, 85, 60), (230, 230, 225), (60, 60, 65), (180, 190, 200), (150, 120, 90)]
        )
        canvas = Image.new("RGB", (width, height), tone)
        grain = Image.effect_noise((width // 4, height // 4), rng.uniform(8, 25)).resize((width, height))
        canvas = Image.blend(canvas, Image.merge("RGB", [grain] * 3), 0.15)
    else:
        canvas = ImageOps.fit(background.convert("RGB"), (width, height))
        canvas = canvas.filter(ImageFilter.GaussianBlur(rng.uniform(0, 3)))
    # the object: a share of the frame, turned, in perspective
    fill = rng.uniform(0.45, 0.9)
    scale = fill * min(width / flat.width, height / flat.height)
    w, h = max(1, int(flat.width * scale)), max(1, int(flat.height * scale))
    obj = flat.convert("RGBA").resize((w, h), Image.LANCZOS)
    cx, cy = width / 2 + rng.uniform(-0.12, 0.12) * width, height / 2 + rng.uniform(-0.12, 0.12) * height
    angle = math.radians(rng.uniform(-25, 25))
    corners = [(-w / 2, -h / 2), (w / 2, -h / 2), (w / 2, h / 2), (-w / 2, h / 2)]
    tilt = rng.uniform(0, 0.18)
    placed = []
    for index, (x, y) in enumerate(corners):
        # a side farther from the camera is shorter
        shrink = 1 - tilt if (index in (0, 1)) == (rng.random() < 0.5) else 1
        x *= shrink
        rx, ry = x * math.cos(angle) - y * math.sin(angle), x * math.sin(angle) + y * math.cos(angle)
        placed.append((cx + rx + rng.uniform(-0.02, 0.02) * w, cy + ry + rng.uniform(-0.02, 0.02) * h))
    coefficients = _perspective([(0, 0), (w, 0), (w, h), (0, h)], placed)
    warped = obj.transform((width, height), Image.PERSPECTIVE, coefficients, Image.BICUBIC)
    # its shadow on the surface
    shadow = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    alpha = warped.getchannel("A").filter(ImageFilter.GaussianBlur(rng.uniform(6, 20)))
    shadow.putalpha(alpha.point(lambda value: int(value * rng.uniform(0.2, 0.5))))
    offset = (int(rng.uniform(-15, 15)), int(rng.uniform(5, 25)))
    canvas = canvas.convert("RGBA")
    canvas.alpha_composite(shadow, offset)
    canvas.alpha_composite(warped)
    photo = canvas.convert("RGB")
    # light from a side, warmer or colder, brighter or darker
    import numpy as np

    direction = rng.uniform(0, 2 * math.pi)
    ys, xs = np.mgrid[0:height, 0:width]
    ramp = (xs / width - 0.5) * math.cos(direction) + (ys / height - 0.5) * math.sin(direction)
    ramp = (ramp - ramp.min()) / (ramp.max() - ramp.min() + 1e-9)
    gradient = Image.fromarray((ramp * 255).astype("uint8"))
    photo = Image.composite(photo, ImageEnhance.Brightness(photo).enhance(rng.uniform(0.55, 0.9)), gradient)
    r, g, b = photo.split()
    warmth = rng.uniform(-12, 12)
    photo = Image.merge("RGB", (r.point(lambda v: v + warmth), g, b.point(lambda v: v - warmth)))
    photo = ImageEnhance.Contrast(photo).enhance(rng.uniform(0.85, 1.15))
    if rng.random() < 0.4:
        photo = photo.filter(ImageFilter.GaussianBlur(rng.uniform(0.5, 1.8)))
    noise = Image.effect_noise((width, height), rng.uniform(4, 14))
    photo = Image.blend(photo, Image.merge("RGB", [noise] * 3), rng.uniform(0.03, 0.08))
    out = io.BytesIO()
    photo.save(out, "JPEG", quality=rng.randint(70, 92))
    return Image.open(out).convert("RGB")


# ------------------------------------------------------------------------------------------------------------ receipt
def receipt(rng: random.Random) -> Image.Image:
    """A till receipt on thermal paper: a store, items and prices, totals, a code, in Chinese or a Latin script"""
    chinese = rng.random() < 0.5
    width = rng.choice([384, 448, 512, 576])
    size = rng.randint(18, 24)
    body = font(rng, size, cjk=chinese, mono=not chinese)
    bold = font(rng, int(size * rng.uniform(1.3, 1.8)), cjk=chinese)
    lines: list[tuple[str, ImageFont.FreeTypeFont, str]] = []
    store = (
        (hanzi(rng, rng.randint(2, 5)) + rng.choice(["超市", "便利店", "餐厅", "咖啡", "药房", "书店"]))
        if chinese
        else (
            words(rng, rng.randint(1, 3)).upper() + rng.choice([" MARKET", " CAFE", " STORE", " PHARMACY", " DELI", ""])
        )
    )
    lines.append((store, bold, "center"))
    for _ in range(rng.randint(1, 3)):
        lines.append((hanzi(rng, rng.randint(6, 14)) if chinese else words(rng, rng.randint(3, 6)), body, "center"))
    lines.append(("-" * 40, body, "left"))
    lines.append(
        (
            f"20{rng.randint(15, 26)}-{rng.randint(1, 12):02d}-{rng.randint(1, 28):02d} {rng.randint(0, 23):02d}:{rng.randint(0, 59):02d}",
            body,
            "left",
        )
    )
    total = 0.0
    for _ in range(rng.randint(2, 14)):
        name = hanzi(rng, rng.randint(2, 6)) if chinese else words(rng, rng.randint(1, 3))
        quantity, price = rng.randint(1, 4), round(rng.uniform(0.5, 60), 2)
        total += quantity * price
        lines.append((f"{name[:16]:<16} {quantity} x {price:>6.2f}", body, "left"))
    lines.append(("-" * 40, body, "left"))
    labels = ("合计", "实收", "找零") if chinese else ("TOTAL", "CASH", "CHANGE")
    paid = math.ceil(total / 10) * 10
    for label, value in zip(labels, (total, paid, paid - total)):
        lines.append((f"{label:<12}{value:>14.2f}", bold if label in ("合计", "TOTAL") else body, "left"))
    lines.append(
        (
            "谢谢惠顾，欢迎再次光临"
            if chinese
            else rng.choice(["THANK YOU", "Thank you for shopping!", "PLEASE COME AGAIN"]),
            body,
            "center",
        )
    )
    line_height = int(size * 1.45)
    height = 40 + sum(int(f.size * 1.45) for _, f, _ in lines) + (90 if rng.random() < 0.6 else 0) + 40
    paper = Image.new("RGB", (width, height), (rng.randint(238, 252), rng.randint(236, 250), rng.randint(230, 246)))
    draw = ImageDraw.Draw(paper)
    ink = rng.randint(20, 90)
    y = 30
    for text, f, align in lines:
        box = draw.textbbox((0, 0), text, font=f)
        x = (width - (box[2] - box[0])) / 2 if align == "center" else 16
        draw.text((x, y), text, fill=(ink, ink, ink), font=f)
        y += int(f.size * 1.45)
    del line_height
    if y + 80 < height:
        # a barcode
        x = rng.randint(30, 80)
        while x < width - 40:
            bar = rng.choice([2, 2, 3, 4])
            draw.rectangle((x, y + 10, x + bar - 1, y + 70), fill=(ink, ink, ink))
            x += bar + rng.choice([2, 3, 4])
    # faded thermal print, a crease or two
    paper = Image.blend(paper, Image.new("RGB", paper.size, paper.getpixel((0, 0))), rng.uniform(0.0, 0.35))
    for _ in range(rng.randint(0, 3)):
        crease = rng.randint(0, height)
        draw = ImageDraw.Draw(paper)
        draw.line((0, crease, width, crease + rng.randint(-20, 20)), fill=(200, 200, 195), width=rng.randint(1, 3))
    return paper


# -------------------------------------------------------------------------------------------------- identity document
def identity_document(rng: random.Random, portrait: Image.Image | None = None) -> Image.Image:
    """A card of identity (a size of ID-1, or a page of a passport): a pattern, an issuer, a portrait, fields, a
    number, sometimes a chip and machine readable lines; of no real country"""
    passport = rng.random() < 0.3
    width, height = (1250, 880) if passport else (856, 540)
    base = tuple(rng.randint(170, 245) for _ in range(3))
    card = Image.new("RGB", (width, height), base)
    draw = ImageDraw.Draw(card)
    # a guilloche of fine curves
    tint = tuple(max(0, c - rng.randint(25, 70)) for c in base)
    for k in range(rng.randint(12, 30)):
        phase, freq, amp = rng.uniform(0, 6.28), rng.uniform(0.01, 0.04), rng.uniform(10, 60)
        y0 = rng.uniform(0, height)
        points = [(x, y0 + amp * math.sin(freq * x + phase + k)) for x in range(0, width, 6)]
        draw.line(points, fill=tint, width=1)
    chinese = rng.random() < 0.4
    header = font(rng, rng.randint(26, 40), cjk=chinese)
    issuer = (
        (hanzi(rng, rng.randint(4, 8)) + rng.choice(["身份证", "居住证", "驾驶证", "护照", "工作证"]))
        if chinese
        else (
            words(rng, rng.randint(2, 4)).upper()
            + rng.choice([" IDENTITY CARD", " DRIVING LICENCE", " PASSPORT", " RESIDENCE PERMIT"])
        )
    )
    draw.rectangle((0, 0, width, int(height * 0.16)), fill=tuple(max(0, c - 60) for c in base))
    draw.text((24, int(height * 0.04)), issuer, fill=(250, 250, 250), font=header)
    # the portrait
    pw, ph = int(width * 0.26), int(height * 0.6)
    px, py = (width - pw - 30) if rng.random() < 0.3 else 30, int(height * 0.22)
    if portrait is not None:
        face = ImageOps.fit(portrait.convert("RGB"), (pw, ph))
        face = ImageEnhance.Color(face).enhance(rng.uniform(0.0, 1.0))
        card.paste(face, (px, py))
    else:
        draw.rectangle((px, py, px + pw, py + ph), fill=(200, 200, 205))
        draw.ellipse((px + pw * 0.25, py + ph * 0.15, px + pw * 0.75, py + ph * 0.55), fill=(150, 140, 135))
        draw.ellipse((px + pw * 0.1, py + ph * 0.6, px + pw * 0.9, py + ph * 1.2), fill=(90, 90, 100))
    # fields
    label = font(rng, rng.randint(14, 18), cjk=chinese)
    value = font(rng, rng.randint(20, 28), cjk=chinese)
    x0 = 60 + pw if px < width / 2 else 30
    y = py
    names = (
        ["姓名", "性别", "民族", "出生", "住址", "有效期限"]
        if chinese
        else ["Surname", "Given names", "Sex", "Date of birth", "Place of birth", "Date of expiry"]
    )
    for name in names[: rng.randint(4, 6)]:
        draw.text((x0, y), name, fill=(90, 90, 100), font=label)
        text = hanzi(rng, rng.randint(2, 10)) if chinese else words(rng, rng.randint(1, 3)).upper()
        if rng.random() < 0.4:
            text = f"{rng.randint(1, 28):02d}.{rng.randint(1, 12):02d}.{rng.randint(1940, 2020)}"
        draw.text((x0, y + label.size + 2), text, fill=(20, 20, 30), font=value)
        y += label.size + value.size + 14
    number = "".join(str(rng.randint(0, 9)) for _ in range(rng.choice([9, 12, 18])))
    draw.text(
        (x0, height - 70),
        number,
        fill=(140, 20, 20) if rng.random() < 0.4 else (20, 20, 30),
        font=font(rng, 30, mono=True),
    )
    if not passport and rng.random() < 0.5:
        cx, cy = x0 + rng.randint(200, 360), py + 10
        draw.rounded_rectangle((cx, cy, cx + 70, cy + 55), 8, fill=(212, 175, 55), outline=(150, 120, 30))
    if passport or rng.random() < 0.3:
        mrz = font(rng, 26, mono=True)
        for line in range(2):
            text = "".join(rng.choice("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<<<<") for _ in range(44))
            draw.text((20, height - 110 + line * 34), text, fill=(20, 20, 20), font=mrz)
    # a signature
    sx, sy = x0, height - 120
    points = [(sx + i * 6, sy + 12 * math.sin(i * rng.uniform(0.3, 0.9))) for i in range(rng.randint(15, 40))]
    draw.line(points, fill=(30, 30, 120), width=2)
    # rounded corners
    mask = Image.new("L", card.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, width, height), 30 if not passport else 8, fill=255)
    rgba = card.convert("RGBA")
    rgba.putalpha(mask)
    return rgba


# ---------------------------------------------------------------------------------------------------------- document
def document(rng: random.Random, page: Image.Image | None = None) -> Image.Image:
    """A page of a document: one of DocLayNet if given (reports, manuals, articles, laws, patents, tenders), else a
    letter or a form of paragraphs and a table, in Chinese or a Latin script"""
    if page is not None:
        return page.convert("RGB")
    width, height = 850, 1100
    paper = Image.new("RGB", (width, height), (rng.randint(240, 255),) * 3)
    draw = ImageDraw.Draw(paper)
    chinese = rng.random() < 0.5
    title = font(rng, rng.randint(26, 36), cjk=chinese)
    body = font(rng, rng.randint(15, 19), cjk=chinese)
    draw.text(
        (70, 70),
        hanzi(rng, rng.randint(6, 14)) if chinese else words(rng, rng.randint(3, 7)),
        fill=(0, 0, 0),
        font=title,
    )
    y = 140
    while y < height - 120:
        if rng.random() < 0.15:
            # a table
            rows, columns = rng.randint(3, 7), rng.randint(2, 5)
            cell = (width - 140) / columns
            for r in range(rows + 1):
                draw.line((70, y + r * 30, width - 70, y + r * 30), fill=(60, 60, 60))
            for c in range(columns + 1):
                draw.line((70 + c * cell, y, 70 + c * cell, y + rows * 30), fill=(60, 60, 60))
            for r in range(rows):
                for c in range(columns):
                    text = hanzi(rng, rng.randint(2, 5)) if chinese else words(rng, rng.randint(1, 2))
                    draw.text((76 + c * cell, y + r * 30 + 6), text, fill=(20, 20, 20), font=body)
            y += rows * 30 + 30
            continue
        for _ in range(rng.randint(2, 7)):
            text = hanzi(rng, rng.randint(25, 38)) if chinese else words(rng, rng.randint(9, 14))
            draw.text((70, y), text, fill=(20, 20, 20), font=body)
            y += int(body.size * 1.7)
        y += 20
    return paper


# -------------------------------------------------------------------------------------------------------- screenshot
def screenshot(rng: random.Random, pictures: list[Image.Image] = ()) -> Image.Image:
    """A screenshot of a phone app (a chat, a list, settings, a feed of pictures, an article, a form, a keyboard
    sometimes) or of a computer's window, light or dark, in Chinese or a Latin script"""
    phone = rng.random() < 0.8
    width, height = (
        rng.choice([(1080, 2400), (1080, 2340), (1170, 2532), (720, 1600)])
        if phone
        else rng.choice([(1920, 1080), (1440, 900), (2560, 1440)])
    )
    dark = rng.random() < 0.3
    bg = (rng.randint(10, 35),) * 3 if dark else (rng.randint(240, 255),) * 3
    fg = (230, 230, 230) if dark else (30, 30, 30)
    accent = tuple(rng.randint(30, 220) for _ in range(3))
    shot = Image.new("RGB", (width, height), bg)
    draw = ImageDraw.Draw(shot)
    chinese = rng.random() < 0.5
    scale = width / 1080 if phone else 1.0
    text = font(rng, int(rng.randint(36, 46) * scale) if phone else rng.randint(14, 18), cjk=chinese)
    small = font(rng, int(30 * scale) if phone else 13, cjk=chinese)
    top = 0
    if phone:
        # status bar
        draw.text((40 * scale, 18 * scale), f"{rng.randint(0, 23)}:{rng.randint(0, 59):02d}", fill=fg, font=small)
        for k in range(3):
            draw.rectangle(
                (width - (60 + 50 * k) * scale, 25 * scale, width - (30 + 50 * k) * scale, 55 * scale), fill=fg
            )
        top = int(90 * scale)
    else:
        draw.rectangle((0, 0, width, 40), fill=(rng.randint(200, 230),) * 3 if not dark else (50, 50, 55))
        for k, color in enumerate([(237, 94, 87), (245, 191, 79), (97, 197, 84)]):
            draw.ellipse((14 + 22 * k, 13, 28 + 22 * k, 27), fill=color)
        top = 40
    # a bar of the app
    bar = int(140 * scale) if phone else 60
    draw.rectangle((0, top, width, top + bar), fill=accent if rng.random() < 0.5 else bg)
    title = hanzi(rng, rng.randint(2, 6)) if chinese else words(rng, rng.randint(1, 3))
    draw.text((50 * scale + (0 if phone else 220), top + bar * 0.3), title, fill=fg, font=text)
    y = top + bar + int(20 * scale)
    kind = rng.choice(["chat", "list", "settings", "feed", "article"])
    if not phone:
        draw.rectangle((0, top, 200, height), fill=(rng.randint(225, 245),) * 3 if not dark else (35, 35, 40))
        for k in range(rng.randint(6, 14)):
            draw.text((20, top + 80 + k * 32), hanzi(rng, 4) if chinese else words(rng, 1), fill=fg, font=small)
    left = 50 * scale + (0 if phone else 220)
    right = width - 50 * scale
    while y < height - (300 * scale if phone else 60):
        if kind == "chat":
            mine = rng.random() < 0.5
            line = hanzi(rng, rng.randint(4, 18)) if chinese else words(rng, rng.randint(2, 9))
            box = draw.textbbox((0, 0), line, font=text)
            w = min(box[2] - box[0] + 60 * scale, (right - left) * 0.8)
            x = right - w if mine else left
            draw.rounded_rectangle(
                (x, y, x + w, y + text.size + 50 * scale),
                int(30 * scale),
                fill=accent if mine else ((60, 60, 65) if dark else (230, 230, 235)),
            )
            draw.text((x + 30 * scale, y + 22 * scale), line, fill=fg, font=text)
            y += int(text.size + 90 * scale)
        elif kind == "feed" and pictures:
            picture = ImageOps.fit(
                rng.choice(pictures).convert("RGB"), (int(right - left), int((right - left) * rng.uniform(0.5, 0.9)))
            )
            shot.paste(picture, (int(left), int(y)))
            y += picture.height + int(20 * scale)
            draw.text(
                (left, y),
                hanzi(rng, rng.randint(6, 20)) if chinese else words(rng, rng.randint(4, 10)),
                fill=fg,
                font=small,
            )
            y += int(80 * scale)
        else:
            if kind in ("list", "settings") and pictures and rng.random() < 0.5:
                icon = ImageOps.fit(rng.choice(pictures).convert("RGB"), (int(100 * scale),) * 2)
                shot.paste(icon, (int(left), int(y)))
                x = left + 130 * scale
            else:
                x = left
            line = hanzi(rng, rng.randint(4, 16)) if chinese else words(rng, rng.randint(2, 8))
            draw.text((x, y), line, fill=fg, font=text if kind != "article" else small)
            if kind == "settings":
                draw.rounded_rectangle((right - 110 * scale, y, right, y + 56 * scale), int(28 * scale), fill=accent)
            y += int((140 if kind != "article" else 55) * scale)
            if kind != "article":
                draw.line((left, y - 25 * scale, right, y - 25 * scale), fill=(80, 80, 80) if dark else (220, 220, 220))
    if phone and rng.random() < 0.3:
        # a keyboard
        kb = int(height * 0.32)
        draw.rectangle((0, height - kb, width, height), fill=(45, 45, 50) if dark else (210, 213, 219))
        keys = "QWERTYUIOPASDFGHJKLZXCVBNM"
        for k, key in enumerate(keys):
            row = 0 if k < 10 else 1 if k < 19 else 2
            col = k - (0 if row == 0 else 10 if row == 1 else 19)
            kx = (10 + col * 106 + row * 50) * scale
            ky = height - kb + (30 + row * 150) * scale
            draw.rounded_rectangle(
                (kx, ky, kx + 94 * scale, ky + 130 * scale),
                int(12 * scale),
                fill=(90, 90, 95) if dark else (255, 255, 255),
            )
            draw.text((kx + 30 * scale, ky + 40 * scale), key, fill=fg, font=small)
    elif phone:
        draw.rounded_rectangle((width * 0.35, height - 40 * scale, width * 0.65, height - 30 * scale), 5, fill=fg)
    return shot


MAKERS = {"receipt": receipt, "identity-document": identity_document, "document": document, "screenshot": screenshot}


def main() -> None:
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    count = int(sys.argv[2]) if len(sys.argv) > 2 else 4
    rng = random.Random(1)
    for name, make in MAKERS.items():
        for n in range(count):
            flat = make(rng)
            photo = photograph(rng, flat, None) if n % 2 and name != "screenshot" else flat.convert("RGB")
            photo.save(out / f"{name}-{n}.jpg", quality=90)


if __name__ == "__main__":
    main()
