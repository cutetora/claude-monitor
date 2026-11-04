"""2x2 の表情シートを状態ごとの PNG に切り出す。赤いフチ（透過抜きの残り）を除去し、足元と胴体中心で揃える。
usage: python cut_chara.py <sheet.png> <out_dir> <name0,name1,name2,name3> [size]
"""
import sys, os
import numpy as np
from PIL import Image, ImageFilter

sheet, out_dir, names = sys.argv[1], sys.argv[2], sys.argv[3].split(",")
size = int(sys.argv[4]) if len(sys.argv) > 4 else 256
cols = int(sys.argv[5]) if len(sys.argv) > 5 else 2
rows = int(sys.argv[6]) if len(sys.argv) > 6 else 2
os.makedirs(out_dir, exist_ok=True)

im = Image.open(sheet).convert("RGBA")
arr = np.array(im).astype(np.int32)
a = arr[..., 3]

# 1) 輪郭付近（透明から3px以内）の「純粋な赤」を消す。服のオレンジ(g が高い)は残る
transparent = Image.fromarray(((a < 32) * 255).astype(np.uint8))
near = np.array(transparent.filter(ImageFilter.MaxFilter(7))) > 0
r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
red = (r > 140) & (g < 90) & (b < 90) & (r - g > 90)
kill = near & red
if len(sys.argv) > 7 and sys.argv[7] == "keepred":
    kill = kill & False  # 赤い服のキャラは、赤を消すと服の縁まで消えるので処理しない
arr[..., 3][kill] = 0
# 2) かすかなにじみ（alpha<32）は落とす
arr[..., 3][arr[..., 3] < 32] = 0
print("removed red fringe px:", int(kill.sum()))
clean = Image.fromarray(arr.astype(np.uint8), "RGBA")

W, H = clean.size
cw, ch = W // cols, H // rows
cells = []
for j in range(rows):
    for i in range(cols):
        c = clean.crop((i * cw, j * ch, (i + 1) * cw, (j + 1) * ch))
        ca = np.array(c)[..., 3]
        ys, xs = np.nonzero(ca > 0)
        top, bot, left, right = ys.min(), ys.max(), xs.min(), xs.max()
        h = bot - top + 1
        band = (ys >= top + 0.25 * h) & (ys <= top + 0.55 * h)  # 胴体の帯
        cx = xs[band].mean()
        cells.append((c, top, bot, left, right, cx))

# 共通の枠: 胴体中心からの最大張り出し・足元からの最大の高さ
half = max(max(cx - l, r - cx) for _, _, _, l, r, cx in cells) + 12
height = max(b - t for _, t, b, *_ in cells) + 24
side = int(max(2 * half, height))
for (c, top, bot, l, r, cx), name in zip(cells, names):
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    ox = int(round(side / 2 - cx))
    oy = int(side - 8 - bot)
    canvas.alpha_composite(c, (ox, oy))
    canvas = canvas.resize((size, size), Image.LANCZOS)
    p = os.path.join(out_dir, f"{name}.png")
    canvas.save(p)
    print("saved", p)

# 小さい丸の中に入れる用: 胸から上だけ（全コマ共通の枠で切るので、顔の位置が揃う）
bh = int(max(b - t for _, t, b, *_ in cells) * 0.56)
for (c, top, bot, l, r, cx), name in zip(cells, names):
    side_b = bh
    box = (int(cx - side_b / 2), int(top - side_b * 0.06), int(cx + side_b / 2), int(top - side_b * 0.06 + side_b))
    bust = Image.new("RGBA", (side_b, side_b), (0, 0, 0, 0))
    bust.alpha_composite(c.crop(box))
    bust.resize((160, 160), Image.LANCZOS).save(os.path.join(out_dir, f"{name}_bust.png"))

# 確認用: 暗い背景に並べた1枚
n = len(names)
prev = Image.new("RGBA", (size * n + 10 * (n + 1), size + 190), (10, 12, 17, 255))
for k, name in enumerate(names):
    prev.alpha_composite(Image.open(os.path.join(out_dir, f"{name}.png")), (10 + k * (size + 10), 10))
    prev.alpha_composite(Image.open(os.path.join(out_dir, f"{name}_bust.png")), (10 + k * (size + 10) + (size - 160) // 2, size + 20))
prev.convert("RGB").save(os.path.join(out_dir, "_preview_dark.png"))
