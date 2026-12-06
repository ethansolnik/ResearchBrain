import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { Env, embedQuery, ftsQuery, DocRow, getState, STOP, NOT_TEXT, hasRoles, hasCol } from './core';
import { niceTitle } from '../src/titles';
import { renderPage } from './render';

const RRF = 60;                 // reciprocal-rank-fusion constant (Cormack, Clarke & Buettcher 2009)
const VEC_TOPK = 100;           // Vectorize maximum without returned values or metadata
const KW_PAGES = 300;           // keyword candidates (pages) fused with the semantic ones

const INSTRUCTIONS = `QUANTT Research Brain: a private library of quant finance research papers, books and university course notes (full text, page by page).

How to research with it:
1. search: hybrid meaning + keyword search over every passage. Start here. Use filters (docs, year_from/year_to, kind) to narrow; group_by_paper to find which papers matter.
2. keyword_search: exact words, phrases ("..."), prefixes (vol*), NEAR(a b, 10), authors, formula names. Returns the TOTAL number of matching pages, so you can see coverage and page through all of them.
3. read_pages / read_passage: read the surrounding text before quoting or concluding. Search hits are fragments.
4. page_image: the rendered page. Use it for tables, figures, equations, and pages with no extracted text; extracted text can garble maths and tables.
5. get_paper, find_papers, related_papers, concepts, concept, projects, library_info: catalogue, citation links, concept index, QUANTT projects, coverage.

Citing: quote the text verbatim and cite as [doc:page] with the title, e.g. [760:4] Momentum Crashes, 2016. Abstracts are from Semantic Scholar/OpenAlex, not the PDF: say so if you use one. If the library has nothing on a point, say that; do not fill the gap from memory as if it came from the library.`;

type Hit = { id: number; doc: number; page: number; s: number; e: number; role?: string; sr?: number; sim?: number; pr?: number };
type Doc = DocRow & { name: string };

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const fail = (t: string) => ({ content: [{ type: 'text' as const, text: t }], isError: true });
const qs = (n: number) => Array(n).fill('?').join(',');

async function docs(env: Env, ids: number[]): Promise<Map<number, Doc>> {
  const out = new Map<number, Doc>();
  const u = [...new Set(ids)];
  for (let i = 0; i < u.length; i += 90) {
    const r = await env.DB.prepare(`select * from docs where id in (${qs(Math.min(90, u.length - i))})`).bind(...u.slice(i, i + 90)).all<DocRow>();
    for (const d of r.results) out.set(d.id, { ...d, name: niceTitle(d.title, d.folder) });
  }
  return out;
}
const cite = (d: Doc) => `${d.name}${d.year ? ', ' + d.year : ''}`;
const docLine = (d: Doc) => `doc ${d.id} | ${cite(d)}${d.authors ? ' | ' + d.authors : ''} | ${d.kind}${d.venue ? ' | ' + d.venue : ''}${d.cites != null ? ' | cited ' + d.cites : ''} | ${d.pages} pp | ${d.folder.replace(/\\/g, ' / ')}`;

async function pageTexts(env: Env, keys: { doc: number; page: number }[]) {
  const out = new Map<number, string>();
  const ks = [...new Set(keys.map(k => k.doc * 100000 + k.page))];
  for (let i = 0; i < ks.length; i += 45) {   // D1 binds at most 100 parameters per statement
    const part = ks.slice(i, i + 45);
    const r = await env.DB.prepare(`select r.doc*100000+r.page k, p.text from page_rows r join pages p on p.rowid=r.rid where (r.doc, r.page) in (values ${part.map(() => '(?,?)').join(',')})`)
      .bind(...part.flatMap(k => [Math.floor(k / 100000), k % 100000])).all<{ k: number; text: string }>();
    for (const x of r.results) out.set(x.k, x.text);
  }
  return out;
}

async function counts(env: Env) {
  const r = await env.DB.prepare(`select (select count(*) from docs) docs, (select count(*) from docs where kind='paper') papers, (select count(*) from docs where kind='course') courses,
    (select sum(pages) from docs) pdf_pages, (select count(*) from page_rows) text_pages, (select count(*) from chunks) passages,
    (select count(*) from chunks where embedded=1) embedded, (select count(*) from chunks where embedded=0) pending, (select count(*) from chunks where embedded=2) refused,
    (select min(year) from docs) y0, (select max(year) from docs) y1`).first<any>();
  return r!;
}

