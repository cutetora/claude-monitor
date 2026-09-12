"""生成画像を「本物のドット絵」に落とすツール。

なぜ必要か:
  画像生成モデルは「ドット絵に見えるイラスト」を返す。拡大するとアンチエイリアスが
  かかっていて、1ドットが正方形になっていない。ゲーム素材として使うには、
  実際にグリッドへ吸わせて色数を絞る工程がローカルに要る。

やること:
  1. マゼンタ(#FF00FF)背景を透過に抜く
  2. キャラの外接矩形で切り出す（余白を捨てて解像度を使い切る）
  3. 正方形にパディング（アスペクト比を壊さない）
  4. 目標サイズへ NEAREST で縮小（LANCZOS だと中間色が増えてドット絵にならない）
  5. 色数を量子化し、半端なアルファを 0/255 に二値化する

使い方:
  python tools/pixelize.py <入力PNG> <出力PNG> --size 128 [--colors 32]
"""

import argparse
from PIL import Image

# 背景として抜く色と、その許容差（生成物は完全な #FF00FF にならないため幅を持たせる）
BG = (255, 0, 255)
BG_TOLERANCE = 60

# これ未満のアルファは透明、以上は不透明にする（中間の半透明はドット絵では使わない）
ALPHA_CUTOFF = 128


def strip_background(img: Image.Image) -> Image.Image:
    """マゼンタ背景を透過にする。"""
    img = img.convert("RGBA")
    px = img.load()
    w, h = img.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            # マゼンタは R と B が高く G が低い。距離ではなく成分で見るほうが誤爆しにくい
            if r > 255 - BG_TOLERANCE and b > 255 - BG_TOLERANCE and g < BG_TOLERANCE:
                px[x, y] = (0, 0, 0, 0)
    return img


def crop_to_content(img: Image.Image) -> Image.Image:
    """不透明部分の外接矩形で切り出す。余白を残すと実効解像度が落ちる。"""
    box = img.getbbox()
    return img.crop(box) if box else img


def pad_square(img: Image.Image) -> Image.Image:
    """長辺に合わせて正方形にする（縦横比を保ったまま目標サイズに入れるため）。"""
    w, h = img.size
    side = max(w, h)
    out = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    out.paste(img, ((side - w) // 2, (side - h) // 2))
    return out


def quantize(img: Image.Image, colors: int) -> Image.Image:
    """色数を絞る。アルファは量子化に混ぜず、別に二値化してから戻す。"""
    alpha = img.getchannel("A").point(lambda a: 255 if a >= ALPHA_CUTOFF else 0)
    rgb = img.convert("RGB")
    # dither=NONE。誤差拡散を入れるとドットがノイズまみれになる
    q = rgb.quantize(colors=colors, method=Image.MEDIANCUT, dither=Image.Dither.NONE)
    out = q.convert("RGBA")
    out.putalpha(alpha)
    return out


def pixelize(src: str, dst: str, size: int, colors: int) -> None:
    img = strip_background(Image.open(src))
    img = pad_square(crop_to_content(img))
    # NEAREST は情報を捨てるが、ドット絵ではそれが正しい。
    # 一度で落とすと細部が飛ぶので、2倍までは面積平均で寄せてから最後に NEAREST で吸わせる
    if img.width > size * 2:
        img = img.resize((size * 2, size * 2), Image.BOX)
    img = img.resize((size, size), Image.NEAREST)
    img = quantize(img, colors)
    img.save(dst)
    print(f"{dst} ({size}x{size}, {colors}色)")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("src")
    p.add_argument("dst")
    p.add_argument("--size", type=int, default=128)
    p.add_argument("--colors", type=int, default=32)
    a = p.parse_args()
    pixelize(a.src, a.dst, a.size, a.colors)


if __name__ == "__main__":
    main()
