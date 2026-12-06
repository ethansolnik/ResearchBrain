"""Safety net: upload any indexed PDF that R2 does not have yet, as pdf/<doc id>.pdf"""
import os, sys, sqlite3, subprocess, concurrent.futures as cf

repo = sys.argv[1]
sys.path.insert(0, os.path.join(repo, 'scripts'))
from paths import R, DB  # library root and index path, as the brain uses them
import pdfstore
LIB = os.path.join(R, 'library')
done_f = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.uploaded')
done = (set(open(done_f, encoding='utf-8').read().split()) if os.path.exists(done_f) else set()) | pdfstore.uploaded()
rows = sqlite3.connect(DB).execute('select id, path from docs').fetchall()
src = lambda i, p: pdfstore.cached(i) if os.path.exists(pdfstore.cached(i)) else os.path.join(LIB, p)
todo = [(i, src(i, p)) for i, p in rows if str(i) not in done]
missing = [p for _, p in todo if not os.path.exists(p)]
if missing:
    print(f'{len(missing)} not uploaded by this PC and no local copy (check Admin -> Check PDFs), e.g. {missing[0]}')
todo = [(i, p) for i, p in todo if os.path.exists(p)]
print(f'{len(rows)} docs, {len(done)} already uploaded, {len(todo)} to upload')
npx = 'npx.cmd' if os.name == 'nt' else 'npx'

def put(item):
    i, p = item
    r = subprocess.run([npx, 'wrangler', 'r2', 'object', 'put', f'brain-pdfs/pdf/{i}.pdf', '--file', p,
                        '--content-type', 'application/pdf', '--remote'], capture_output=True, text=True, encoding='utf-8', errors='replace')
    return i, r.returncode, (r.stderr or r.stdout)[-300:]

fails = 0
with cf.ThreadPoolExecutor(6) as ex, open(done_f, 'a', encoding='utf-8') as log:
    for n, (i, code, msg) in enumerate(ex.map(put, todo), 1):
        if code == 0: log.write(f'{i}\n'); log.flush()
        else: fails += 1; print('FAILED', i, msg)
        if n % 25 == 0: print(n, 'of', len(todo))
print('done,', fails, 'failed')
