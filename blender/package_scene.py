from pathlib import Path
from urllib.parse import unquote,urlsplit
import json,zipfile,sys
from validate_delivery import validate
p=Path(sys.argv[1]).resolve()
q=json.loads(p.read_text())
r=validate(p)
if not r['passed']:raise ValueError(r['errors'])
files={p.name,q['model']['url']}
if q.get('environment',{}).get('atlas'):files.add(q['environment']['atlas'])
for a in q['assets']:
 files.add(a['thumbnail'])
 if q.get('rendering',{}).get('inactiveAppearance') != 'clay-shader':
  for x in a['parts']:files.add(x['inactiveTexture'])
paths=set()
for url in files:
 u=urlsplit(url)
 path=Path(unquote(u.path))
 if path.is_absolute() or '..' in path.parts or u.netloc or u.scheme:raise ValueError('Unsafe resource')
 src=p.parent/path
 if not src.resolve().is_relative_to(p.parent) or not src.is_file():raise ValueError('Missing local resource')
 paths.add(path)
with zipfile.ZipFile(sys.argv[2],'x',compression=zipfile.ZIP_DEFLATED) as z:
 for path in sorted(paths):z.write(p.parent/path,str(path))
print(json.dumps(dict(files=len(paths),passed=True)))
