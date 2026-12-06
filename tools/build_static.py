import os, re, sys, json, sqlite3
import numpy as np

AREAS = ['Edge','Data','Text','Statistics','Prediction','Factors','Portfolio','Backtest','Costs','Markets','Options','Risk','Events','Validation','Implementation']
HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(HERE, '..', 'public', 'data')

def nice(t): return re.sub(r'^[0-9a-f]{20,}_?\d*_?', '', t) or t
def label(folder): p = folder.split('\\'); return (p[1] if len(p) > 1 else p[0])[:45]

def _vectors(repo):
    """Passage vectors as float32 unit rows (Qwen3-Embedding-0.6B, brain.core.vectors)."""
    sys.path.insert(0, repo); from brain.core import vectors
    return vectors()

def place_outliers(XY, V):
    """UMAP leaves a few passages (formulas, odd fragments) far from everything"""
    lo, hi = np.percentile(XY, 0.5, axis=0), np.percentile(XY, 99.5, axis=0)
    out = np.where(((XY < lo) | (XY > hi)).any(1))[0]; inl = np.setdiff1d(np.arange(len(XY)), out)
    for k in range(0, len(out), 256):
        o = out[k:k + 256]; nn = np.argsort(-(V[o] @ V[inl].T), axis=1, kind='stable')[:, :10]
        XY[o] = np.median(XY[inl[nn]], axis=1)
    print('map: re-placed', len(out), 'outlying passages by their nearest neighbours in meaning')
    return XY

