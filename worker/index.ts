/** Site API: search, papers, PDFs, admin jobs */
import { Env, MODEL, DIM, INSTRUCTION, STOP, json, clean, SENT, sentences, sane, unit, Out, embed, embedQuery, embedSafe, packVecs, dot, ftsQuery, DocRow, docInfo, pageText, label, short } from './core';
import { niceTitle } from '../src/titles';
import { getState, setState, vecMeta, hasRoles, NOT_TEXT } from './core';
import { verifyAccess } from './access';
import { mcpHandler } from './mcp';

function bestWindow(text: string, sv: number[][], ss: string[], qv: number[], maxlen = 420) {
  if (ss.length <= 1) return text.slice(0, maxlen);
  let i = 0, best = -9; sv.forEach((v, j) => { const s = dot(v, qv); if (s > best) { best = s; i = j; } });
  let a = i, b = i + 1, L = ss[i].length;
  for (;;) {
    let grow = false;
    if (b < ss.length && L + ss[b].length + 1 <= maxlen) { L += ss[b].length + 1; b++; grow = true; }
    if (a > 0 && L + ss[a - 1].length + 1 <= maxlen) { a--; L += ss[a].length + 1; grow = true; }
    if (!grow) break;
  }
  const out = ss.slice(a, b).join(' ');
  return out.length <= maxlen + 200 ? out : out.slice(0, maxlen) + ' …';
}

async function ask(env: Env, q: string, n: number, kind: string | null, since: number | null) {
  const qv = await embedQuery(env, q);
  const [fq, strict] = ftsQuery(q);
  const [vec, fts] = await Promise.all([
    env.VEC.query(qv, { topK: 100 }),
    fq ? env.DB.prepare('select doc, page from pages where pages match ? order by rank, doc, page limit 150').bind(fq).all<{ doc: number; page: number }>().catch(() => ({ results: [] as { doc: number; page: number }[] })) : Promise.resolve({ results: [] as { doc: number; page: number }[] }),
  ]);
  const srank = new Map<number, number>(); vec.matches.forEach((m, r) => srank.set(+m.id, r));
  const prank = new Map<number, number>(); fts.results.forEach((x, r) => { const k = x.doc * 100000 + x.page; if (!prank.has(k)) prank.set(k, r); });
  type C = { id: number; doc: number; page: number; s: number; e: number; k: number };
  const R = (await hasRoles(env)) ? ` and role not in (${NOT_TEXT.map(r => `'${r}'`).join(',')})` : '';
  const ids = [...srank.keys()];
  const rows: C[] = [];
  if (ids.length) rows.push(...(await env.DB.prepare(`select id,doc,page,s,e,k from chunks where id in (${ids.map(() => '?').join(',')})${R}`).bind(...ids).all<C>()).results);
  const keys = [...prank.keys()].slice(0, 90);
  if (keys.length) rows.push(...(await env.DB.prepare(`select id,doc,page,s,e,k from chunks where k in (${keys.map(() => '?').join(',')})${R}`).bind(...keys).all<C>()).results);
  const score = new Map<number, number>(), byId = new Map<number, C>();
  for (const c of rows) {
    if (byId.has(c.id)) continue; byId.set(c.id, c);
    const pr = prank.get(c.k), sr = srank.get(c.id);
    if (strict && pr === undefined) continue;
    score.set(c.id, 1 / (60 + (sr ?? 100)) + (pr !== undefined ? 1 / (60 + pr) : 0));
  }
  const order = [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || a - b);   // ties: lower passage id
  const per = new Map<number, number>(), seenPages = new Set<number>(), seenText = new Set<string>(), infos = new Map<number, DocRow | null>();
  const picked: { c: C; d: DocRow; text: string }[] = [];
  for (const id of order) {
    const c = byId.get(id)!;
    if ((per.get(c.doc) || 0) >= 2 || seenPages.has(c.k)) continue;
    if (!infos.has(c.doc)) infos.set(c.doc, await docInfo(env, c.doc));
    const d = infos.get(c.doc); if (!d) continue;
    if (kind && d.kind !== kind) continue;
    if (since && (!d.year || d.year < since)) continue;
    const t = await pageText(env, c.doc, c.page); if (!t) continue;
    const text = t.slice(c.s, c.e), sig = text.toLowerCase().replace(/\W/g, '').slice(0, 120);
    if (seenText.has(sig)) continue;
    seenText.add(sig); per.set(c.doc, (per.get(c.doc) || 0) + 1); seenPages.add(c.k);
    picked.push({ c, d, text });
    if (picked.length >= n) break;
  }
  const sents = picked.map(p => sentences(p.text));
  const flat = sents.flat(), sv = flat.length ? await embed(env, flat) : [];
  let o = 0;
  return picked.map((p, i) => {
    const v = sv.slice(o, o + sents[i].length); o += sents[i].length;
    return { chunk: p.c.id, doc: p.c.doc, page: p.c.page, title: short(p.d), src: label(p.d.folder), kind: p.d.kind, year: p.d.year, quote: bestWindow(p.text, v, sents[i], qv), passage: p.text };
  });
}

