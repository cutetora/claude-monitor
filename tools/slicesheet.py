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


def align_frames(frames: list[Image.Image]) -> list[Image.Image]:
    """全コマの「足元＝不透明領域の最下端」と左右中心を揃える。

    足元を基準にするのは、歩行では腰と頭が上下するのが正しく、
    動いてはいけないのが接地点だから。頭や重心で揃えると逆に跳ねる。
    """
    boxes = [f.getbbox() for f in frames]
    if any(b is None for b in boxes):
        return frames

    # 揃えた後に全コマが収まる枠を決める
    max_w = max(b[2] - b[0] for b in boxes)
    max_h = max(b[3] - b[1] for b in boxes)
    pad_w = int(max_w * 1.2)
    pad_h = int(max_h * 1.1)

    out = []
    for f, b in zip(frames, boxes):
        body = f.crop(b)
        canvas = Image.new("RGBA", (pad_w, pad_h), (0, 0, 0, 0))
        # 左右は中央、下端は枠の底に合わせる（＝接地ラインを固定）
        x = (pad_w - body.width) // 2
        y = pad_h - body.height
        canvas.paste(body, (x, y))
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
    a = p.parse_args()

    os.makedirs(a.outdir, exist_ok=True)
    sheet = strip_background(Image.open(a.sheet))
    # 混入除去は切り出した後に行う（隣コマの映り込みはコマ単位でしか判定できない）
    frames = [keep_largest(f) for f in slice_frames(sheet, a.frames)]
    if not a.no_align:
        frames = align_frames(frames)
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
