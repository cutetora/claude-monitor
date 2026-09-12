from PIL import Image
from pathlib import Path
import json
for p in Path('output/walk_codex').glob('attempt-*'):
 rows=[]
 for f in sorted(p.glob('frame-*.png')):
  im=Image.open(f); b=im.getbbox(); band=im.getchannel('A').crop((0,b[3]-int((b[3]-b[1])*.15),im.width,b[3])).getbbox()
  rows.append(dict(frame=f.name,height=b[3]-b[1],top=b[1],foot_width=band[2]-band[0],margins=[b[0],b[1],im.width-b[2],im.height-b[3]]))
 print(p, json.dumps(rows))
 (p/'measurements.json').write_text(json.dumps(rows,indent=2))