async function docDetail(env: Env, id: number) {
  const d = await docInfo(env, id); if (!d) return null;
  const [concepts, cites, citedBy] = await Promise.all([
    env.DB.prepare('select c.id, c.name, c.area, dc.hits, dc.best_page from doc_concepts dc join concepts c on c.id=dc.concept where dc.doc=? order by dc.hits desc, c.id').bind(id).all(),
    env.DB.prepare('select d.id, d.title, d.folder, d.year from cites x join docs d on d.id=x.dst where x.src=?').bind(id).all<any>(),
    env.DB.prepare('select d.id, d.title, d.folder, d.year from cites x join docs d on d.id=x.src where x.dst=?').bind(id).all<any>(),
  ]);
  const f = (r: any[]) => r.map(x => ({ id: x.id, title: niceTitle(x.title, x.folder) + (x.year ? ', ' + x.year : '') }));
  return { ...d, title: niceTitle(d.title, d.folder), concepts: concepts.results, cites: f(cites.results), cited_by: f(citedBy.results) };
}

function admin(req: Request, env: Env) {
  const email = (req.headers.get('cf-access-authenticated-user-email') || '').toLowerCase();
  return !!email && (env.ADMIN_EMAILS || "").toLowerCase().split(',').map(s => s.trim()).includes(email);
}

/** Embed up to `limit` passages that have no vector yet */
async function embedBatch(env: Env, limit: number) {
  const rows = (await env.DB.prepare('select c.id,c.doc,c.page,c.s,c.e,d.year,d.kind from chunks c join docs d on d.id=c.doc where c.embedded=0 order by c.doc,c.page limit ?').bind(limit).all<{ id: number; doc: number; page: number; s: number; e: number; year: number | null; kind: string }>()).results;
  if (rows.length) {
    const texts: string[] = [];
    const pages = new Map<number, string>(); // chunks of one page share one D1 read
    for (const r of rows) {
      const k = r.doc * 100000 + r.page;
      if (!pages.has(k)) pages.set(k, (await pageText(env, r.doc, r.page)) || '');
      texts.push(pages.get(k)!.slice(r.s, r.e));
    }
    const vs = await embedSafe(env, texts);
    const good = rows.map((r, j) => ({ r, v: vs[j] })).filter(x => x.v) as { r: typeof rows[0]; v: number[] }[];
    for (let i = 0; i < good.length; i += 500) await env.VEC.upsert(good.slice(i, i + 500).map(x => ({ id: String(x.r.id), values: x.v, metadata: vecMeta(x.r.doc, x.r.year, x.r.kind) })));
    if (good.length) await env.PDFS.put(`vec/part/${String(Date.now()).padStart(15, '0')}_${good[0].r.id}.bin`, packVecs(good.map(x => x.r.id), good.map(x => x.v)));
    const mark = async (ids: number[], v: number) => {
      for (let i = 0; i < ids.length; i += 90) await env.DB.prepare(`update chunks set embedded=${v} where id in (${ids.slice(i, i + 90).map(() => '?').join(',')})`).bind(...ids.slice(i, i + 90)).run();
    };
    await mark(good.map(x => x.r.id), 1);
    await mark(rows.filter((_, j) => !vs[j]).map(r => r.id), 2); // 2 = model refused this text; stays searchable by keyword
  }
  const left = await env.DB.prepare('select count(*) n from chunks where embedded=0').first<{ n: number }>();
  return { done: rows.length, remaining: left?.n ?? 0 };
}

