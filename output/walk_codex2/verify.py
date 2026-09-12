from pathlib import Path
from PIL import Image
import json, statistics

ROOT = Path(__file__).resolve().parent

def measure(folder):
    rows = []
    for i in range(1, 9):
        im = Image.open(folder / f'frame-{i:02}.png').convert('RGBA')
        a = im.getchannel('A')
        l,t,r,b = a.getbbox()
        edges = [(x,y) for x in range(im.width) for y in (0,im.height-1)] + [(x,y) for y in range(im.height) for x in (0,im.width-1)]
        rows.append(dict(frame=i, height=b-t, top=t, margins=[l,t,im.width-r,im.height-b], edge_pixels=sum(a.getpixel(p)>0 for p in edges)))
    mean = statistics.mean(r['height'] for r in rows)
    return dict(rows=rows, mean_height=mean, max_deviation_percent=max(abs(r['height']/mean-1)*100 for r in rows), top_range=max(r['top'] for r in rows)-min(r['top'] for r in rows))

result = measure(ROOT)
result['attempts'] = {str(i):measure(ROOT/f'attempt-{i}') for i in (1,2)}
result['roi'] = {}
for i in (3,7):
    im = Image.open(ROOT/f'frame-{i:02}.png')
    values = {}
    for name, box in [('straight',(118,356,127,380)),('bent',(180,292,190,302))]:
        pixels = list(im.crop(box).getdata())
        assert all(p[3] == 255 for p in pixels)
        values[name] = dict(box=box,n=len(pixels),mean=statistics.mean(.2126*p[0]+.7152*p[1]+.0722*p[2] for p in pixels))
    values['difference'] = abs(values['straight']['mean']-values['bent']['mean'])
    result['roi'][str(i)] = values
(ROOT/'measurements.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
frames=[]
for i in range(1,9):
    im=Image.open(ROOT/f'frame-{i:02}.png').convert('RGBA')
    bg=Image.new('RGB',im.size,'white')
    bg.paste(im,mask=im.getchannel('A'))
    frames.append(bg)
frames[0].save(ROOT/'preview.gif',save_all=True,append_images=frames[1:],duration=110,loop=0,disposal=2)
print(json.dumps(result,ensure_ascii=False,indent=2))
