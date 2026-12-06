"""Bring the deployed site up to date with the Research Brain index, in one command"""
import os, sys, json, sqlite3, hashlib, subprocess

HERE = os.path.dirname(os.path.abspath(__file__)); SITE = os.path.dirname(HERE)
STATE = os.path.join(HERE, '.synced.json'); SQL = os.path.join(SITE, 'd1.sql')
NPX = 'npx.cmd' if os.name == 'nt' else 'npx'
sys.path.insert(0, HERE)
from export_d1 import main as export, clean

def run(*cmd, **kw):
    print('>', ' '.join(map(str, cmd))[:120], flush=True)
    kw['env'] = dict(kw.get('env') or os.environ, PYTHONUTF8='1')   # Windows: child Python writes UTF-8, never cp1252
    r = subprocess.run(cmd, cwd=SITE, capture_output=True, text=True, encoding='utf-8', errors='replace', **kw)
    if r.returncode: sys.exit(f'failed: {r.stderr[-2000:] or r.stdout[-2000:]}')
    return r.stdout

def remote_embedded():
    out = run(NPX, 'wrangler', 'd1', 'execute', 'brain-db', '--remote', '--json',
              '--command', 'select id from chunks where embedded=1')
    return {r['id'] for r in json.loads(out[out.index('['):])[0]['results']}

def main(repo):
    run('npm.cmd' if os.name == 'nt' else 'npm', 'install')
    src = sqlite3.connect(os.path.join(repo, 'index', 'brain.db'))
    text = {(d, p): clean(t) for t, d, p in src.execute('select c0,c1,c2 from pages_content')}
    now = {str(i): hashlib.sha1(text[(d, p)][s:e].encode()).hexdigest()[:16]
           for i, d, p, s, e in src.execute('select id,doc,page,s,e from chunks')}
    before = json.load(open(STATE, encoding='utf-8')) if os.path.exists(STATE) else {}
    try: embedded = {str(i) for i in remote_embedded()}
    except SystemExit: embedded = set()           # first sync: no tables yet
    keep = sorted((i for i in embedded if before.get(i) == now.get(i)), key=int)
    stale = sorted(embedded - set(keep), key=int)
    print(f'{len(now)} passages: {len(keep)} keep their vectors, {len(now) - len(keep)} to embed, {len(stale)} stale vectors')

    export(repo, SQL)
    with open(SQL, 'a', encoding='utf-8') as f:
        for k in range(0, len(keep), 5000):
            f.write(f"UPDATE chunks SET embedded=1 WHERE id IN ({','.join(keep[k:k + 5000])});\n")
    run(NPX, 'wrangler', 'd1', 'execute', 'brain-db', '--remote', '--file', SQL, '-y')
    for k in range(0, len(stale), 100):
        run(NPX, 'wrangler', 'vectorize', 'delete-vectors', 'brain-q3', '--ids', *stale[k:k + 100])
    json.dump(now, open(STATE, 'w', encoding='utf-8'))

    run(sys.executable, os.path.join(HERE, 'upload_pdfs.py'), repo, env=dict(os.environ, PYTHONUTF8='1'))
    run(sys.executable, os.path.join(HERE, 'build_static.py'), repo)
    run(NPX, 'vite', 'build')
    print('synced. Next: npx wrangler deploy, then /#/admin -> Embed new passages')

if __name__ == '__main__':
    main(sys.argv[1])