async function packAll(env: Env) {
  const keys: string[] = []; let cursor: string | undefined;
  do { const l = await env.PDFS.list({ prefix: 'vec/part/', cursor }); keys.push(...l.objects.map(o => o.key)); cursor = l.truncated ? l.cursor : undefined; } while (cursor);
  keys.sort();
  const live = new Set<number>();
  for (let last = 0; ;) {
    const r = (await env.DB.prepare('select id from chunks where embedded=1 and id>? order by id limit 50000').bind(last).all<{ id: number }>()).results;
    if (!r.length) break; for (const x of r) live.add(x.id); last = r[r.length - 1].id;
  }
  const at = new Map<number, [Uint8Array, number, number]>();  // id -> [part bytes, row, n]
  const parts: Uint8Array[] = [];
  for (const k of keys) {
    const o = await env.PDFS.get(k); if (!o) continue;
    const b = new Uint8Array(await o.arrayBuffer()), dv = new DataView(b.buffer);
    const n = dv.getUint32(0, true); if (dv.getUint32(4, true) !== DIM) continue;   // an older model's part
    parts.push(b);
    for (let i = 0; i < n; i++) { const id = dv.getUint32(8 + i * 4, true); if (live.has(id)) at.set(id, [b, i, n]); }
  }
  const ids = [...at.keys()].sort((a, b) => a - b), n = ids.length;
  const out = new Uint8Array(8 + n * 8 + n * DIM), dv = new DataView(out.buffer);
  dv.setUint32(0, n, true); dv.setUint32(4, DIM, true);
  ids.forEach((id, i) => {
    const [b, r, m] = at.get(id)!, src = new DataView(b.buffer);
    dv.setUint32(8 + i * 4, id, true); dv.setFloat32(8 + n * 4 + i * 4, src.getFloat32(8 + m * 4 + r * 4, true), true);
    out.set(b.subarray(8 + m * 8 + r * DIM, 8 + m * 8 + (r + 1) * DIM), 8 + n * 8 + i * DIM);
  });
  await env.PDFS.put('vec/all.bin', out);
  return { parts: keys.length, vectors: n, embedded: live.size, missing: live.size - n };
}

async function tagBatch(env: Env, after: number, limit: number) {
  const rows = (await env.DB.prepare('select c.id,c.doc,d.year,d.kind from chunks c join docs d on d.id=c.doc where c.embedded=1 and c.id>? order by c.id limit ?').bind(after, limit).all<{ id: number; doc: number; year: number | null; kind: string }>()).results;
  const meta = new Map(rows.map(r => [String(r.id), r]));
  const got: VectorizeVector[] = [];
  const ids = rows.map(r => String(r.id));
  for (let i = 0; i < ids.length; i += 200) {
    const parts = []; for (let j = i; j < Math.min(i + 200, ids.length); j += 20) parts.push(env.VEC.getByIds(ids.slice(j, j + 20)));
    for (const g of await Promise.all(parts)) got.push(...g);
  }
  for (let i = 0; i < got.length; i += 500)
    await env.VEC.upsert(got.slice(i, i + 500).map(v => { const r = meta.get(v.id)!; return { id: v.id, values: v.values, metadata: vecMeta(r.doc, r.year, r.kind) }; }));
  const last = rows.length ? rows[rows.length - 1].id : after;
  const left = (await env.DB.prepare('select count(*) n from chunks where embedded=1 and id>?').bind(last).first<{ n: number }>())?.n ?? 0;
  let filters: string | undefined;
  if (!left) {
    const probe = await env.DB.prepare("select c.id, c.doc from chunks c where c.embedded=1 order by c.id desc limit 1").first<{ id: number; doc: number }>();
    const v = probe && (await env.VEC.getByIds([String(probe.id)]))[0];
    const res = v ? await env.VEC.query(v.values as number[], { topK: 5, filter: { doc: { $eq: probe!.doc } }, returnMetadata: 'indexed' }) : null;
    const ok = !!res && res.matches.length > 0 && res.matches.every(m => (m.metadata as any)?.doc === probe!.doc);
    if (ok) await setState(env, 'vec_meta', '1');
    filters = ok ? 'on' : 'not yet: Vectorize may still be applying the writes (press again in a minute), or the metadata indexes are missing';
  }
  return { done: rows.length, vectors: got.length, last, remaining: left, filters };
}

