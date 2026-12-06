import os, re, sys, json, sqlite3

CTRL = {i: '\ufffd' for i in range(32)}
def clean(s):
    return ' '.join(s.replace('\u00ad', '').split()).translate(CTRL)
def q(v):
    if v is None: return 'NULL'
    if isinstance(v, (int, float)): return str(v)
    return "'" + str(v).replace("'", "''") + "'"

SCHEMA = """
DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS pages; DROP TABLE IF EXISTS page_rows; DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS doc_concepts; DROP TABLE IF EXISTS cites; DROP TABLE IF EXISTS concepts;
CREATE TABLE docs(id INTEGER PRIMARY KEY, title TEXT, folder TEXT, path TEXT, pages INT, year INT, venue TEXT, cites INT, abstract TEXT, abstract_src TEXT, doi TEXT, kind TEXT, authors TEXT, year_first INT);
CREATE VIRTUAL TABLE pages USING fts5(text, doc UNINDEXED, page UNINDEXED, tokenize='porter unicode61');
CREATE TABLE page_rows(doc INT, page INT, rid INT, PRIMARY KEY(doc, page));
CREATE TABLE chunks(id INTEGER PRIMARY KEY, doc INT, page INT, s INT, e INT, k INT, embedded INT DEFAULT 0, role TEXT DEFAULT 'body');
CREATE INDEX chunks_k ON chunks(k); CREATE INDEX chunks_emb ON chunks(embedded);
CREATE TABLE doc_concepts(doc INT, concept TEXT, hits INT, best_page INT, PRIMARY KEY(doc, concept));
CREATE INDEX dc_concept ON doc_concepts(concept);
CREATE TABLE cites(src INT, dst INT, PRIMARY KEY(src, dst)); CREATE INDEX cites_dst ON cites(dst);
CREATE TABLE concepts(id TEXT PRIMARY KEY, name TEXT, area TEXT, prereqs TEXT);
"""

def batches(rows, table, cols, out, limit=80_000):  # D1 caps one statement at 100 KB
    buf, size = [], 0
    for r in rows:
        v = '(' + ','.join(q(x) for x in r) + ')'
        if buf and size + len(v.encode()) > limit:
            out.write(f"INSERT INTO {table}({','.join(cols)}) VALUES {','.join(buf)};\n"); buf, size = [], 0
        buf.append(v); size += len(v.encode())
    if buf: out.write(f"INSERT INTO {table}({','.join(cols)}) VALUES {','.join(buf)};\n")

def main(repo, dest):
    src = sqlite3.connect(os.path.join(repo, 'index', 'brain.db'))
    exec(open(os.path.join(repo, 'graph', 'concepts.py'), encoding='utf-8').read(), {}, ns := {})
    C = ns['C']
    def has(t): return src.execute("select 1 from sqlite_master where name=?", (t,)).fetchone() is not None
    oa = has('oa')
    oa_auth = oa and 'authors' in [r[1] for r in src.execute('pragma table_info(oa)')]
    with open(dest, 'w', encoding='utf-8') as out:
        out.write(SCHEMA)
        docs = []
        for i, t, f, p, n in src.execute('select id,title,folder,path,pages from docs order by id'):
            m = src.execute('select year,venue,citations,abstract from docmeta where doc=?', (i,)).fetchone() or (None,) * 4
            o = src.execute(f"select year,venue,cites,abstract,doi,{'authors' if oa_auth else 'null'} from oa where doc=? and oa_id is not null", (i,)).fetchone() if oa else None
            o = o or (None,) * 6
            year = o[0] or m[0]
            if not year:
                mm = re.search(r'(?:^|\\|/)((?:19|20)\d\d) - ', p or ''); year = int(mm.group(1)) if mm else None
            firsts = [y for y in (m[0], o[0]) if y]
            year_first = min(firsts) if firsts else year
            good = lambda a: a and len(re.sub(r'\W', '', a)) > 80   # S2 sometimes holds a stub (",") instead of an abstract
            abstract, asrc = (o[3], 'OpenAlex') if good(o[3]) else ((m[3], 'Semantic Scholar') if good(m[3]) else (None, None))
            docs.append((i, t, f, p, n, year, o[1] or m[1] or None, o[2] if o[2] is not None else m[2], clean(abstract) if abstract else None, asrc, o[4],
                         'course' if f.startswith('Courses') else 'paper', o[5], year_first))
        batches(docs, 'docs', ['id','title','folder','path','pages','year','venue','cites','abstract','abstract_src','doi','kind','authors','year_first'], out)
        rows = src.execute('select c0,c1,c2 from pages_content order by c1,c2').fetchall()
        batches(((r + 1, clean(t), d, p) for r, (t, d, p) in enumerate(rows)), 'pages', ['rowid','text','doc','page'], out)
        batches(((d, p, r + 1) for r, (t, d, p) in enumerate(rows)), 'page_rows', ['doc','page','rid'], out)
        roles = dict(src.execute('select id, role from chunk_roles')) if has('chunk_roles') else {}
        if not roles: print('WARNING: index has no chunk_roles; every passage is exported as body (run python -m brain.roles)')
        batches(((i, d, p, s, e, d * 100000 + p, roles.get(i, 'body')) for i, d, p, s, e in src.execute('select id,doc,page,s,e from chunks order by id')), 'chunks', ['id','doc','page','s','e','k','role'], out)
        if has('doc_concepts'): batches(src.execute('select doc,concept,hits,best_page from doc_concepts order by doc, concept'), 'doc_concepts', ['doc','concept','hits','best_page'], out)
        if has('cites'): batches(src.execute('select src,dst from cites order by src, dst'), 'cites', ['src','dst'], out)
        batches(((k, v[0], v[1], json.dumps(v[2])) for k, v in C.items()), 'concepts', ['id','name','area','prereqs'], out)
    print('wrote', dest, os.path.getsize(dest) // 1_000_000, 'MB')

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else 'd1.sql')
