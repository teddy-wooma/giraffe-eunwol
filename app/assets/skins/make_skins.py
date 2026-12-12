from pathlib import Path
import json
import math
from PIL import Image, ImageDraw, ImageFont

BASE = Path(__file__).resolve().parent
OUT = BASE / "png"
PREVIEW = BASE / "preview"
OUT.mkdir(parents=True, exist_ok=True)
PREVIEW.mkdir(parents=True, exist_ok=True)

JOBS = {
    "farmer": {"name": "농부", "color": "#6F9940", "dark": "#4F6F2D", "accent": "#D8B24A"},
    "fisher": {"name": "어부", "color": "#3F7FA6", "dark": "#2B5878", "accent": "#8FD3E8"},
    "miner": {"name": "광부", "color": "#7D7F86", "dark": "#55575E", "accent": "#D6B36A"},
    "carpenter": {"name": "목수", "color": "#A97142", "dark": "#774B2C", "accent": "#E0B77A"},
    "cook": {"name": "요리사", "color": "#D9823B", "dark": "#9C5523", "accent": "#F2D06B"},
    "alchemist": {"name": "연금술사", "color": "#7B5AA6", "dark": "#513A70", "accent": "#B9E0C8"},
}

GENDERS = {
    "male": {"name": "남성", "skin": "#E0AC69", "skin_dark": "#C98D4D", "hair": "#3B2A20", "hair_light": "#5A4030"},
    "female": {"name": "여성", "skin": "#F2C38C", "skin_dark": "#DCA36A", "hair": "#2C2320", "hair_light": "#4A372D"},
}

HEADWEAR = {"none": "없음", "hat": "모자", "hood": "후드"}


def rgb(value, alpha=255):
    if isinstance(value, tuple):
        return value
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4)) + (alpha,)


def fill(img, box, color):
    x1, y1, x2, y2 = box
    img.paste(rgb(color), (x1, y1, x2, y2))


def rect(img, box, color):
    fill(img, (box[0], box[1], box[0] + box[2], box[1] + box[3]), color)


def px(img, x, y, color):
    img.putpixel((x, y), rgb(color))


