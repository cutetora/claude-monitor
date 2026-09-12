"""切り出したコマから確認用のアニメGIFを作る。

静止したシートを見ても「歩いて見えるか」は判断できない。
実際に再生して初めて、腰の上下やループの繋がりの破綻が分かる。
"""

import argparse
import glob
import os
from PIL import Image


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("dir", help="frame-*.png のあるディレクトリ")
    p.add_argument("out")
    p.add_argument("--ms", type=int, default=120, help="1コマの表示時間")
    p.add_argument("--scale", type=int, default=3)
    a = p.parse_args()

    files = sorted(glob.glob(os.path.join(a.dir, "frame-*.png")))
    if not files:
        raise SystemExit("frame-*.png が無い")

    frames = []
    for f in files:
        im = Image.open(f).convert("RGBA")
        if a.scale != 1:
            im = im.resize((im.width * a.scale, im.height * a.scale), Image.NEAREST)
        # GIF は半透明を扱えないので白地に載せる（確認用と割り切る）
        bg = Image.new("RGBA", im.size, (255, 255, 255, 255))
        bg.paste(im, mask=im.getchannel("A"))
        frames.append(bg.convert("P", palette=Image.ADAPTIVE))

    frames[0].save(a.out, save_all=True, append_images=frames[1:],
                   duration=a.ms, loop=0)
    print(f"{a.out} ({len(frames)}コマ / {a.ms}ms)")


if __name__ == "__main__":
    main()
