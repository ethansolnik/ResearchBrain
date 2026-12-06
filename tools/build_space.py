"""Build the paper-level meaning space: one point per document, placed by what its text means"""
import os, re, sys, json, sqlite3
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(HERE, '..', 'public', 'space', 'data')
sys.path.insert(0, HERE)
from titles import nice_title  # noqa: E402  same rules as src/titles.ts

# Named axes
AXES = [
    ('Theory', 'Empirical', ['emh', 'capm', 'apt_pca', 'bs', 'brownian', 'mean_var', 'cost_of_carry', 'parity'],
                            ['event_study', 'pead', 'stylized_facts', 'fama_macbeth', 'xs_momentum', 'backtest_role', 'ic_decile']),
    ('Equities', 'Derivatives and rates', ['ff_factors', 'quality', 'small_caps', 'fama_macbeth', 'pead', 'xs_momentum', 'text_dict'],
                            ['bs', 'implied_vol', 'greeks_hedge', 'vrp', 'futures', 'rates', 'swap_spread', 'commodity_curve', 'credit']),
    ('Signal', 'Execution', ['pred_reg', 'ml_pred', 'ic_decile', 'xs_momentum', 'ts_momentum', 'text_supervised'],
                            ['execution', 'impact', 'order_book', 'hft', 'capacity', 'turnover_opt', 'short_borrow']),
    ('Return', 'Risk', ['alpha', 'ff_factors', 'value_mom_everywhere', 'carry', 'pead'],
                            ['var', 'es', 'stress', 'tail_risk', 'vol_cluster', 'garch', 'vol_target']),
]

def _vectors(repo):
    """Passage vectors as float32 unit rows (Qwen3-Embedding-0.6B, brain.core.vectors)."""
    sys.path.insert(0, repo); from brain.core import vectors
    return vectors()

def main(repo):
    sys.path.insert(0, repo)
    from brain.build_vectors import junk
    from brain.core import embed_concepts, clean
    con = sqlite3.connect(os.path.join(repo, 'index', 'brain.db'))
    ns = {}; exec(open(os.path.join(repo, 'graph', 'concepts.py'), encoding='utf-8').read(), {}, ns); C = ns['C']
    V = _vectors(repo)
    V /= np.linalg.norm(V, axis=1, keepdims=True) + 1e-9
    ch = con.execute('select id, doc, page, s, e from chunks order by id').fetchall()
    assert len(ch) == len(V) and ch[0][0] == 1 and ch[-1][0] == len(V), 'vectors.npy rows must be chunk ids 1..N'
    page = {}
    def text(d, p):
        if (d, p) not in page: page[(d, p)] = clean(con.execute('select text from pages where doc=? and page=?', (d, p)).fetchone()[0] or '')
        return page[(d, p)]
    role = dict(con.execute('select id, role from chunk_roles').fetchall()) if con.execute("select 1 from sqlite_master where name='chunk_roles'").fetchone() else {}
    if not role: print('WARNING: no chunk_roles table (run python -m brain.roles); using every readable passage')
    rows = {}
    for r, (cid, d, p, s, e) in enumerate(ch):
        if role.get(cid, 'body') == 'body' and not junk(text(d, p)[s:e]): rows.setdefault(d, []).append(r)
    ids = sorted(rows)
    D = np.stack([V[rows[d]].mean(0) for d in ids]); D /= np.linalg.norm(D, axis=1, keepdims=True)

    keys = list(C); Kq = np.asarray(embed_concepts([C[k][0] for k in keys]), 'float32')
    Kq /= np.linalg.norm(Kq, axis=1, keepdims=True)
    ok_rows = np.array(sorted(r for rr in rows.values() for r in rr))
    S = Kq @ V[ok_rows].T
    K = np.stack([V[ok_rows[np.argsort(-S[i], kind='stable')[:20]]].mean(0) for i in range(len(keys))])
    K /= np.linalg.norm(K, axis=1, keepdims=True)
    kpos = {k: i for i, k in enumerate(keys)}
    near = (D @ K.T).argmax(1)

    axes, scores, W = [], [], []
    for lo, hi, a, b in AXES:
        miss = [k for k in a + b if k not in kpos]
        if miss: print('axis', lo, '-', hi, 'drops unknown concepts', miss)
        A = [k for k in a if k in kpos]; B = [k for k in b if k in kpos]
        assert A and B, f'axis {lo}-{hi} has an empty end'
        w = K[[kpos[k] for k in B]].mean(0) - K[[kpos[k] for k in A]].mean(0); w /= np.linalg.norm(w)
        s = D @ w; z = (s - s.mean()) / s.std()
        axes.append({'name': f'{lo} → {hi}', 'lo': lo, 'hi': hi, 'minus': A, 'plus': B}); scores.append(z); W.append(w)

    oa = {d: (y, c) for d, y, c in con.execute('select doc, year, cites from oa where oa_id is not null')}
    dm = dict(con.execute('select doc, year from docmeta where year is not null'))
    meta = {i: (t, f or '', p or '') for i, t, f, p in con.execute('select id, title, folder, path from docs order by id')}
    os.makedirs(OUT, exist_ok=True)
    np.concatenate([D, K]).astype('<f4').tofile(os.path.join(OUT, 'tensors.bytes'))
    kscore = [(K @ w - (D @ w).mean()) / (D @ w).std() for w in W]
    tsv = lambda v: re.sub(r'[\t\r\n]+', ' ', str(v)).strip() or ' '
    with open(os.path.join(OUT, 'metadata.tsv'), 'w', encoding='utf-8', newline='\n') as f:
        f.write('\t'.join(['Title', 'Kind', 'Year', 'Citations', 'Area', 'Concept'] + [a['name'] for a in axes]) + '\n')
        for j, d in enumerate(ids):
            t, fo, p = meta[d]
            y, c = oa.get(d, (None, None)); y = y or dm.get(d)
            if not y:
                mm = re.search(r'(?:^|\\|/)((?:19|20)\d\d) - ', p); y = int(mm.group(1)) if mm else ''
            k = keys[near[j]]
            f.write('\t'.join(map(tsv, [nice_title(t, fo), 'Course' if fo.startswith('Courses') else 'Paper', y, c if c is not None else '',
                                        C[k][1], C[k][0]] + [f'{s[j]:.2f}' for s in scores])) + '\n')
        for i, k in enumerate(keys):
            f.write('\t'.join(map(tsv, [f'Concept: {C[k][0]}', 'Concept', '', '', C[k][1], C[k][0]] + [f'{s[i]:.2f}' for s in kscore])) + '\n')
    json.dump({'embeddings': [{'tensorName': 'QUANTT library', 'tensorShape': [len(ids) + len(keys), int(D.shape[1])],
                               'tensorPath': '/space/data/tensors.bytes', 'metadataPath': '/space/data/metadata.tsv'}]},
              open(os.path.join(OUT, 'config.json'), 'w', encoding='utf-8'), indent=1)
    json.dump(axes, open(os.path.join(OUT, 'axes.json'), 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print('space: docs', len(ids), 'of', len(meta), '+ concepts', len(keys), '| axes', len(axes))

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, '..', '..', 'quantt_research'))
