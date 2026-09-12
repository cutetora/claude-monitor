from pathlib import Path
from PIL import Image
import json,statistics
root=Path(__file__).resolve().parent
d=json.loads((root/'measurements.json').read_text())
d['leg_roi']={}
for i in (3,7):
 im=Image.open(root/f'frame-{i:02}.png').convert('RGBA'); vals={}
 for name,box in [('straight',(132,356,141,380)),('bent',(194,292,204,302))]:
  px=list(im.crop(box).getdata()); vals[name]=dict(box=box,n=len(px),opaque=sum(p[3]==255 for p in px),mean=statistics.mean(.2126*p[0]+.7152*p[1]+.0722*p[2] for p in px))
 vals['difference']=abs(vals['straight']['mean']-vals['bent']['mean']);d['leg_roi'][str(i)]=vals
frames=[]
for i in range(1,9):
 im=Image.open(root/f'frame-{i:02}.png').convert('RGBA'); bg=Image.new('RGB',im.size,'white');bg.paste(im,mask=im.getchannel('A'));frames.append(bg)
frames[0].save(root/'preview.gif',save_all=True,append_images=frames[1:],duration=110,loop=0,disposal=2)
(root/'measurements.json').write_text(json.dumps(d,indent=2),encoding='utf-8')
print(json.dumps(d['leg_roi']))