async function pdf(req: Request, env: Env, id: number) {
  const range = req.headers.get('range');
  const m = range && /bytes=(\d+)-(\d*)/.exec(range);
  const key = `pdf/${id}.pdf`;
  if (m) {
    const head = await env.PDFS.head(key); if (!head) return new Response('Not found', { status: 404 });
    const start = +m[1], end = m[2] ? Math.min(+m[2], head.size - 1) : head.size - 1;
    const obj = await env.PDFS.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!obj) return new Response('Not found', { status: 404 });
    return new Response(obj.body, { status: 206, headers: { 'content-type': 'application/pdf', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${head.size}`, 'content-length': String(end - start + 1), 'cache-control': 'private, max-age=86400' } });
  }
  const obj = await env.PDFS.get(key); if (!obj) return new Response('Not found', { status: 404 });
  return new Response(obj.body, { headers: { 'content-type': 'application/pdf', 'accept-ranges': 'bytes', 'content-length': String(obj.size), 'cache-control': 'private, max-age=86400' } });
}

// PDFs live only in R2 (pdf/<doc id>.pdf)
async function pdfCheck(env: Env) {
  const have = new Set<number>(); let bytes = 0, cursor: string | undefined;
  do {
    const l = await env.PDFS.list({ prefix: 'pdf/', cursor, limit: 1000 });
    for (const o of l.objects) { const m = /^pdf\/(\d+)\.pdf$/.exec(o.key); if (m) { have.add(+m[1]); bytes += o.size; } }
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  const docs = (await env.DB.prepare('select id, title from docs order by id').all<{ id: number; title: string }>()).results;
  const missing = docs.filter(d => !have.has(d.id));
  return { docs: docs.length, in_r2: docs.length - missing.length, gb: +(bytes / 1e9).toFixed(2), missing: missing.map(d => ({ id: d.id, title: d.title })) };
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const u = new URL(req.url), p = u.pathname, g = (k: string) => u.searchParams.get(k);
    if (p === '/mcp') {
      const who = await verifyAccess(req, env.ACCESS_TEAM, env.ACCESS_AUD).catch((e: any) => ({ reason: String(e?.message || e) }) as { email?: string; reason?: string });
      if (!who.email) return json({ error: 'unauthorized', reason: who.reason }, 401);
      return mcpHandler(env, who.email).fetch(req);
    }
    try {
      if (p === '/api/ask') {
        const q = (g('q') || '').trim(); if (!q) return json([]);
        return json(await ask(env, q, Math.min(+(g('n') || 10), 30), g('kind') || null, g('since') ? +g('since')! : null));
      }
      let m;
      if ((m = /^\/api\/doc\/(\d+)$/.exec(p))) { const d = await docDetail(env, +m[1]); return d ? json(d) : json({ error: 'not found' }, 404); }
      if ((m = /^\/api\/page\/(\d+)\/(\d+)$/.exec(p))) {
        const d = await docInfo(env, +m[1]); const t = await pageText(env, +m[1], +m[2]);
        return d ? json({ doc: +m[1], page: +m[2], pages: d.pages, title: short(d), text: t || '' }) : json({ error: 'not found' }, 404);
      }
      if ((m = /^\/api\/chunk\/(\d+)$/.exec(p))) {
        const c = await env.DB.prepare('select c.doc,c.page,c.s,c.e,d.title,d.folder,d.year from chunks c join docs d on d.id=c.doc where c.id=?').bind(+m[1]).first<any>();
        if (!c) return json({ error: 'not found' }, 404);
        const t = (await pageText(env, c.doc, c.page)) || '';
        return json({ doc: c.doc, page: c.page, title: niceTitle(c.title, c.folder) + (c.year ? ', ' + c.year : ''), text: t.slice(c.s, c.e) });
      }
      if ((m = /^\/api\/concept\/([a-z0-9_]+)$/.exec(p))) {
        const docs = await env.DB.prepare('select d.id, d.title, d.folder, d.year, dc.hits, dc.best_page page from doc_concepts dc join docs d on d.id=dc.doc where dc.concept=? order by dc.hits desc, d.id limit 20').bind(m[1]).all<any>();
        return json(docs.results.map(x => ({ id: x.id, page: x.page, hits: x.hits, title: niceTitle(x.title, x.folder) + (x.year ? ', ' + x.year : '') })));
      }
      if ((m = /^\/pdf\/(\d+)$/.exec(p))) return pdf(req, env, +m[1]);
      if (p === '/api/me') return json({ email: req.headers.get('cf-access-authenticated-user-email'), admin: admin(req, env) });
      if (p === '/api/admin/embed' && req.method === 'POST') {
        if (!admin(req, env)) return json({ error: 'admin only' }, 403);
        return json(await embedBatch(env, Math.min(+(g('limit') || 400), 1000)));
      }
      if (p === '/api/admin/pack' && req.method === 'POST') {
        if (!admin(req, env)) return json({ error: 'admin only' }, 403);
        return json(await packAll(env));
      }
      if (p === '/api/admin/tag' && req.method === 'POST') {
        if (!admin(req, env)) return json({ error: 'admin only' }, 403);
        return json(await tagBatch(env, +(g('after') || 0), Math.min(+(g('limit') || 1000), 2000)));
      }
      if (p === '/api/admin/pdfs') {
        if (!admin(req, env)) return json({ error: 'admin only' }, 403);
        return json(await pdfCheck(env));
      }
      if (p.startsWith('/api/')) return json({ error: 'not found' }, 404);
      return env.ASSETS.fetch(req);
    } catch (e: any) {
      return json({ error: String(e?.message || e) }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