type F = { docs?: number[]; kind?: 'paper' | 'course'; year_from?: number; year_to?: number; include?: string[] };
function sqlFilter(f: F) {
  const w: string[] = [], b: unknown[] = [];
  if (f.docs?.length) { w.push(`d.id in (${qs(f.docs.length)})`); b.push(...f.docs); }
  if (f.kind) { w.push('d.kind=?'); b.push(f.kind); }
  if (f.year_from) { w.push('d.year>=?'); b.push(f.year_from); }
  if (f.year_to) { w.push('d.year<=?'); b.push(f.year_to); }
  return { where: w.length ? ' and ' + w.join(' and ') : '', bind: b, any: w.length > 0 };
}
function vecFilter(f: F): VectorizeVectorMetadataFilter | undefined {
  const o: any = {};
  if (f.docs?.length) o.doc = f.docs.length === 1 ? { $eq: f.docs[0] } : { $in: f.docs };
  if (f.kind) o.kind = { $eq: f.kind };
  if (f.year_from || f.year_to) o.year = { ...(f.year_from ? { $gte: f.year_from } : {}), ...(f.year_to ? { $lte: f.year_to } : {}) };
  return Object.keys(o).length ? o : undefined;
}

const terms = (q: string) => (q.toLowerCase().match(/[a-z0-9][a-z0-9\-]+/g) || []).filter(w => !STOP.has(w)).map(w => w.replace(/(ing|ed|es|s)$/, ''));
const termHits = (t: string, ts: string[]) => { const l = t.toLowerCase(); let n = 0; for (const w of ts) if (w.length > 1 && l.includes(w)) n++; return n; };

async function hybrid(env: Env, q: string, mode: 'hybrid' | 'semantic' | 'keyword', f: F) {
  const notes: string[] = [];
  const metaReady = (await getState(env, 'vec_meta')) === '1';
  const sf = sqlFilter(f);
  const hits = new Map<number, Hit>();
  const roles = await hasRoles(env), R = roles ? 'role' : "'body'";
  const skip = NOT_TEXT.filter(r => !(f.include || []).includes(r));
  let dropped = 0;
  const allowed = (h: Hit) => { const ok = !skip.includes(h.role || 'body'); if (!ok) dropped++; return ok; };

  if (mode !== 'keyword') {
    const qv = await embedQuery(env, q);
    const filter = vecFilter(f);
    const useFilter = !!filter && metaReady;
    const res = await env.VEC.query(qv, { topK: VEC_TOPK, ...(useFilter ? { filter } : {}) });
    const ids = res.matches.map(m => +m.id), rows: Hit[] = [];
    for (let i = 0; i < ids.length; i += 90) rows.push(...(await env.DB.prepare(`select id,doc,page,s,e,${R} role from chunks where id in (${qs(Math.min(90, ids.length - i))})`).bind(...ids.slice(i, i + 90)).all<Hit>()).results);
    const D = await docs(env, rows.map(r => r.doc));
    const keep = (h: Hit) => { const d = D.get(h.doc); return !!d && allowed(h) && (!f.docs?.length || f.docs.includes(d.id)) && (!f.kind || d.kind === f.kind) && (!f.year_from || (d.year ?? 0) >= f.year_from) && (!f.year_to || (d.year ?? 9999) <= f.year_to); };
    const byId = new Map(rows.filter(keep).map(r => [r.id, r]));
    let r = 0;
    for (const m of res.matches) { const h = byId.get(+m.id); if (h) hits.set(h.id, { ...h, sr: r++, sim: m.score }); }
    notes.push(`meaning: ${VEC_TOPK} nearest passages${useFilter ? ' within the filters' : ''}${filter && !useFilter ? ' across the whole library, then filtered (' + r + ' left; vector filters not enabled yet, so filtered meaning search can miss passages: lean on keyword_search)' : ''}`);
  }
  // keyword: BM25 over page text (FTS5, porter stemming)
  if (mode !== 'semantic') {
    const words = (q.toLowerCase().match(/[a-z0-9\-]+/g) || []).filter(w => !STOP.has(w) && w.length > 1);
    const [fq, strict] = mode === 'keyword' && !/"|\bAND\b|\bOR\b|\bNOT\b|NEAR\(/.test(q) ? [words.map(w => `"${w}"`).join(' AND '), true] : ftsQuery(q);
    if (fq) {
      try {
        const total = await env.DB.prepare(`select count(*) n from pages(?) f join docs d on d.id=f.doc where 1=1${sf.where}`).bind(fq, ...sf.bind).first<{ n: number }>();
        const pg = (await env.DB.prepare(`select f.doc doc, f.page page, f.text text from pages(?) f join docs d on d.id=f.doc where 1=1${sf.where} order by f.rank, f.doc, f.page limit ${KW_PAGES}`).bind(fq, ...sf.bind).all<{ doc: number; page: number; text: string }>()).results;
        const ks = pg.map(p => p.doc * 100000 + p.page);
        const ch = new Map<number, Hit[]>();
        for (let i = 0; i < ks.length; i += 90) {
          const part = ks.slice(i, i + 90);
          for (const c of (await env.DB.prepare(`select id,doc,page,s,e,k,${R} role from chunks where k in (${qs(part.length)})`).bind(...part).all<Hit & { k: number }>()).results) (ch.get(c.k) || ch.set(c.k, []).get(c.k)!).push(c);
        }
        const ts = terms(q);
        pg.forEach((p, rank) => {
          const cs = (ch.get(p.doc * 100000 + p.page) || []).filter(allowed);
          if (!cs.length) return;
          // the passage on this page holding the most query terms (ties: the first)
          let best = cs[0], bn = -1;
          for (const c of cs) { const n = termHits(p.text.slice(c.s, c.e), ts); if (n > bn) { bn = n; best = c; } }
          const h = hits.get(best.id);
          if (h) { if (h.pr === undefined) h.pr = rank; } else hits.set(best.id, { id: best.id, doc: best.doc, page: best.page, s: best.s, e: best.e, role: best.role, pr: rank });
        });
        notes.push(`keyword: ${total?.n ?? 0} matching pages${(total?.n ?? 0) > KW_PAGES ? ` (top ${KW_PAGES} by BM25 used; page through all with keyword_search)` : ''}, query ${fq}${strict ? '' : ' (any term)'}`);
      } catch (e: any) { notes.push(`keyword: query not understood by FTS5 (${String(e?.message || e).slice(0, 120)})`); }
    } else notes.push('keyword: no searchable terms');
  }
  if (!roles) notes.push('passage roles not loaded yet (run tools/sync.py): boilerplate and reference lists are not filtered');
  else if (dropped) notes.push(`left out ${dropped} candidate passages that are ${skip.join(' / ')} (include them with include)`);
  const score = (h: Hit) => (h.sr !== undefined ? 1 / (RRF + h.sr) : 0) + (h.pr !== undefined ? 1 / (RRF + h.pr) : 0);
  return { ranked: [...hits.values()].sort((a, b) => score(b) - score(a) || a.id - b.id).map(h => ({ ...h, score: score(h) })), notes };
}