def make_base(job_id, gender_id):
    job = JOBS[job_id]
    g = GENDERS[gender_id]
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))

    skin = g["skin"]
    skin_dark = g["skin_dark"]
    hair = g["hair"]
    hair_light = g["hair_light"]
    uniform = "#F0E2C8"
    uniform_shadow = "#D8C5A6"
    belt = "#5A3E2B"
    boot = "#3E2A20"
    pants = "#4A4E57"

    # --- head base faces ---
    # top / bottom
    fill(img, (8, 0, 16, 8), hair)
    fill(img, (16, 0, 24, 8), hair)
    # sides / back
    fill(img, (0, 8, 8, 16), hair)
    fill(img, (16, 8, 24, 16), hair)
    fill(img, (24, 8, 32, 16), hair)
    # face
    fill(img, (8, 8, 16, 16), skin)

    # hair line / face
    fill(img, (8, 8, 16, 10), hair)
    px(img, 8, 10, hair)
    px(img, 15, 10, hair)
    px(img, 8, 11, hair)
    px(img, 15, 11, hair)
    fill(img, (9, 11, 15, 14), skin)

    # eyes
    if gender_id == "male":
        px(img, 10, 11, "#FFFFFF")
        px(img, 13, 11, "#FFFFFF")
        px(img, 10, 12, "#2B1D16")
        px(img, 13, 12, "#2B1D16")
        fill(img, (10, 9, 12, 10), hair)
        fill(img, (13, 9, 15, 10), hair)
    else:
        px(img, 10, 11, "#FFFFFF")
        px(img, 13, 11, "#FFFFFF")
        px(img, 10, 12, "#2B1D16")
        px(img, 13, 12, "#2B1D16")
        # lashes
        px(img, 9, 11, hair)
        px(img, 14, 11, hair)
        px(img, 11, 10, hair_dark := g["hair"])
        px(img, 12, 10, hair_dark)

    # nose/mouth
    px(img, 11, 13, skin_dark)
    fill(img, (11, 14, 14, 15), "#9B5B4A")

    # female longer hair around face
    if gender_id == "female":
        fill(img, (8, 10, 9, 16), hair)
        fill(img, (15, 10, 16, 16), hair)
        fill(img, (9, 10, 15, 11), hair)

    # --- body base ---
    # top/bottom/sides/back
    fill(img, (20, 16, 28, 20), uniform)
    fill(img, (28, 16, 36, 20), uniform_shadow)
    fill(img, (16, 20, 20, 32), uniform_shadow)
    fill(img, (28, 20, 32, 32), uniform_shadow)
    fill(img, (32, 20, 40, 32), uniform)
    # front
    fill(img, (20, 20, 28, 32), uniform)
    # collar + scarf
    fill(img, (20, 20, 28, 22), job["color"])
    fill(img, (20, 22, 28, 23), job["dark"])
    # belt
    fill(img, (20, 28, 28, 30), belt)
    # buttons
    px(img, 23, 24, job["accent"])
    px(img, 24, 24, job["accent"])
    # chest emblem (job)
    emblem = {
        "farmer": [(22, 25), (23, 25), (22, 26), (23, 26)],
        "fisher": [(22, 25), (23, 25), (23, 26), (24, 26)],
        "miner": [(22, 25), (23, 25), (23, 26), (24, 26)],
        "carpenter": [(22, 25), (23, 25), (24, 25), (23, 26)],
        "cook": [(22, 25), (23, 25), (23, 26), (22, 26)],
        "alchemist": [(23, 25), (22, 26), (24, 26), (23, 27)],
    }[job_id]
    for x, y in emblem:
        px(img, x, y, job["accent"])
    # back moon emblem for 은월마을
    for x, y in [(34, 24), (35, 24), (33, 25), (36, 25), (34, 26), (35, 26)]:
        px(img, x, y, "#E7C768")

    # --- arms ---
    # right arm front/sides/back/top/bottom
    fill(img, (44, 16, 48, 20), uniform)
    fill(img, (48, 16, 52, 20), uniform_shadow)
    fill(img, (40, 20, 44, 32), uniform_shadow)
    fill(img, (44, 20, 48, 32), uniform)
    fill(img, (48, 20, 52, 32), uniform_shadow)
    fill(img, (52, 20, 56, 32), uniform_shadow)
    # left arm
    fill(img, (36, 48, 40, 52), uniform)
    fill(img, (40, 48, 44, 52), uniform_shadow)
    fill(img, (32, 52, 36, 64), uniform_shadow)
    fill(img, (36, 52, 40, 64), uniform)
    fill(img, (40, 52, 44, 64), uniform_shadow)
    fill(img, (44, 52, 48, 64), uniform_shadow)

    # job cuffs / sleeve stripes
    for x1 in (44, 36):
        fill(img, (x1, 29, x1 + 4, 32), job["color"])
    fill(img, (44, 29, 48, 31), job["dark"])
    fill(img, (36, 61, 40, 64), job["color"])
    fill(img, (36, 61, 40, 63), job["dark"])

    # --- legs ---
    fill(img, (4, 16, 8, 20), pants)
    fill(img, (8, 16, 12, 20), pants)
    fill(img, (0, 20, 4, 32), pants)
    fill(img, (4, 20, 8, 32), pants)
    fill(img, (8, 20, 12, 32), pants)
    fill(img, (12, 20, 16, 32), pants)
    fill(img, (20, 48, 24, 52), pants)
    fill(img, (24, 48, 28, 52), pants)
    fill(img, (16, 52, 20, 64), pants)
    fill(img, (20, 52, 24, 64), pants)
    fill(img, (24, 52, 28, 64), pants)
    fill(img, (28, 52, 32, 64), pants)
    # boots
    fill(img, (4, 30, 8, 32), boot)
    fill(img, (20, 62, 24, 64), boot)
    # job stripe on outer leg
    px(img, 4, 22, job["accent"])
    px(img, 20, 54, job["accent"])

    return img


