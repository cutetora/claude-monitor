"""スプライトシートを1コマずつのPNGに切り出す。

生成されたシートは「横一列にN体」の1枚絵なので、そのままではゲームで使えない。
等分割して frame-01.png … を吐き、ついでに接地ラインを揃える。

なぜ接地合わせが要るか:
  生成物は各コマのキャラ位置が微妙にずれる。そのまま並べて再生すると
  キャラが上下左右に跳ねて見える。全コマの足元を同じ高さに揃えて初めて
  「歩いている」ように見える。

使い方:
  python tools/slicesheet.py <シートPNG> <出力ディレクトリ> --frames 8
    [--size 128] [--colors 32] [--no-align]
"""

import argparse
import os
from PIL import Image

BG = (255, 0, 255)
BG_TOLERANCE = 60
ALPHA_CUTOFF = 128

# 輪郭に残るマゼンタの縁を脱色する閾値（R,B が G をこれ以上上回ったら縁とみなす）
FRINGE_THRESHOLD = 30


def strip_background(img: Image.Image) -> Image.Image:
    """マゼンタ背景を透過にする。

    輪郭には背景とキャラが混ざった中間色が1〜2px残る。そのままだと
    切り出したコマの縁にマゼンタの線が出るので、完全な背景を抜いたうえで、
    残った縁のマゼンタ成分を脱色する。
    """
    img = img.convert("RGBA")
    px = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            # 完全な背景
            if r > 255 - BG_TOLERANCE and b > 255 - BG_TOLERANCE and g < BG_TOLERANCE:
                px[x, y] = (0, 0, 0, 0)
                continue
            # 縁の中間色: R と B が G を大きく上回る＝マゼンタが混ざっている
            m = min(r, b)
            if m - g > FRINGE_THRESHOLD:
                # マゼンタ成分を G に寄せて脱色する（色は残すが紫みを消す）
                px[x, y] = (min(r, g + FRINGE_THRESHOLD), g,
                            min(b, g + FRINGE_THRESHOLD), a)
    return img


def keep_largest(img: Image.Image) -> Image.Image:
    """最大の連結成分（＝キャラ本体）だけ残す。

    コマの境界では隣のコマの剣先などが切り出し枠に入り込む。実測では
    本体が 4〜5万px に対し混入は 65〜854px と桁が違うので、
    面積の閾値ではなく「最大のかたまり以外を捨てる」ほうが確実。
    """
    from collections import deque
    a = img.getchannel("A")
    w, h = img.size
    seen = [[False] * w for _ in range(h)]
    blobs = []
    for sy in range(h):
        for sx in range(w):
            if seen[sy][sx] or a.getpixel((sx, sy)) == 0:
                continue
            q = deque([(sx, sy)])
            seen[sy][sx] = True
            blob = []
            while q:
                x, y = q.popleft()
                blob.append((x, y))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = x + dx, y + dy
                    if (0 <= nx < w and 0 <= ny < h and not seen[ny][nx]
                            and a.getpixel((nx, ny)) > 0):
                        seen[ny][nx] = True
                        q.append((nx, ny))
            blobs.append(blob)
    if len(blobs) <= 1:
        return img
    blobs.sort(key=len, reverse=True)
    px = img.load()
    for blob in blobs[1:]:
        for x, y in blob:
            px[x, y] = (0, 0, 0, 0)
    return img


def drop_specks(img: Image.Image, min_px: int = 40) -> Image.Image:
    """孤立した小さなゴミを消す（生成物に点状のノイズが混じるため）。"""
    from collections import deque
    a = img.getchannel("A")
    w, h = img.size
    seen = [[False] * w for _ in range(h)]
    px = img.load()
    for sy in range(h):
        for sx in range(w):
            if seen[sy][sx] or a.getpixel((sx, sy)) == 0:
                continue
            q = deque([(sx, sy)])
            seen[sy][sx] = True
            blob = []
            while q:
                x, y = q.popleft()
                blob.append((x, y))
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = x + dx, y + dy
                    if (0 <= nx < w and 0 <= ny < h and not seen[ny][nx]
                            and a.getpixel((nx, ny)) > 0):
                        seen[ny][nx] = True
                        q.append((nx, ny))
            if len(blob) < min_px:
                for x, y in blob:
                    px[x, y] = (0, 0, 0, 0)
    return img


def slice_frames(sheet: Image.Image, n: int) -> list[Image.Image]:
    """横一列 n コマとして等分割する。"""
    w, h = sheet.size
    fw = w // n
    return [sheet.crop((i * fw, 0, (i + 1) * fw, h)) for i in range(n)]