def main(repo):
    sys.path.insert(0, repo)
    from brain.core import embed_concepts
    con = sqlite3.connect(os.path.join(repo, 'index', 'brain.db'))
    exec(open(os.path.join(repo, 'graph', 'concepts.py'), encoding='utf-8').read(), {}, ns := {}); C = ns['C']
    V = _vectors(repo)
    allch = np.array(con.execute('select id,doc,page from chunks order by id').fetchall())
    assert len(allch) == len(V) and allch[0][0] == 1 and allch[-1][0] == len(V), 'vectors.npy rows must be chunk ids 1..N'
    role = dict(con.execute('select id, role from chunk_roles').fetchall()) if con.execute("select 1 from sqlite_master where name='chunk_roles'").fetchone() else {}
    if not role: print('WARNING: no chunk_roles table (run python -m brain.roles in quantt_research); laying out every passage')
    keep = np.array([role.get(int(i), 'body') == 'body' for i in allch[:, 0]])
    V = V[keep]; ch = allch[keep][:, 1:]; ids = allch[keep][:, 0]
    print(f'map: {keep.sum()} body passages of {len(keep)}')
    LAY = os.path.join(HERE, 'layout_q3_body.npz')
    if '--relayout' in sys.argv or not os.path.exists(LAY):
        import umap
        XY = umap.UMAP(n_neighbors=30, min_dist=0.05, metric='cosine', random_state=7, low_memory=True).fit_transform(V).astype('<f4')
        XY = place_outliers(XY, V)
        np.savez_compressed(LAY, ids=ids.astype('<u4'), xy=XY)
        print('map: new layout written to', LAY)
    else:
        z = np.load(LAY); pos = dict(zip(z['ids'].tolist(), range(len(z['ids']))))
        have = np.array([pos.get(int(i), -1) for i in ids]); XY = np.zeros((len(ids), 2), '<f4')
        XY[have >= 0] = z['xy'][have[have >= 0]]
        new, old = np.where(have < 0)[0], np.where(have >= 0)[0]
        for k in range(0, len(new), 256):
            o = new[k:k + 256]; nn = np.argsort(-(V[o] @ V[old].T), axis=1, kind='stable')[:, :10]
            XY[o] = np.median(XY[old[nn]], axis=1)
        print(f'map: {len(old)} passages at their frozen spots, {len(new)} new ones placed by nearest neighbours')
    N = len(ch)
    top = {}
    for d, k, h in con.execute('select doc,concept,hits from doc_concepts order by hits, concept desc'): top[d] = k   # most hits; ties: first concept id
    ks = list(C); Q = embed_concepts([C[k][0] for k in ks]); S = Q @ V.T
    best = S.argmax(0); bsim = S.max(0)
    karea = np.array([AREAS.index(C[k][1]) + 1 for k in ks])
    cat = np.where(bsim >= np.percentile(bsim, 10), karea[best], 0).astype('uint8')   # grey: the 10% of passages closest to no concept
    os.makedirs(OUT, exist_ok=True)
    with open(os.path.join(OUT, 'map.bin'), 'wb') as f:
        f.write(XY[:, 0].astype('<f4').tobytes()); f.write(XY[:, 1].astype('<f4').tobytes()); f.write(cat.tobytes())
        f.write(ch[:, 0].astype('<u2').tobytes()); f.write(ch[:, 1].astype('<u2').tobytes()); f.write(ids.astype('<u4').tobytes())
    meta_rows = con.execute('select d.id,d.title,d.folder,d.path,m.year from docs d left join docmeta m on m.doc=d.id order by d.id').fetchall()
    oa = dict(con.execute('select doc,year from oa where oa_id is not null').fetchall())
    docs = {}
    for i, t, f, p, y in meta_rows:
        y = oa.get(i) or y
        if not y:
            mm = re.search(r'(?:^|\\|/)((?:19|20)\d\d) - ', p or ''); y = int(mm.group(1)) if mm else None
        docs[i] = [nice(t)[:110], y, 'course' if f.startswith('Courses') else 'paper', label(f)]
    # concept labels: median position of the 25 passages closest in meaning to the concept name
    labels = []
    for i, k in enumerate(ks):
        idx = np.argsort(-S[i], kind='stable')[:25]; x, y = np.median(XY[idx], axis=0)
        ndocs = con.execute('select count(*) from doc_concepts where concept=?', (k,)).fetchone()[0]
        labels.append({'id': k, 'x': float(x), 'y': float(y), 'content': C[k][0], 'area': C[k][1], 'docs': ndocs})
    json.dump({'n': N, 'areas': ['Other'] + AREAS, 'docs': docs, 'labels': labels}, open(os.path.join(OUT, 'meta.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    # graph
    cen = {}
    for d in np.unique(ch[:, 0]): m = ch[:, 0] == d; cen[int(d)] = XY[m].astype('float64').mean(0)
    nodes, edges = [], []
    lab = {l['id']: l for l in labels}
    for k, v in C.items():
        nodes.append({'id': 'c:' + k, 't': 'c', 'label': v[0], 'area': v[1], 'x': lab[k]['x'], 'y': lab[k]['y'], 'n': lab[k]['docs']})
        for p in v[2]:
            if p in C: edges.append(['c:' + p, 'c:' + k, 'pre'])
    tagged = {}
    for d, k, h in con.execute('select doc,concept,hits from doc_concepts where hits>=2 order by doc, concept'): tagged.setdefault(d, []).append(k)
    cites = con.execute('select src,dst from cites order by src, dst').fetchall()
    cited = {d for pair in cites for d in pair}
    deg = {}
    for s, t in cites: deg[t] = deg.get(t, 0) + 1
    for d, (t, y, kind, src) in docs.items():
        if kind != 'paper' or (d not in tagged and d not in cited) or d not in cen: continue
        a = C[top[d]][1] if d in top and top[d] in C else 'Other'
        nodes.append({'id': f'd:{d}', 't': 'd', 'label': t + (f', {y}' if y else ''), 'area': a, 'x': float(cen[d][0]), 'y': float(cen[d][1]), 'n': deg.get(d, 0)})
        for k in tagged.get(d, []): edges.append([f'd:{d}', 'c:' + k, 'tag'])
    ids = {n['id'] for n in nodes}
    for s, t in cites:
        if f'd:{s}' in ids and f'd:{t}' in ids: edges.append([f'd:{s}', f'd:{t}', 'cite'])
    json.dump({'nodes': nodes, 'edges': edges}, open(os.path.join(OUT, 'graph.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    json.dump([{'id': k, 'name': v[0], 'area': v[1], 'pre': v[2]} for k, v in C.items()], open(os.path.join(OUT, 'concepts.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    projs = []
    pdir = os.path.join(repo, 'projects')
    for f in sorted(os.listdir(pdir)):
        if not f.endswith('.md'): continue
        L = open(os.path.join(pdir, f), encoding='utf-8').read().splitlines()
        projs.append({'id': f[:-3], 'name': L[0][2:], 'repo': L[1].split(':', 1)[1].strip(),
                      'concepts': [c.strip() for c in L[2].split(':', 1)[1].split(',') if c.strip() in C],
                      'sources': [l[2:] for l in L if l.startswith('- [')]})
    json.dump(projs, open(os.path.join(OUT, 'projects.json'), 'w', encoding='utf-8'), ensure_ascii=False)
    print(f'map {N} passages, graph {len(nodes)} nodes {len(edges)} edges, {len(projs)} projects')

def explorer(repo):
    import importlib.util
    spec = importlib.util.spec_from_file_location('build_explorer', os.path.join(HERE, 'build_explorer.py'))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); m.main(repo)

def space(repo):
    import importlib.util
    spec = importlib.util.spec_from_file_location('build_space', os.path.join(HERE, 'build_space.py'))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); m.main(repo)

if __name__ == '__main__':
    main(sys.argv[1])
    explorer(sys.argv[1])
    space(sys.argv[1])     # public/space/data/: the Space view