export function mcpHandler(env: Env, user: string) {
  return createMcpHandler(() => {
    const server = new McpServer({ name: 'quantt-research-brain', title: 'QUANTT Research Brain', version: '1.0.0' }, { instructions: INSTRUCTIONS });
    const RO = { readOnlyHint: true, openWorldHint: false } as const;

    server.registerTool('search', {
      title: 'Search the library',
      description: 'Hybrid search over every passage of every paper, book and course note: meaning (Qwen3 embeddings) fused with keyword BM25 by reciprocal rank. Returns verbatim passages with [doc:page], title, year and why each matched. Filters narrow before ranking.',
      inputSchema: z.object({
        query: z.string().min(2).describe('A question or description in plain language. Exact terms also work.'),
        limit: z.number().int().min(1).max(50).default(10).describe('Passages to return'),
        offset: z.number().int().min(0).max(500).default(0).describe('Skip this many results, to page further'),
        mode: z.enum(['hybrid', 'semantic', 'keyword']).default('hybrid'),
        docs: z.array(z.number().int()).max(50).optional().describe('Only these document ids'),
        kind: z.enum(['paper', 'course']).optional().describe('paper = research papers and books; course = university course notes'),
        year_from: z.number().int().optional(), year_to: z.number().int().optional(),
        per_paper: z.number().int().min(1).max(20).default(3).describe('At most this many passages from one document'),
        group_by_paper: z.boolean().default(false).describe('Rank documents instead of passages (each with its best passages)'),
        include: z.array(z.enum(['references', 'boilerplate', 'contents'])).optional().describe('Also return these passage kinds, left out by default: reference lists, repeated boilerplate (licences, download stamps, running headers), tables of contents'),
      }),
      annotations: RO,
    }, async (a) => {
      const { ranked, notes } = await hybrid(env, a.query, a.mode, a);
      const pages = await pageTexts(env, ranked.slice(0, 600));
      const D = await docs(env, ranked.slice(0, 600).map(h => h.doc));
      const head = `search "${a.query}" (${a.mode})\n${notes.map(n => '- ' + n).join('\n')}`;
      if (a.group_by_paper) {
        const by = new Map<number, typeof ranked>();
        for (const h of ranked) (by.get(h.doc) || by.set(h.doc, []).get(h.doc)!).push(h);
        const order = [...by.entries()].map(([doc, hs]) => ({ doc, hs, s: hs.slice(0, 3).reduce((t, h) => t + h.score, 0) })).sort((x, y) => y.s - x.s || x.doc - y.doc);
        const out = order.slice(a.offset, a.offset + a.limit).map((g, i) => {
          const d = D.get(g.doc); if (!d) return '';
          const pgs = [...new Set(g.hs.map(h => h.page))].slice(0, 12).join(', ');
          const best = g.hs[0], t = pages.get(best.doc * 100000 + best.page) || '';
          return `${a.offset + i + 1}. ${docLine(d)}\n   ${g.hs.length} matching passages, pages ${pgs}\n   best [${d.id}:${best.page}] "${t.slice(best.s, best.e)}"`;
        }).filter(Boolean);
        return text(`${head}\n- ${order.length} documents matched\n\n${out.join('\n\n') || 'No documents matched.'}`);
      }
      const per = new Map<number, number>(), seen = new Set<string>(), picked: (Hit & { score: number })[] = [];
      for (const h of ranked) {
        if ((per.get(h.doc) || 0) >= a.per_paper) continue;
        const t = (pages.get(h.doc * 100000 + h.page) || '').slice(h.s, h.e), sig = t.toLowerCase().replace(/\W/g, '').slice(0, 160);
        if (!t || seen.has(sig)) continue;   // the same passage in two copies of one document
        seen.add(sig); per.set(h.doc, (per.get(h.doc) || 0) + 1); picked.push(h);
        if (picked.length >= a.offset + a.limit) break;
      }
      const out = picked.slice(a.offset).map((h, i) => {
        const d = D.get(h.doc)!, why = [h.sr !== undefined ? `meaning #${h.sr + 1} (cos ${h.sim!.toFixed(3)})` : '', h.pr !== undefined ? `keyword #${h.pr + 1}` : ''].filter(Boolean).join(', ');
        return `${a.offset + i + 1}. [${h.doc}:${h.page}] ${cite(d)} | ${d.kind} | passage ${h.id}${h.role && h.role !== 'body' ? ' | ' + h.role : ''} | ${why}\n"${(pages.get(h.doc * 100000 + h.page) || '').slice(h.s, h.e)}"`;
      });
      return text(`${head}\n- ${ranked.length} candidate passages; showing ${out.length} (at most ${a.per_paper} per document)\n\n${out.join('\n\n') || 'No passages matched. Try other words, mode keyword, or fewer filters.'}`);
    });

    server.registerTool('keyword_search', {
      title: 'Exact keyword search',
      description: 'SQLite FTS5 search over full page text (porter stemming). Supports "exact phrases", prefix*, AND/OR/NOT, NEAR(a b, 10). Plain words are ANDed. Returns the total count of matching pages and a highlighted snippet per page, so every occurrence can be enumerated with offset.',
      inputSchema: z.object({
        query: z.string().min(1),
        docs: z.array(z.number().int()).max(50).optional(), kind: z.enum(['paper', 'course']).optional(),
        year_from: z.number().int().optional(), year_to: z.number().int().optional(),
        order: z.enum(['relevance', 'document']).default('relevance').describe('document = by doc id then page, to walk every occurrence in order'),
        limit: z.number().int().min(1).max(100).default(25), offset: z.number().int().min(0).default(0),
      }),
      annotations: RO,
    }, async (a) => {
      const raw = /"|\bAND\b|\bOR\b|\bNOT\b|NEAR\(|\*/.test(a.query);
      const fq = raw ? a.query : (a.query.match(/[\p{L}\p{N}\-]+/gu) || []).map(w => `"${w}"`).join(' AND ');
      if (!fq) return fail('No searchable terms.');
      const sf = sqlFilter(a);
      try {
        const total = await env.DB.prepare(`select count(*) n, count(distinct f.doc) docs from pages(?) f join docs d on d.id=f.doc where 1=1${sf.where}`).bind(fq, ...sf.bind).first<{ n: number; docs: number }>();
        const rows = (await env.DB.prepare(`select f.rowid rid, f.doc doc, f.page page from pages(?) f join docs d on d.id=f.doc where 1=1${sf.where} order by ${a.order === 'document' ? 'f.doc, f.page' : 'f.rank, f.doc, f.page'} limit ? offset ?`).bind(fq, ...sf.bind, a.limit, a.offset).all<{ rid: number; doc: number; page: number; snip?: string }>()).results;
        if (rows.length) {
          const sn = (await env.DB.prepare(`select rowid rid, snippet(pages, 0, '«', '»', ' … ', 48) snip from pages where pages match ? and rowid in (${qs(rows.length)})`).bind(fq, ...rows.map(r => r.rid)).all<{ rid: number; snip: string }>()).results;
          const m = new Map(sn.map(x => [x.rid, x.snip])); for (const r of rows) r.snip = m.get(r.rid);
        }
        const D = await docs(env, rows.map(r => r.doc));
        const out = rows.map((r, i) => `${a.offset + i + 1}. [${r.doc}:${r.page}] ${D.get(r.doc) ? cite(D.get(r.doc)!) : ''}\n   ${r.snip}`);
        return text(`keyword_search ${fq}\n- ${total?.n ?? 0} matching pages in ${total?.docs ?? 0} documents; showing ${a.offset + 1}-${a.offset + rows.length}\n\n${out.join('\n') || 'No pages matched.'}`);
      } catch (e: any) { return fail(`FTS5 could not parse the query ${fq}: ${String(e?.message || e).slice(0, 200)}`); }
    });

    server.registerTool('read_pages', {
      title: 'Read pages',
      description: 'Full extracted text of one page or a range of pages (up to 10), verbatim. Use it to read context around a search hit before quoting. Pages without extracted text (scans, figures) are flagged: use page_image for those.',
      inputSchema: z.object({ doc: z.number().int(), page: z.number().int().min(1), to_page: z.number().int().min(1).optional() }),
      annotations: RO,
    }, async (a) => {
      const d = (await docs(env, [a.doc])).get(a.doc); if (!d) return fail(`No document ${a.doc}.`);
      const last = Math.min(a.to_page ?? a.page, a.page + 9, d.pages);
      if (a.page > d.pages) return fail(`doc ${a.doc} has ${d.pages} pages.`);
      const ks = []; for (let p = a.page; p <= last; p++) ks.push({ doc: a.doc, page: p });
      const T = await pageTexts(env, ks);
      const body = ks.map(k => `--- [${k.doc}:${k.page}] ---\n${T.get(k.doc * 100000 + k.page) ?? '(no extracted text on this page: use page_image)'}`).join('\n\n');
      return text(`${docLine(d)}\npages ${a.page}-${last} of ${d.pages}${(a.to_page ?? a.page) > last ? ` (stopped at ${last}; ask again from ${last + 1})` : ''}\n\n${body}`);
    });

    server.registerTool('read_passage', {
      title: 'Read a passage in context',
      description: 'One passage by id (as returned by search), with up to 5 neighbouring passages either side from the same document.',
      inputSchema: z.object({ passage: z.number().int(), context: z.number().int().min(0).max(5).default(1) }),
      annotations: RO,
    }, async (a) => {
      const c = await env.DB.prepare('select id,doc from chunks where id=?').bind(a.passage).first<{ id: number; doc: number }>();
      if (!c) return fail(`No passage ${a.passage}.`);
      const R = (await hasRoles(env)) ? 'role' : "'body'";
      const rows = (await env.DB.prepare(`select id,doc,page,s,e,${R} role from chunks where doc=? and id between ? and ? order by id`).bind(c.doc, a.passage - a.context, a.passage + a.context).all<Hit>()).results;
      const T = await pageTexts(env, rows), d = (await docs(env, [c.doc])).get(c.doc)!;
      return text(`${docLine(d)}\n\n` + rows.map(r => `${r.id === a.passage ? '>>' : '  '} passage ${r.id} [${r.doc}:${r.page}]${r.role && r.role !== 'body' ? ' (' + r.role + ')' : ''}\n"${(T.get(r.doc * 100000 + r.page) || '').slice(r.s, r.e)}"`).join('\n\n'));
    });

    server.registerTool('page_image', {
      title: 'See a page',
      description: 'The page rendered as an image (PDFium), exactly as printed: tables, figures, charts, equations, and scanned pages that have no extracted text.',
      inputSchema: z.object({ doc: z.number().int(), page: z.number().int().min(1), size: z.number().int().min(600).max(2000).default(1400).describe('Long side in pixels') }),
      annotations: RO,
    }, async (a) => {
      const d = (await docs(env, [a.doc])).get(a.doc); if (!d) return fail(`No document ${a.doc}.`);
      const head = await env.PDFS.head(`pdf/${a.doc}.pdf`);
      if (!head) return fail(`The PDF of doc ${a.doc} is not uploaded to the site.`);
      if (head.size > 60_000_000) return fail(`The PDF is ${Math.round(head.size / 1e6)} MB, too large to render inside the Worker; read_pages has its text.`);
      const obj = await env.PDFS.get(`pdf/${a.doc}.pdf`);
      const r = await renderPage(await obj!.arrayBuffer(), a.page, a.size);
      let b = ''; for (let i = 0; i < r.png.length; i += 0x8000) b += String.fromCharCode(...r.png.subarray(i, i + 0x8000));
      return { content: [
        { type: 'text' as const, text: `[${a.doc}:${a.page}] ${cite(d)}, page ${a.page} of ${r.pages} (${r.width}x${r.height})` },
        { type: 'image' as const, data: btoa(b), mimeType: 'image/png' },
      ] };
    });

    server.registerTool('get_paper', {
      title: 'Paper details',
      description: 'Everything known about one document: metadata, abstract (labelled with its source), text and embedding coverage, concepts it covers with best page, and which library papers it cites and is cited by.',
      inputSchema: z.object({ doc: z.number().int() }),
      annotations: RO,
    }, async (a) => {
      const d = (await docs(env, [a.doc])).get(a.doc); if (!d) return fail(`No document ${a.doc}.`);
      const [cov, con, out, inn] = await Promise.all([
        env.DB.prepare(`select (select count(*) from page_rows where doc=?1) tp, (select count(*) from chunks where doc=?1) n, (select count(*) from chunks where doc=?1 and embedded=1) e${(await hasRoles(env)) ? ", (select group_concat(role || ' ' || n, ', ') from (select role, count(*) n from chunks where doc=?1 group by role)) roles" : ''}`).bind(a.doc).first<any>(),
        env.DB.prepare('select c.id, c.name, dc.hits, dc.best_page from doc_concepts dc join concepts c on c.id=dc.concept where dc.doc=? order by dc.hits desc, c.id').bind(a.doc).all<any>(),
        env.DB.prepare('select dst id from cites where src=? order by dst').bind(a.doc).all<{ id: number }>(),
        env.DB.prepare('select src id from cites where dst=? order by src').bind(a.doc).all<{ id: number }>(),
      ]);
      const D = await docs(env, [...out.results, ...inn.results].map(x => x.id));
      const list = (r: { id: number }[]) => r.map(x => D.get(x.id)).filter(Boolean).map(x => `  - doc ${x!.id} ${cite(x!)}`).join('\n') || '  (none in the library)';
      return text([
        docLine(d),
        `title in file: ${d.title}`,
        d.year_first && d.year && d.year_first < d.year ? `years: published ${d.year}, first circulated ${d.year_first} (OpenAlex / Semantic Scholar)` : '',
        d.doi ? `doi: ${d.doi}` : '',
        `pdf: ${env.SITE_URL}/pdf/${d.id} | site: ${env.SITE_URL}/#/doc/${d.id}`,
        `coverage: ${cov.tp} of ${d.pages} pages have extracted text; ${cov.n} passages, ${cov.e} embedded${cov.roles ? ' (' + cov.roles + ')' : ''}`,
        (d.abstract || '').replace(/\W/g, '').length > 40 ? `abstract (from ${d.abstract_src}, not the PDF): ${d.abstract}` : 'abstract: none on record',
        `concepts (keyword hits, best page):\n${con.results.map((c: any) => `  - ${c.id} ${c.name}: ${c.hits} hits, p. ${c.best_page}`).join('\n') || '  (none)'}`,
        `cites (in library):\n${list(out.results)}`,
        `cited by (in library):\n${list(inn.results)}`,
      ].filter(Boolean).join('\n'));
    });

    server.registerTool('find_papers', {
      title: 'Browse the catalogue',
      description: 'List documents by title/author-folder/venue words, kind, year range or concept, with total count and paging. Exhaustive listing, not ranked by meaning (use search with group_by_paper for that).',
      inputSchema: z.object({
        text: z.string().optional().describe('Words that must all appear in the title, authors, folder (author or course) or venue'),
        kind: z.enum(['paper', 'course']).optional(), year_from: z.number().int().optional(), year_to: z.number().int().optional(),
        concept: z.string().optional().describe('Concept id (see concepts)'),
        sort: z.enum(['newest_added', 'year', 'year_desc', 'cites', 'title']).default('cites'),
        limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0),
      }),
      annotations: RO,
    }, async (a) => {
      const sf = sqlFilter(a), w = [sf.where], b = [...sf.bind];
      const au = (await hasCol(env, 'docs', 'authors')) ? "||' '||coalesce(d.authors,'')" : '';
      for (const t of (a.text || '').toLowerCase().split(/\s+/).filter(Boolean)) { w.push(` and lower(d.title||' '||d.folder||' '||coalesce(d.venue,'')${au}) like ?`); b.push(`%${t}%`); }
      if (a.concept) { w.push(' and d.id in (select doc from doc_concepts where concept=?)'); b.push(a.concept); }
      const ord = { newest_added: 'd.id desc', year: 'd.year is null, d.year, d.id', year_desc: 'd.year is null, d.year desc, d.id', cites: 'd.cites is null, d.cites desc, d.id', title: 'd.title, d.id' }[a.sort];
      const total = await env.DB.prepare(`select count(*) n from docs d where 1=1${w.join('')}`).bind(...b).first<{ n: number }>();
      const rows = (await env.DB.prepare(`select d.* from docs d where 1=1${w.join('')} order by ${ord} limit ? offset ?`).bind(...b, a.limit, a.offset).all<DocRow>()).results;
      return text(`${total?.n ?? 0} documents; showing ${a.offset + 1}-${a.offset + rows.length}\n` + rows.map(r => docLine({ ...r, name: niceTitle(r.title, r.folder) })).join('\n'));
    });

    server.registerTool('related_papers', {
      title: 'Related papers',
      description: 'Documents close to one document: by meaning (mean of its passage vectors), by citation in either direction, and by shared concepts.',
      inputSchema: z.object({ doc: z.number().int(), limit: z.number().int().min(1).max(50).default(15) }),
      annotations: RO,
    }, async (a) => {
      const d = (await docs(env, [a.doc])).get(a.doc); if (!d) return fail(`No document ${a.doc}.`);
      const ids = (await env.DB.prepare(`select id from chunks where doc=? and embedded=1${(await hasRoles(env)) ? " and role in ('body','front')" : ''} order by id`).bind(a.doc).all<{ id: number }>()).results.map(r => r.id);
      const step = Math.max(1, Math.ceil(ids.length / 100)), sample = ids.filter((_, i) => i % step === 0).map(String);
      const got: VectorizeVector[] = [];
      for (let i = 0; i < sample.length; i += 20) got.push(...await env.VEC.getByIds(sample.slice(i, i + 20)));
      got.sort((x, y) => +x.id - +y.id);   // fixed summation order: the same mean vector every time
      const sim = new Map<number, number>();
      if (got.length) {
        const m = new Array(got[0].values.length).fill(0);
        for (const v of got) for (let j = 0; j < m.length; j++) m[j] += (v.values as number[])[j];
        const n = Math.hypot(...m) || 1;
        const res = await env.VEC.query(m.map(x => x / n), { topK: VEC_TOPK });
        const rows = res.matches.length ? (await env.DB.prepare(`select id,doc from chunks where id in (${qs(res.matches.length)})`).bind(...res.matches.map(x => +x.id)).all<{ id: number; doc: number }>()).results : [];
        const dm = new Map(rows.map(r => [r.id, r.doc]));
        for (const x of res.matches) { const k = dm.get(+x.id); if (k && k !== a.doc && !sim.has(k)) sim.set(k, x.score); }
      }
      const [out, inn, shared] = await Promise.all([
        env.DB.prepare('select dst id from cites where src=? order by dst').bind(a.doc).all<{ id: number }>(),
        env.DB.prepare('select src id from cites where dst=? order by src').bind(a.doc).all<{ id: number }>(),
        env.DB.prepare('select b.doc id, count(*) n from doc_concepts x join doc_concepts b on b.concept=x.concept and b.doc<>x.doc where x.doc=? group by b.doc order by n desc, b.doc limit 30').bind(a.doc).all<{ id: number; n: number }>(),
      ]);
      const D = await docs(env, [...sim.keys(), ...out.results.map(x => x.id), ...inn.results.map(x => x.id), ...shared.results.map(x => x.id)]);
      const L = (id: number, extra: string) => D.get(id) ? `  - doc ${id} ${cite(D.get(id)!)}${extra}` : '';
      return text([
        docLine(d),
        `by meaning (mean of ${got.length} of its ${ids.length} own-text passage vectors; best passage cosine per document):`,
        [...sim.entries()].slice(0, a.limit).map(([k, s]) => L(k, ` (${s.toFixed(3)})`)).join('\n') || '  (no vectors for this document yet)',
        'cites:', out.results.map(x => L(x.id, '')).join('\n') || '  (none in the library)',
        'cited by:', inn.results.map(x => L(x.id, '')).join('\n') || '  (none in the library)',
        'most shared concepts:', shared.results.slice(0, a.limit).map(x => L(x.id, ` (${x.n} shared)`)).join('\n') || '  (none)',
      ].join('\n'));
    });

    server.registerTool('concepts', {
      title: 'Concept index',
      description: 'All concepts in the library\'s concept graph (id, name, area, prerequisites, number of documents).',
      inputSchema: z.object({}),
      annotations: RO,
    }, async () => {
      const r = (await env.DB.prepare('select c.id, c.name, c.area, c.prereqs, (select count(*) from doc_concepts dc where dc.concept=c.id) n from concepts c order by c.area, c.name').all<any>()).results;
      return text(`${r.length} concepts (id | name | area | documents | prerequisites)\n` + r.map(c => `${c.id} | ${c.name} | ${c.area} | ${c.n} | ${(JSON.parse(c.prereqs || '[]') as string[]).join(', ')}`).join('\n'));
    });

    server.registerTool('concept', {
      title: 'Documents on a concept',
      description: 'Documents that cover one concept, ranked by keyword hits, each with its best page.',
      inputSchema: z.object({ id: z.string(), limit: z.number().int().min(1).max(200).default(30), offset: z.number().int().min(0).default(0) }),
      annotations: RO,
    }, async (a) => {
      const c = await env.DB.prepare('select * from concepts where id=?').bind(a.id).first<any>();
      if (!c) return fail(`No concept "${a.id}". The concepts tool lists them.`);
      const total = await env.DB.prepare('select count(*) n from doc_concepts where concept=?').bind(a.id).first<{ n: number }>();
      const r = (await env.DB.prepare('select doc, hits, best_page from doc_concepts where concept=? order by hits desc, doc limit ? offset ?').bind(a.id, a.limit, a.offset).all<any>()).results;
      const D = await docs(env, r.map(x => x.doc));
      return text(`${c.id} ${c.name} (${c.area}); prerequisites ${(JSON.parse(c.prereqs || '[]') as string[]).join(', ') || 'none'}\n${total?.n} documents; showing ${a.offset + 1}-${a.offset + r.length}\n` + r.map(x => `[${x.doc}:${x.best_page}] ${D.get(x.doc) ? cite(D.get(x.doc)!) : ''} (${x.hits} hits)`).join('\n'));
    });

    server.registerTool('projects', {
      title: 'QUANTT projects',
      description: 'QUANTT projects with their concepts and the library sources recorded for each.',
      inputSchema: z.object({ id: z.string().optional() }),
      annotations: RO,
    }, async (a) => {
      const r = await env.ASSETS.fetch(new Request(`${env.SITE_URL}/data/projects.json`));
      if (!r.ok) return fail('projects.json is not in this deploy.');
      const all = await r.json() as any[];
      const ps = a.id ? all.filter(p => p.id === a.id) : all;
      if (!ps.length) return fail(`No project "${a.id}". Ids: ${all.map(p => p.id).join(', ')}`);
      return text(ps.map(p => `${p.id}: ${p.name}${p.repo ? ' (' + p.repo + ')' : ''}\n  concepts: ${(p.concepts || []).join(', ')}\n  sources: ${(p.sources || []).length ? p.sources.map((s: any) => typeof s === 'string' ? s : JSON.stringify(s)).join('; ') : 'none recorded'}`).join('\n'));
    });

    server.registerTool('library_info', {
      title: 'Library coverage',
      description: 'What the library holds right now: counts of documents, pages, passages and embeddings, gaps, year range, and the newest additions.',
      inputSchema: z.object({}),
      annotations: RO,
    }, async () => {
      const c = await counts(env), meta = await getState(env, 'vec_meta');
      const rl = (await hasRoles(env)) ? (await env.DB.prepare('select role, count(*) n from chunks group by role order by n desc, role').all<{ role: string; n: number }>()).results.map(r => `${r.role} ${r.n}`).join(', ') : 'not loaded yet';
      const newest = (await env.DB.prepare('select * from docs order by id desc limit 10').all<DocRow>()).results;
      return text([
        `documents: ${c.docs} (${c.papers} papers and books, ${c.courses} course documents), years ${c.y0}-${c.y1}`,
        `pages: ${c.pdf_pages} in the PDFs, ${c.text_pages} with extracted text (the rest: page_image)`,
        `passages: ${c.passages}; embedded ${c.embedded}, waiting ${c.pending}, refused by the model ${c.refused} (still keyword-searchable)`,
        `passage roles: ${rl} (boilerplate, references and contents are left out of meaning search unless asked for, and out of paper similarity)`,
        `embedding model: Qwen3-Embedding-0.6B (1024-d, cosine) on Workers AI; vector filters (doc/year/kind): ${meta === '1' ? 'on' : 'off (filtered meaning search post-filters the top 100)'}`,
        `signed in as: ${user}`,
        'newest documents:', ...newest.map(d => '  ' + docLine({ ...d, name: niceTitle(d.title, d.folder) })),
      ].join('\n'));
    });

    return server;
  }, { onerror: (e) => console.error('mcp', e) });
}