def torso_center_x(img: Image.Image, top: int, bottom: int) -> float:
    """胴体の左右中心を求める。

    ⚠️ bbox の中心を使ってはいけない。
    歩行では脚の開き具合でbbox幅が 164〜271px と変動し、さらに剣が右へ伸びる
    コマでは bbox が右に広がる。それを毎回「枠の中央」に置くと、体幹が
    left/right に振られて不自然に前後する（実測で踏んだ）。
    体の中心として安定しているのは胴体なので、キャラの上から 25〜55% の
    帯（頭より下・脚より上＝胴）の不透明ピクセルの重心を基準にする。
    """
    a = img.getchannel("A")
    h = bottom - top
    y0 = top + int(h * 0.25)
    y1 = top + int(h * 0.55)
    xs = [x for y in range(y0, y1) for x in range(img.width)
          if a.getpixel((x, y)) > 0]
    if not xs:
        b = img.getbbox()
        return (b[0] + b[2]) / 2
    return sum(xs) / len(xs)


def align_frames(frames: list[Image.Image], margin: int = 24) -> list[Image.Image]:
    """全コマの接地ライン(y)と胴体中心(x)を揃え、同じ大きさの枠に収める。

    足元を基準にするのは、歩行では腰と頭が上下するのが正しく、
    動いてはいけないのが接地点だから。頭や重心で揃えると逆に跳ねる。
    x は胴体中心で揃える（bbox中心だと脚の開きと剣の張り出しで体が振られる）。

    枠は全コマ共通サイズ。剣まで含めて最も張り出すコマが収まる幅を取るので、
    どのコマも見切れない。
    """
    boxes = [f.getbbox() for f in frames]
    if any(b is None for b in boxes):
        return frames

    cxs = [torso_center_x(f, b[1], b[3]) for f, b in zip(frames, boxes)]

    # 胴体中心を原点にした時、左右・上方向にどれだけ張り出すかの最大値を取る。
    # これで剣が伸びるコマも脚が開くコマも、全部同じ枠に見切れず収まる。
    left = max(cx - b[0] for cx, b in zip(cxs, boxes))
    right = max(b[2] - cx for cx, b in zip(cxs, boxes))
    height = max(b[3] - b[1] for b in boxes)

    # 上下左右すべてに余白を取る。下を 0 にすると足が枠の底で切れて見える。
    # 余白は「最も張り出すコマ」を基準に全コマ共通で確保するので、
    # 剣が伸びるコマでも指定した余白が必ず残る。
    pad_w = int(left + right) + margin * 2
    pad_h = height + margin * 2
    origin = int(left) + margin  # 枠内での胴体中心のx
    floor = pad_h - margin       # 接地ライン（全コマ共通のy）

    out = []
    for f, b, cx in zip(frames, boxes, cxs):
        canvas = Image.new("RGBA", (pad_w, pad_h), (0, 0, 0, 0))
        body = f.crop(b)
        # x: 胴体中心が常に origin に来る / y: 下端が floor＝接地ライン固定
        canvas.paste(body, (origin - int(cx - b[0]), floor - body.height))
        out.append(canvas)
    return out


def to_pixel(img: Image.Image, size: int, colors: int) -> Image.Image:
    """正方形に整えてドット絵化する（pixelize.py と同じ方針）。"""
    side = max(img.size)
    sq = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    sq.paste(img, ((side - img.width) // 2, (side - img.height) // 2))
    if sq.width > size * 2:
        sq = sq.resize((size * 2, size * 2), Image.BOX)
    sq = sq.resize((size, size), Image.NEAREST)

    alpha = sq.getchannel("A").point(lambda a: 255 if a >= ALPHA_CUTOFF else 0)
    q = sq.convert("RGB").quantize(colors=colors, method=Image.MEDIANCUT,
                                   dither=Image.Dither.NONE).convert("RGBA")
    q.putalpha(alpha)
    return q


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("sheet")
    p.add_argument("outdir")
    p.add_argument("--frames", type=int, required=True)
    p.add_argument("--size", type=int, default=0, help="指定するとドット絵化する")
    p.add_argument("--colors", type=int, default=32)
    p.add_argument("--no-align", action="store_true", help="接地合わせをしない")
    p.add_argument("--margin", type=int, default=24,
                   help="枠の四辺に確保する余白px（見切れ防止）")
    a = p.parse_args()

    os.makedirs(a.outdir, exist_ok=True)
    sheet = strip_background(Image.open(a.sheet))
    # 混入除去は切り出した後に行う（隣コマの映り込みはコマ単位でしか判定できない）
    frames = [keep_largest(f) for f in slice_frames(sheet, a.frames)]
    if not a.no_align:
        frames = align_frames(frames, a.margin)
    if a.size:
        frames = [to_pixel(f, a.size, a.colors) for f in frames]

    for i, f in enumerate(frames, 1):
        f.save(os.path.join(a.outdir, f"frame-{i:02d}.png"))

    # 横一列に連結したシートも出す（そのまま使えるほうが便利なため）
    fw, fh = frames[0].size
    strip = Image.new("RGBA", (fw * len(frames), fh), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        strip.paste(f, (i * fw, 0))
    strip.save(os.path.join(a.outdir, "sheet.png"))
    print(f"{len(frames)}コマ × {fw}x{fh} → {a.outdir}")


if __name__ == "__main__":
    main()