def add_headwear(base, job_id, headwear):
    job = JOBS[job_id]
    outer = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    if headwear == "none":
        return outer

    if headwear == "hat":
        straw = "#D9B86C"
        straw_dark = "#B08B47"
        band = job["color"]
        # hat top / bottom / sides / back / front (outer head layer +32 x)
        fill(outer, (40, 0, 48, 8), straw)
        fill(outer, (48, 0, 56, 8), straw_dark)
        fill(outer, (32, 8, 40, 16), straw_dark)
        # 앞면은 얼굴이 보이도록 비워 두고 챙만 덮는다.
        fill(outer, (40, 8, 48, 10), straw_dark)
        fill(outer, (40, 10, 41, 12), straw)
        fill(outer, (47, 10, 48, 12), straw)
        fill(outer, (48, 8, 56, 16), straw_dark)
        fill(outer, (56, 8, 64, 16), straw_dark)
        # band
        fill(outer, (40, 10, 48, 11), band)
        # brim edges (outer layer front)
        fill(outer, (40, 8, 48, 9), straw_dark)
        fill(outer, (32, 15, 40, 16), straw_dark)
        fill(outer, (56, 15, 64, 16), straw_dark)
        # brim over shoulders on body outer top
        fill(outer, (20, 32, 28, 34), straw_dark)
        fill(outer, (16, 32, 20, 34), straw_dark)
        fill(outer, (28, 32, 32, 34), straw_dark)
    elif headwear == "hood":
        hood = job["color"]
        hood_dark = job["dark"]
        # head outer all around
        fill(outer, (40, 0, 48, 8), hood)
        fill(outer, (48, 0, 56, 8), hood_dark)
        fill(outer, (32, 8, 40, 16), hood_dark)
        fill(outer, (40, 8, 48, 16), hood)
        fill(outer, (48, 8, 56, 16), hood_dark)
        fill(outer, (56, 8, 64, 16), hood_dark)
        # open face window
        fill(outer, (41, 9, 47, 15), (0, 0, 0, 0))
        # hood drape on body outer shoulders
        fill(outer, (20, 32, 28, 36), hood)
        fill(outer, (16, 32, 20, 35), hood_dark)
        fill(outer, (28, 32, 32, 35), hood_dark)
        # small front trim
        fill(outer, (40, 15, 48, 16), hood_dark)
    return outer


def compose_front(skin, outer, scale=4):
    # 2D front view: head, body, arms, legs
    head = skin.crop((8, 8, 16, 16)).resize((8 * scale, 8 * scale), Image.NEAREST)
    hat = outer.crop((40, 8, 48, 16)).resize((8 * scale, 8 * scale), Image.NEAREST)
    body = skin.crop((20, 20, 28, 32)).resize((8 * scale, 12 * scale), Image.NEAREST)
    jacket = outer.crop((20, 32, 28, 44)).resize((8 * scale, 12 * scale), Image.NEAREST)
    arm_r = skin.crop((44, 20, 48, 32)).resize((4 * scale, 12 * scale), Image.NEAREST)
    sleeve_r = outer.crop((44, 32, 48, 44)).resize((4 * scale, 12 * scale), Image.NEAREST)
    arm_l = skin.crop((36, 52, 40, 64)).resize((4 * scale, 12 * scale), Image.NEAREST)
    sleeve_l = outer.crop((36, 48 + 16, 40, 64 + 16)).resize((4 * scale, 12 * scale), Image.NEAREST) if False else None
    leg_r = skin.crop((4, 20, 8, 32)).resize((4 * scale, 12 * scale), Image.NEAREST)
    leg_l = skin.crop((20, 52, 24, 64)).resize((4 * scale, 12 * scale), Image.NEAREST)

    w = 8 * scale + 4 * scale * 2
    h = 8 * scale + 12 * scale + 12 * scale + 8
    canvas = Image.new("RGBA", (w, h), (245, 245, 245, 255))
    cx = w // 2
    y = 4
    canvas.alpha_composite(head, (cx - 4 * scale, y))
    canvas.alpha_composite(hat, (cx - 4 * scale, y))
    y += 8 * scale
    canvas.alpha_composite(arm_l, (cx - 8 * scale, y))
    canvas.alpha_composite(body, (cx - 4 * scale, y))
    canvas.alpha_composite(arm_r, (cx + 4 * scale, y))
    canvas.alpha_composite(jacket, (cx - 4 * scale, y))
    y += 12 * scale
    canvas.alpha_composite(leg_l, (cx - 4 * scale, y))
    canvas.alpha_composite(leg_r, (cx, y))
    return canvas


