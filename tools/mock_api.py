"""Local stand-in for the Worker API, for previewing the site without Cloudflare"""
import os, re, sys, json, urllib.parse
from http.server import HTTPServer, SimpleHTTPRequestHandler

REPO = sys.argv[1]; PDF_DIR = sys.argv[2] if len(sys.argv) > 2 else None
sys.path.insert(0, REPO)
from brain.core import db, doc_info, page_text, clean, nice_title, short
from brain.__main__ import rank, best_window, label
DIST = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'dist')
con = db()
exec(open(os.path.join(REPO, 'graph', 'concepts.py'), encoding='utf-8').read(), {}, ns := {}); C = ns['C']

def api(path, q):
    g = lambda k: q.get(k, [None])[0]
    if path == '/api/ask':
        qv, hits = rank(g('q') or '', int(g('n') or 10), g('kind') or None, int(g('since')) if g('since') else None, quiet=True)
        out = []
        for d, p, i, t in hits:
            pt = clean(page_text(con, d, p))
            chunk = next(c for c, s_, e_ in con.execute('select id,s,e from chunks where doc=? and page=?', (d, p)) if pt[s_:e_] == t)
            out.append({'chunk': chunk, 'doc': d, 'page': p, 'title': short(i), 'src': label(i['folder']), 'kind': i['kind'], 'year': i['year'], 'quote': best_window(t, qv), 'passage': t})
        return out
    m = re.match(r'/api/doc/(\d+)$', path)
    if m:
        d = doc_info(con, int(m[1]))
        cs = [{'id': k, 'name': C[k][0], 'area': C[k][1], 'hits': h, 'best_page': p} for k, h, p in con.execute('select concept,hits,best_page from doc_concepts where doc=? order by hits desc', (d['id'],)) if k in C]
        f = lambda rows: [{'id': x, 'title': short(doc_info(con, x))} for x, in rows]
        return {**{k: d[k] for k in ['id', 'folder', 'pages', 'year', 'venue', 'abstract', 'abstract_src']}, 'title': nice_title(d['title']), 'doi': d.get('doi'),
                'concepts': cs, 'cites': f(con.execute('select dst from cites where src=?', (d['id'],))), 'cited_by': f(con.execute('select src from cites where dst=?', (d['id'],)))}
    m = re.match(r'/api/page/(\d+)/(\d+)$', path)
    if m:
        d = doc_info(con, int(m[1])); return {'doc': int(m[1]), 'page': int(m[2]), 'pages': d['pages'], 'title': short(d), 'text': clean(page_text(con, int(m[1]), int(m[2])) or '')}
    m = re.match(r'/api/chunk/(\d+)$', path)
    if m:
        d, p, s, e = con.execute('select doc,page,s,e from chunks where id=?', (int(m[1]),)).fetchone()
        return {'doc': d, 'page': p, 'title': short(doc_info(con, d)), 'text': clean(page_text(con, d, p))[s:e]}
    m = re.match(r'/api/concept/(\w+)$', path)
    if m:
        return [{'id': d, 'page': p, 'hits': h, 'title': short(doc_info(con, d))} for d, h, p in con.execute('select doc,hits,best_page from doc_concepts where concept=? order by hits desc limit 20', (m[1],))]
    return None

class H(SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=DIST, **k)
    def log_message(self, *a): pass
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path.startswith('/api/'):
            body = json.dumps(api(u.path, urllib.parse.parse_qs(u.query))).encode()
            self.send_response(200); self.send_header('content-type', 'application/json'); self.send_header('content-length', len(body)); self.end_headers(); self.wfile.write(body); return
        m = re.match(r'/pdf/(\d+)$', u.path)
        if m:
            f = os.path.join(PDF_DIR or '', m[1] + '.pdf')
            if not PDF_DIR or not os.path.exists(f): self.send_error(404); return
            b = open(f, 'rb').read(); self.send_response(200); self.send_header('content-type', 'application/pdf'); self.send_header('content-length', len(b)); self.end_headers(); self.wfile.write(b); return
        if not os.path.exists(os.path.join(DIST, u.path.lstrip('/'))) or u.path == '/': self.path = '/index.html'
        super().do_GET()

if __name__ == '__main__':
    print('http://localhost:8787'); HTTPServer(('127.0.0.1', 8787), H).serve_forever()
