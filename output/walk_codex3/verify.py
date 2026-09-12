from pathlib import Path
from PIL import Image
import sys,json,statistics
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/'tools'))
from slicesheet import torso_center_x
root=Path(__file__).resolve().parent
folder=Path(sys.argv[1]) if len(sys.argv)>1 else root
rows=[]
for i in range(1,9):
 im=Image.open(folder/f'frame-{i:02}.png').convert('RGBA'); a=im.getchannel('A'); l,t,r,b=a.getbbox(); h=b-t
 cx=torso_center_x(im,t,b); y0=t+int(h*.35); y1=t+int(h*.52)
 xs=[x for y in range(y0,y1) for x in range(im.width) if a.getpixel((x,y))]
 feet=[x for y in range(t+int(h*.85),b) for x in range(im.width) if a.getpixel((x,y))]
 rows.append(dict(frame=i,height=h,top=t,center=cx,band=[y0,y1],front=max(xs)-cx,back=cx-min(xs),span=max(xs)-min(xs),foot_width=max(feet)-min(feet)+1,margins=[l,t,im.width-r,im.height-b]))
mean=statistics.mean(r['height'] for r in rows)
result=dict(rows=rows,mean_height=mean,max_deviation_percent=max(abs(r['height']/mean-1)*100 for r in rows),top_range=max(r['top'] for r in rows)-min(r['top'] for r in rows),arm_reversal=(rows[0]['front']-rows[0]['back'])*(rows[4]['front']-rows[4]['back'])<0,pass_minimum=set(sorted(range(8),key=lambda j:rows[j]['span'])[:2])=={2,6})
(folder/'measurements.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
print(json.dumps(result))