def make_celestial_alchemist(gender_id):
    """어두운 남색 코트 + 보랏빛 스카프 + 금색 별자리 연금술사."""
    g = GENDERS[gender_id]
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))

    skin = "#EFC6A4" if gender_id == "female" else "#E3B78F"
    skin_dark = "#C9926C"
    hair = "#17131E"
    hair_light = "#2A2333"
    coat = "#3B3155"
    coat_light = "#4A3D68"
    coat_dark = "#272038"
    scarf = "#7A568F"
    scarf_dark = "#513A66"
    gold = "#E7C768"
    pants = "#242033"
    boot = "#171420"

    # head
    fill(img, (8, 0, 16, 8), hair)
    fill(img, (16, 0, 24, 8), hair)
    fill(img, (0, 8, 8, 16), hair)
    fill(img, (16, 8, 24, 16), hair)
    fill(img, (24, 8, 32, 16), hair)
    fill(img, (8, 8, 16, 16), skin)
    fill(img, (8, 8, 16, 10), hair)
    fill(img, (9, 10, 15, 11), hair)
    if gender_id == "male":
        fill(img, (9, 11, 15, 15), skin)
        px(img, 10, 11, "#FFFFFF"); px(img, 11, 11, "#34243D")
        px(img, 13, 11, "#FFFFFF"); px(img, 14, 11, "#34243D")
        fill(img, (10, 9, 12, 10), hair)
        fill(img, (13, 9, 15, 10), hair)
    else:
        fill(img, (9, 11, 15, 15), skin)
        fill(img, (8, 10, 9, 16), hair)
        fill(img, (15, 10, 16, 16), hair)
        px(img, 10, 11, "#FFFFFF"); px(img, 11, 11, "#34243D")
        px(img, 13, 11, "#FFFFFF"); px(img, 14, 11, "#34243D")
        px(img, 9, 11, hair); px(img, 15, 11, hair)
        fill(img, (10, 9, 12, 10), hair)
        fill(img, (13, 9, 15, 10), hair)
    px(img, 12, 13, skin_dark)
    fill(img, (11, 14, 14, 15), "#8E4F55")

    # body
    fill(img, (20, 16, 28, 20), coat_light)
    fill(img, (28, 16, 36, 20), coat_dark)
    fill(img, (16, 20, 20, 32), coat_dark)
    fill(img, (28, 20, 32, 32), coat_dark)
    fill(img, (32, 20, 40, 32), coat)
    fill(img, (20, 20, 28, 32), coat)
    # open coat / inner vest
    fill(img, (23, 22, 25, 30), coat_dark)
    fill(img, (24, 22, 25, 29), "#211A30")
    # scarf
    fill(img, (20, 20, 28, 22), scarf)
    fill(img, (20, 22, 28, 23), scarf_dark)
    fill(img, (21, 23, 23, 27), scarf)
    fill(img, (25, 23, 27, 26), scarf_dark)
    # belt
    fill(img, (20, 28, 28, 30), "#17131F")
    px(img, 24, 28, gold); px(img, 25, 28, gold)
    # pendant
    px(img, 24, 23, gold); px(img, 24, 24, "#F6E2A0")
    # constellation on coat
    for x, y in [(21, 25), (22, 26), (26, 24), (27, 26), (21, 27)]:
        px(img, x, y, gold)
    # back constellation
    for x, y in [(34, 23), (35, 24), (36, 23), (35, 26), (33, 27)]:
        px(img, x, y, gold)

    # arms
    fill(img, (44, 16, 48, 20), coat)
    fill(img, (48, 16, 52, 20), coat_dark)
    fill(img, (40, 20, 44, 32), coat_dark)
    fill(img, (44, 20, 48, 32), coat)
    fill(img, (48, 20, 52, 32), coat_dark)
    fill(img, (52, 20, 56, 32), coat_dark)
    fill(img, (36, 48, 40, 52), coat)
    fill(img, (40, 48, 44, 52), coat_dark)
    fill(img, (32, 52, 36, 64), coat_dark)
    fill(img, (36, 52, 40, 64), coat)
    fill(img, (40, 52, 44, 64), coat_dark)
    fill(img, (44, 52, 48, 64), coat_dark)
    # gold cuffs
    fill(img, (44, 29, 48, 31), gold)
    fill(img, (36, 61, 40, 63), gold)

    # legs / boots
    fill(img, (4, 16, 8, 20), pants)
    fill(img, (8, 16, 12, 20), pants)
    fill(img, (0, 20, 4, 32), pants)
    fill(img, (4, 20, 8, 32), pants)
    fill(img, (8, 20, 12, 32), pants)
    fill(img, (12, 20, 16, 32), pants)
    fill(img, (20, 48, 24, 52), pants)
    fill(img, (24, 48, 28, 52), pants)
    fill(img, (16, 52, 20, 64), pants)
    fill(img, (20, 52, 24, 64), pants)
    fill(img, (24, 52, 28, 64), pants)
    fill(img, (28, 52, 32, 64), pants)
    fill(img, (4, 30, 8, 32), boot)
    fill(img, (20, 62, 24, 64), boot)
    # violet trim
    px(img, 4, 22, scarf); px(img, 20, 54, scarf)
    return img


