from pathlib import Path
from PIL import Image,ImageStat
import json,statistics
p=Path('output/walk_codex'); rows=[]
for i in range(1,9):
 im=Image.open(p/f'frame-{i:02}.png'); a=im.getchannel('A'); b=a.getbbox(); h=b[3]-b[1]; band=a.crop((0,b[3]-int(h*.10),im.width,b[3])).getbbox()
 edge=sum(a.getpixel((x,y))>0 for x,y in [(x,y) for x in range(im.width) for y in [0,im.height-1]]+[(x,y) for y in range(im.height) for x in [0,im.width-1]])
 rows.append(dict(frame=i,height=h,top=b[1],foot_width=band[2]-band[0],margins=[b[0],b[1],im.width-b[2],im.height-b[3]],edge_pixels=edge))
roi={}
for i in [3,7]:
 im=Image.open(p/f'frame-{i:02}.png').convert('RGB')
 roi[str(i)]={}
 for name,box in [('straight',(100,343,109,370)),('bent',(197,258,207,272))]:
  vals=[.2126*r+.7152*g+.0722*b for r,g,b in im.crop(box).getdata()]
  roi[str(i)][name]={'box':box,'n':len(vals),'mean':statistics.mean(vals)}
 roi[str(i)]['difference']=abs(roi[str(i)]['straight']['mean']-roi[str(i)]['bent']['mean'])
mean=statistics.mean(r['height'] for r in rows); dev=max(abs(r['height']/mean-1)*100 for r in rows)
print(json.dumps(dict(rows=rows,roi=roi,mean_height=mean,max_deviation=dev),indent=2))
(p/'measurements.json').write_text(json.dumps(dict(rows=rows,roi=roi,mean_height=mean,max_deviation=dev),indent=2))
