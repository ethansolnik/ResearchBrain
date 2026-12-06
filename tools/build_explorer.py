"""Build public/data/explorer.json for the Graph tab (the explorer)"""
import os, re, sys, json, sqlite3
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(HERE, '..', 'public', 'data')

def _vectors(repo):
    """Passage vectors as float32 unit rows (Qwen3-Embedding-0.6B, brain.core.vectors)."""
    sys.path.insert(0, repo); from brain.core import vectors
    return vectors()

def main(repo):
    con = sqlite3.connect(os.path.join(repo, 'index', 'brain.db'))
    ns = {}; exec(open(os.path.join(repo, 'graph', 'concepts.py'), encoding='utf-8').read(), {}, ns); C = ns['C']
    lvl = {}
    def depth(k, seen=()):
        if k in lvl: return lvl[k]
        ps = [p for p in C[k][2] if p in C and p not in seen]
        lvl[k] = 0 if not ps else 1 + max(depth(p, seen + (k,)) for p in ps)
        return lvl[k]
    for k in C: depth(k)
    concepts = {k: {'n': v[0], 'a': v[1], 'pre': [p for p in v[2] if p in C], 'lvl': lvl[k]} for k, v in C.items()}
    cd = {}
    for d, k, h, p in con.execute('select doc,concept,hits,best_page from doc_concepts where hits>=2 order by hits desc, doc'):
        if k in C and len(cd.setdefault(k, [])) < 40: cd[k].append([d, h, p])
    used = {d for v in cd.values() for d, _, _ in v}
    oa = {d: (y, c) for d, y, c in con.execute('select doc,year,cites from oa where oa_id is not null')}
    dm = dict(con.execute('select doc,year from docmeta where year is not null'))
    docs = {}
    for i, t, f, path in con.execute('select id,title,folder,path from docs order by id'):
        if i not in used: continue
        y, c = oa.get(i, (None, None))
        y = y or dm.get(i)
        if not y:  # author folders name files "YEAR - title"
            mm = re.search(r'(?:^|\\|/)((?:19|20)\d\d) - ', path or ''); y = int(mm.group(1)) if mm else None
        docs[i] = [t, y, c, 'course' if (f or '').startswith('Courses') else 'paper', f or '']
    cites = [[s, t] for s, t in con.execute('select src,dst from cites order by src, dst') if s in used and t in used]
    out = {'concepts': concepts, 'docs': docs, 'cd': cd, 'cites': cites, **relations(repo, con, C, cd, docs)}
    json.dump(out, open(os.path.join(OUT, 'explorer.json'), 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print('concepts', len(concepts), 'docs', len(docs), 'tags', sum(map(len, cd.values())), 'cites', len(cites),
          'dated', sum(1 for v in docs.values() if v[1]), 'crel', len(out['crel']), 'drel', len(out['drel']),
          'cmore', sum(map(len, out['cmore'].values())))

def relations(repo, con, C, cd, docs):
    V = _vectors(repo)
    ch = np.array(con.execute('select id, doc from chunks order by id').fetchall())
    assert len(ch) == len(V) and (ch[:, 0] == np.arange(1, len(V) + 1)).all(), 'vectors.npy rows must be chunk ids 1..N'
    V /= np.linalg.norm(V, axis=1, keepdims=True) + 1e-9
    cdoc = ch[:, 1]
    # papers in the graph only (the ones docs{} holds)
    ids = np.array(sorted(d for d in docs if (cdoc == d).any()))
    role = dict(con.execute('select id, role from chunk_roles').fetchall()) if con.execute("select 1 from sqlite_master where name='chunk_roles'").fetchone() else {}
    body = np.array([role.get(int(i), 'body') == 'body' for i in ch[:, 0]])
    rows = {d: (np.where((cdoc == d) & body)[0] if ((cdoc == d) & body).any() else np.where(cdoc == d)[0]) for d in ids}
    D = np.stack([V[rows[d]].mean(0) for d in ids]); D /= np.linalg.norm(D, axis=1, keepdims=True)
    pos = {d: i for i, d in enumerate(ids)}

    # concepts: half tagged papers, half the concept name
    keys = [k for k in C]
    try:
        sys.path.insert(0, repo); from brain.core import embed_concepts
        E = np.asarray(embed_concepts([C[k][0] for k in keys]), 'float32')
    except Exception as e:
        print('concept-name embedding unavailable, using tagged papers only:', e); E = None
    M = []
    for i, k in enumerate(keys):
        v = sum((D[pos[d]] * h for d, h, _ in cd.get(k, []) if d in pos), np.zeros(D.shape[1], 'float32'))
        v = v / (np.linalg.norm(v) or 1)
        if E is not None: v = 0.5 * v + 0.5 * E[i]
        M.append(v / (np.linalg.norm(v) or 1))
    M = np.stack(M)
    S = M @ M.T; np.fill_diagonal(S, -1)
    off = S[~np.eye(len(S), dtype=bool)]; s_cut = float(np.quantile(off, 0.95))
    CV = V @ M.T                                  # every passage against every concept
    cv_floor = float(np.quantile(CV, 0.90))       # an evidence passage must be in the top 10% for both concepts
    # reference lists and tables match everything; they may not serve as evidence
    sys.path.insert(0, repo); from brain.build_vectors import junk
    from brain.core import clean
    ptxt = {}
    def ok(ci):
        cid = int(ci) + 1
        d, p, a, b = con.execute('select doc, page, s, e from chunks where id=?', (cid,)).fetchone()
        if (d, p) not in ptxt: ptxt[(d, p)] = clean(con.execute('select text from pages where doc=? and page=?', (d, p)).fetchone()[0])
        t = ptxt[(d, p)][a:b]
        refs_like = len(re.findall(r'\b(19|20)\d\d\b', t)) >= 3 and re.search(r'Journal|Review|Econometrica|pp\.|Vol\.|Working Paper|REFERENCES|References', t)
        return not junk(t) and not refs_like and role.get(cid, 'body') == 'body'
    def best(scores, floor):
        for ci in np.argsort(-scores, kind='stable')[:40]:
            if scores[ci] < floor: return None
            if ok(ci): return int(ci)
        return None
    page_rows = {}
    for r, (d, p) in enumerate(con.execute('select doc, page from chunks order by id')): page_rows.setdefault((d, p), []).append(r)
    _fts = {}
    def fts(k):
        if k not in _fts:
            try: _fts[k] = {(int(d), int(p)) for d, p in con.execute('select doc, page from pages where pages match ? order by doc, page', (C[k][3],))}
            except sqlite3.OperationalError: _fts[k] = set()
        return _fts[k]
    crel, seen = [], set()
    for i, k in enumerate(keys):
        pre = set(C[k][2]) | {j for j in keys if k in C[j][2]}
        n = 0
        for j in np.argsort(-S[i], kind='stable'):
            if S[i, j] < s_cut or n >= 5: break
            b = keys[j]
            if C[b][1] == C[k][1] or b in pre: continue   # cross-area only; prerequisites are already drawn
            e = tuple(sorted((k, b)))
            if e in seen: n += 1; continue
            pages = fts(k) & fts(b)
            if not pages: continue
            cand = np.array([r for pg in pages for r in page_rows.get(pg, ())], dtype=int)
            if not len(cand): continue
            sc = np.full(len(V), -1.0, 'float32'); sc[cand] = np.minimum(CV[cand, i], CV[cand, j])
            bridge = best(sc, cv_floor)
            if bridge is None: continue
            n += 1; seen.add(e)
            crel.append([e[0], e[1], round(float(S[i, j]), 3), bridge + 1])

    # papers: mutual top-8 by meaning, or shared references
    PS = D @ D.T; np.fill_diagonal(PS, -1)
    p_cut = float(np.quantile(PS[~np.eye(len(PS), dtype=bool)], 0.97))
    top = np.argsort(-PS, axis=1, kind='stable')[:, :8]
    tops = [set(t) for t in top]
    refs = {}
    for d, r in con.execute('select doc, refs from oa where oa_id is not null and refs is not null order by doc'):
        try: refs[d] = set(json.loads(r))
        except Exception: pass
    pairs = {}
    for i in range(len(ids)):
        for j in top[i]:
            if i < j and i in tops[j] and PS[i, j] >= p_cut: pairs[(i, j)] = 0.0
    rd = [d for d in ids if len(refs.get(d, ())) >= 5]
    for a in range(len(rd)):
        for b in range(a + 1, len(rd)):
            A, B = refs[rd[a]], refs[rd[b]]
            cpl = len(A & B) / np.sqrt(len(A) * len(B))
            if cpl >= 0.15:
                i, j = sorted((pos[rd[a]], pos[rd[b]])); pairs[(i, j)] = cpl
    drel = []
    for (i, j), cpl in pairs.items():
        ri, rj = rows[ids[i]], rows[ids[j]]
        m = V[ri] @ V[rj].T
        pair = None
        for f in np.argsort(-m, axis=None, kind='stable')[:60]:
            a, b = np.unravel_index(int(f), m.shape)
            if ok(ri[a]) and ok(rj[b]): pair = (a, b); break
        if pair is None: continue
        a, b = pair
        drel.append([int(ids[i]), int(ids[j]), round(float(PS[i, j]), 3), round(float(cpl), 3), int(ri[a]) + 1, int(rj[b]) + 1])

    # papers a concept's keyword tags missed
    CD = M @ D.T; c_cut = float(np.quantile(CD, 0.97))
    cmore = {}
    for i, k in enumerate(keys):
        tagged = {d for d, _, _ in cd.get(k, [])}
        got = [[int(ids[j]), round(float(CD[i, j]), 3)] for j in np.argsort(-CD[i], kind='stable')[:20] if ids[j] not in tagged and CD[i, j] >= c_cut][:6]
        if got: cmore[k] = got
    print(f'cut-offs (quantiles): concept-concept {s_cut:.3f}, evidence floor {cv_floor:.3f}, paper-paper {p_cut:.3f}, concept-paper {c_cut:.3f}')
    return {'crel': crel, 'drel': drel, 'cmore': cmore}

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'quantt_research'))