def make_celestial_outer(headwear):
    outer = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    if headwear == "none":
        return outer

    coat = "#3B3155"
    coat_dark = "#272038"
    gold = "#E7C768"

    if headwear == "hat":
        # 넓은 연금술사 모자
        fill(outer, (40, 0, 48, 8), coat)
        fill(outer, (48, 0, 56, 8), coat_dark)
        fill(outer, (32, 8, 40, 16), coat_dark)
        fill(outer, (40, 8, 48, 10), coat_dark)
        fill(outer, (40, 10, 48, 11), gold)
        fill(outer, (48, 8, 56, 16), coat_dark)
        fill(outer, (56, 8, 64, 16), coat_dark)
        fill(outer, (32, 15, 40, 16), coat_dark)
        fill(outer, (56, 15, 64, 16), coat_dark)
        # 별 장식
        px(outer, 43, 2, gold); px(outer, 44, 3, gold); px(outer, 45, 2, gold)
    else:
        # 깊은 후드
        fill(outer, (40, 0, 48, 8), coat)
        fill(outer, (48, 0, 56, 8), coat_dark)
        fill(outer, (32, 8, 40, 16), coat_dark)
        fill(outer, (40, 8, 48, 16), coat)
        fill(outer, (48, 8, 56, 16), coat_dark)
        fill(outer, (56, 8, 64, 16), coat_dark)
        fill(outer, (41, 9, 47, 15), (0, 0, 0, 0))
        fill(outer, (20, 32, 28, 36), coat)
        fill(outer, (16, 32, 20, 35), coat_dark)
        fill(outer, (28, 32, 32, 35), coat_dark)
        fill(outer, (40, 15, 48, 16), coat_dark)
    return outer


def main():
    manifest = []
    for job_id, job in JOBS.items():
        for gender_id, gender in GENDERS.items():
            for headwear in HEADWEAR:
                skin_id = f"{job_id}-{gender_id}-{headwear}"
                if job_id == "alchemist":
                    base = make_celestial_alchemist(gender_id)
                    outer = make_celestial_outer(headwear)
                else:
                    base = make_base(job_id, gender_id)
                    outer = add_headwear(base, job_id, headwear)
                skin = Image.alpha_composite(base, outer)
                skin.save(OUT / f"{skin_id}.png")
                preview = compose_front(base, outer, 4)
                preview.save(PREVIEW / f"{skin_id}.png")
                manifest.append({
                    "id": skin_id,
                    "job": job_id,
                    "jobName": job["name"],
                    "gender": gender_id,
                    "genderName": gender["name"],
                    "headwear": headwear,
                    "headwearName": HEADWEAR[headwear],
                    "color": job["color"],
                    "file": f"{skin_id}.png",
                    "preview": f"preview/{skin_id}.png",
                    "variant": "slim",
                })
    (BASE / "manifest.json").write_text(
        json.dumps({"village": "은월마을", "skins": manifest}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print("skins", len(manifest), "->", OUT)


if __name__ == "__main__":
    main()
