import './style.css';
import { niceTitle } from './titles';
// heavy libraries load only on the view that needs them
let PDF: Promise<typeof import('pdfjs-dist')> | null = null;
const pdfLib = () => (PDF ??= Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]).then(([m, w]) => { m.GlobalWorkerOptions.workerSrc = w.default; return m; }));

// helpers
const $ = <T extends HTMLElement = HTMLElement>(s: string, r: { querySelector(s: string): Element | null } = document) => r.querySelector(s) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const get = async <T = any>(p: string, q: Record<string, any> = {}): Promise<T> => {
  const qs = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]));
  const r = await fetch(p + (qs.toString() ? '?' + qs : ''));
  if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as any).error || r.statusText);
  return r.json();
};
const app = $('#app'), drawer = $('#drawer');
const AREAS = ['Other', 'Edge', 'Data', 'Text', 'Statistics', 'Prediction', 'Factors', 'Portfolio', 'Backtest', 'Costs', 'Markets', 'Options', 'Risk', 'Events', 'Validation', 'Implementation'];
const COLORS = ['#c4c8ce', '#295caa', '#c2873f', '#4f8a6b', '#b5544b', '#6c5aa6', '#8a6f55', '#b0638f', '#6d7884', '#a8963e', '#3f8fa6', '#0f2547', '#8e4a52', '#6f8a3c', '#9c7b3a', '#5a4a6e'];
const ORDER = ['Markets', 'Options', 'Events', 'Edge', 'Factors', 'Data', 'Text', 'Statistics', 'Prediction', 'Validation', 'Backtest', 'Portfolio', 'Risk', 'Costs', 'Implementation'];
const col = (a: string) => COLORS[Math.max(0, AREAS.indexOf(a))];
const tint = (hex: string, w: number) => '#' + [1, 3, 5].map(i => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - w) + 255 * w).toString(16).padStart(2, '0')).join('');

type Meta = { n: number; areas: string[]; docs: Record<string, [string, number | null, string, string]>; labels: { id: string; x: number; y: number; content: string; area: string; docs: number }[] };
let META: Promise<Meta> | null = null;

const meta = (): Promise<Meta> => (META ??= fetch('/data/meta.json').then(r => r.json()).then((m: Meta) => { for (const k in m.docs) m.docs[k][0] = niceTitle(m.docs[k][0], m.docs[k][3]); return m; }));
type Concept = { id: string; name: string; area: string; pre: string[] };
let CONCEPTS: Promise<Concept[]> | null = null;
const concepts = (): Promise<Concept[]> => (CONCEPTS ??= fetch('/data/concepts.json').then(r => r.json() as Promise<Concept[]>));

let cleanup: (() => void) | null = null;
function view(tab: string, html = '') {
  cleanup?.(); cleanup = null;
  document.querySelectorAll<HTMLAnchorElement>('nav a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
  app.innerHTML = html;
}

// drawer
function openDrawer(html: string) {
  drawer.hidden = false;
  drawer.innerHTML = `<button class="x" aria-label="Close">×</button>${html}`;
  $('.x', drawer).onclick = closeDrawer;
}
function closeDrawer() { drawer.hidden = true; drawer.innerHTML = ''; }
addEventListener('keydown', e => { if (e.key === 'Escape') { closeDrawer(); $('.pal')?.remove(); } });

async function docDrawer(id: number) {
  openDrawer('<div class="mut">Loading…</div>');
  const d = await get(`/api/doc/${id}`);
  openDrawer(`
    <h2>${esc(d.title)}</h2>
    <div class="small mut">${esc(d.folder)} · ${d.pages} pp${d.year ? ' · ' + d.year : ''}${d.venue ? ' · ' + esc(d.venue) : ''}${d.cites != null ? ' · ' + d.cites + ' citations' : ''}</div>
    <div style="margin:14px 0 4px;display:flex;gap:8px"><a class="btn pri" href="#/read/${d.id}/1">Read</a><a class="btn" href="/space/#q=${encodeURIComponent(d.title)}">Show in space</a>${d.doi ? `<a class="btn" href="${esc(d.doi)}" target="_blank" rel="noopener">DOI</a>` : ''}</div>
    ${d.abstract ? `<div class="lbl">Abstract · ${esc(d.abstract_src)}</div><div class="abs">${esc(d.abstract)}</div>` : ''}
    ${d.concepts.length ? `<div class="lbl">Concepts</div>${d.concepts.map((c: any) => `<a class="chip" href="#/concept/${c.id}"><i style="background:${col(c.area)}"></i>${esc(c.name)}</a>`).join('')}` : ''}
    ${d.cites.length ? `<div class="lbl">Cites</div>${d.cites.map((x: any) => `<div class="row"><a href="javascript:void 0" data-doc="${x.id}">${esc(x.title)}</a></div>`).join('')}` : ''}
    ${d.cited_by.length ? `<div class="lbl">Cited by</div>${d.cited_by.map((x: any) => `<div class="row"><a href="javascript:void 0" data-doc="${x.id}">${esc(x.title)}</a></div>`).join('')}` : ''}`);
  drawer.querySelectorAll<HTMLElement>('[data-doc]').forEach(a => a.onclick = () => docDrawer(+a.dataset.doc!));
}

async function conceptDrawer(k: string) {
  const cs = await concepts(); const c = cs.find(x => x.id === k); if (!c) return;
  openDrawer('<div class="mut">Loading…</div>');
  const docs = await get<any[]>(`/api/concept/${k}`);
  const by = (ids: string[]) => ids.map(i => cs.find(x => x.id === i)).filter(Boolean) as typeof cs;
  const chip = (x: typeof cs[0]) => `<a class="chip" href="#/concept/${x.id}"><i style="background:${col(x.area)}"></i>${esc(x.name)}</a>`;
  openDrawer(`
    <h2>${esc(c.name)}</h2><div class="small mut">${c.area}</div>
    <div style="margin:14px 0 4px"><a class="btn pri" href="#/search?q=${encodeURIComponent(c.name)}">Search passages</a></div>
    ${c.pre.length ? `<div class="lbl">Builds on</div>${by(c.pre).map(chip).join('')}` : ''}
    ${cs.some(x => x.pre.includes(k)) ? `<div class="lbl">Leads to</div>${cs.filter(x => x.pre.includes(k)).map(chip).join('')}` : ''}
    <div class="lbl">Documents</div>${docs.map(d => `<div class="row"><a href="#/read/${d.id}/${d.page}">${esc(d.title)}</a><span class="pg">p.${d.page}</span></div>`).join('') || '<div class="mut">None tagged</div>'}`);
}

// reader
const pdfCache = new Map<number, Promise<any>>();
async function renderPage(el: HTMLElement, doc: number, page: number, quote?: string, q = '') {
  el.innerHTML = '<div class="empty">Loading page…</div>';
  try {
    const pdfjs = await pdfLib();
    if (!pdfCache.has(doc)) pdfCache.set(doc, pdfjs.getDocument({ url: `/pdf/${doc}`, disableAutoFetch: true, rangeChunkSize: 262144 }).promise);
    const pdf = await pdfCache.get(doc)!;
    const p = await pdf.getPage(page);
    const width = Math.min(el.clientWidth - 44, 900);
    const base = p.getViewport({ scale: 1 }); const vp = p.getViewport({ scale: width / base.width });
    const ratio = devicePixelRatio || 1;
    el.innerHTML = '<div class="pagewrap"><div class="pdfpage"><canvas></canvas><div class="textLayer"></div></div></div>';
    const canvas = $<HTMLCanvasElement>('canvas', el), box = $('.pdfpage', el), tl = $('.textLayer', el);
    canvas.width = vp.width * ratio; canvas.height = vp.height * ratio; canvas.style.width = vp.width + 'px'; canvas.style.height = vp.height + 'px';
    box.style.width = vp.width + 'px'; box.style.height = vp.height + 'px';
    tl.style.setProperty('--scale-factor', String(vp.scale)); tl.style.setProperty('--total-scale-factor', String(vp.scale));
    await p.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined } as any).promise;
    const layer = new pdfjs.TextLayer({ textContentSource: p.streamTextContent(), container: tl, viewport: vp });
    await layer.render();
    if (quote) highlight(tl, quote, el, q);
  } catch {
    // no PDF on file: show the verbatim page text instead
    const t = await get(`/api/page/${doc}/${page}`);
    const raw: string = t.text || ''; let h = markTerms(raw, q);
    if (quote) {
      const qq = quote.replace(/ …$/, ''), i = raw.indexOf(qq.slice(0, 60));
      if (i >= 0) h = markTerms(raw.slice(0, i), q) + '<mark>' + markTerms(raw.slice(i, i + qq.length), q) + '</mark>' + markTerms(raw.slice(i + qq.length), q);
    }
    el.innerHTML = `<div class="textpage">${h || '<span class="mut">Empty page</span>'}</div>`;
    $('mark', el)?.scrollIntoView({ block: 'center' });
  }
}
/** Query terms as stems ("crashes" -> "crash"), for marking the words a search matched */
const STOPW = new Set('a an the of in on for to and or is are was were be by with what how why does do which that this from as at it its into than vs versus about can when where who whom whose there their they them these those has have had not but if then so such also more most other some any all each been being will would should could may might our we you your my me he she his her who'.split(' '));
function stems(q: string) {
  return [...new Set((q.toLowerCase().match(/[a-z0-9][a-z0-9\-]*/g) || []).filter(w => !STOPW.has(w) && w.length > 1)
    .map(w => w.length > 4 ? w.replace(/(ations?|ings?|ies|es|ed|s)$/, '') : w))];
}
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Escaped text with every word that starts with a query stem wrapped in <b class="t"> */
function markTerms(text: string, q: string) {
  const st = stems(q); if (!st.length) return esc(text);
  const re = new RegExp(`\\b(?:${st.map(reEsc).join('|')})[\\p{L}\\p{N}\\-]*`, 'giu');
  let out = '', last = 0;
  for (const m of text.matchAll(re)) { out += esc(text.slice(last, m.index)) + `<b class="t">${esc(m[0])}</b>`; last = m.index! + m[0].length; }
  return out + esc(text.slice(last));
}

function highlight(tl: HTMLElement, quote: string, scroller: HTMLElement, q = '') {
  const spans = [...tl.querySelectorAll<HTMLElement>('span')].filter(s => !s.children.length);
  let all = ''; const owner: [number, number][] = [];   // normalised char -> [span, raw char index]
  spans.forEach((s, i) => { const t = (s.textContent || '').toLowerCase(); for (let j = 0; j < t.length; j++) if (/[a-z0-9]/.test(t[j])) { all += t[j]; owner.push([i, j]); } });
  const qn = quote.replace(/ …$/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  let at = -1, len = 0;
  for (const L of [qn.length, 160, 80, 40]) { at = all.indexOf(qn.slice(0, L)); if (at >= 0) { len = Math.min(qn.length, all.length - at); break; } }
  if (at < 0) return;
  const range = new Map<number, [number, number]>();   // span -> [first raw char, last raw char]
  for (let j = at; j < at + len; j++) { const [i, c] = owner[j]; const r = range.get(i); range.set(i, r ? [r[0], c] : [c, c]); }
  const st = stems(q), re = st.length ? new RegExp(`\\b(?:${st.map(reEsc).join('|')})[\\p{L}\\p{N}\\-]*`, 'giu') : null;
  range.forEach(([a, b], i) => {
    const s = spans[i], t = s.textContent || '';
    const mid = t.slice(a, b + 1);
    const inner = re ? mid.replace(re, w => `\u0000${w}\u0001`) : mid;
    s.innerHTML = esc(t.slice(0, a)) + '<span class="mark">' + esc(inner).replace(/\u0000/g, '<span class="term">').replace(/\u0001/g, '</span>') + '</span>' + esc(t.slice(b + 1));
  });
  const first = spans[Math.min(...range.keys())];
  first && setTimeout(() => first.scrollIntoView({ block: 'center', behavior: 'smooth' }), 30);
  void scroller;
}

function readerPane(el: HTMLElement, doc: number, page: number, quote?: string, q = '') {
  const m = meta();
  const draw = async () => {
    const md = await m; const d = md.docs[doc];
    el.innerHTML = `<div class="pager"><span class="t"><a href="javascript:void 0" class="docl">${esc(d?.[0] || 'Document ' + doc)}</a></span><span class="mut small">p.${page}</span>
      <span style="margin-left:auto;display:flex;gap:6px"><button data-d="-1">‹</button><button data-d="1">›</button></span></div><div class="pbody"></div>`;
    $('.docl', el).onclick = () => docDrawer(doc);
    el.querySelectorAll<HTMLButtonElement>('[data-d]').forEach(b => b.onclick = () => { page = Math.max(1, page + +b.dataset.d!); quote = undefined; draw(); });
    renderPage($('.pbody', el), doc, page, quote, q);
  };
  draw();
}

// search
async function search(q: string, kind = '', since = '') {
  if (!q) {
    const [md, cs] = await Promise.all([meta(), concepts()]);
    view('search', `<div class="hero"><h1>Research Brain</h1><p>${Object.keys(md.docs).length} documents · ${md.n.toLocaleString()} passages</p>
      <form class="qbox"><input name="q" autocomplete="off" placeholder="Search the library" autofocus><button class="go">Search</button></form>
      <div class="homegrid">${ORDER.map(a => `<div><b>${a}</b>${(cs.filter(c => c.area === a).slice(0, 3).map(c => `<a href="#/concept/${c.id}">${esc(c.name)}</a>`).join('<br>'))}</div>`).join('')}</div></div>`);
    $('form', app).onsubmit = e => { e.preventDefault(); go(`#/search?q=${encodeURIComponent($<HTMLInputElement>('input', app).value)}`); };
    $<HTMLInputElement>('input', app).focus();
    return;
  }
  view('search', `<div class="split"><section class="results"><div class="rhead">
      <form class="qbox"><input name="q" autocomplete="off" value="${esc(q)}"><button class="go">Search</button></form>
      <div class="filters"><div class="seg" id="kind">${[['', 'All'], ['paper', 'Papers'], ['course', 'Courses']].map(([v, l]) => `<button data-v="${v}" class="${v === kind ? 'on' : ''}">${l}</button>`).join('')}</div>
      <span class="mut">Since</span><input class="field" id="since" size="4" value="${esc(since)}" placeholder="year" style="width:70px;padding:4px 8px"></div></div>
      <div id="hits"><div class="hit mut">Searching…</div></div></section><section class="reader" id="rd"><div class="empty">Select a passage</div></section></div>`);
  const nav = (k = kind, s = since, qq = q) => go(`#/search?${new URLSearchParams({ q: qq, ...(k ? { k } : {}), ...(s ? { since: s } : {}) })}`);
  $('form', app).onsubmit = e => { e.preventDefault(); nav(kind, since, $<HTMLInputElement>('input', app).value); };
  app.querySelectorAll<HTMLButtonElement>('#kind button').forEach(b => b.onclick = () => nav(b.dataset.v!));
  $<HTMLInputElement>('#since').onchange = e => nav(kind, (e.target as HTMLInputElement).value);
  let hits: any[] = [];
  try { hits = await get('/api/ask', { q, n: 12, kind, since }); }
  catch (e: any) { $('#hits').innerHTML = `<div class="hit mut">${esc(e.message)}</div>`; return; }
  const box = $('#hits');
  box.innerHTML = hits.map((h, i) => `<div class="hit" data-i="${i}"><div class="ref"><b>${esc(h.title)}</b><span>p.${h.page}</span><span>${esc(h.src)}</span></div><div class="q">${markTerms(h.quote, q)}</div></div>`).join('') || '<div class="hit mut">No match</div>';
  const pick = (i: number) => {
    box.querySelectorAll('.hit').forEach(x => x.classList.toggle('on', +(x as HTMLElement).dataset.i! === i));
    readerPane($('#rd'), hits[i].doc, hits[i].page, hits[i].quote, q);
  };
  box.querySelectorAll<HTMLElement>('.hit[data-i]').forEach(x => x.onclick = () => pick(+x.dataset.i!));
  if (hits.length) pick(0);
  if (hits.length) {
    const x = await fetch('/data/explorer.json').then(r => r.json()).catch(() => null);
    if (!x?.drel || !document.body.contains(box)) return;
    const got = new Set(hits.map(h => h.doc)), score = new Map<number, [number, number]>();
    for (const [a, b, w] of x.drel as [number, number, number][]) {
      for (const [h, o] of [[a, b], [b, a]]) if (got.has(h) && !got.has(o)) { const v = score.get(o) || [0, 0]; score.set(o, [v[0] + w, v[1] + 1]); }
    }
    const top = [...score].sort((p, q2) => q2[1][0] - p[1][0] || p[0] - q2[0]).slice(0, 6);
    if (!top.length) return;
    box.insertAdjacentHTML('beforeend', `<div class="lbl" style="margin:18px 16px 4px">Related by meaning or shared references</div>${top.map(([d, [w, n]]) => {
      const i = x.docs[d]; return i ? `<div class="hit"><div class="ref"><a href="javascript:void 0" data-doc="${d}"><b>${esc(niceTitle(i[0], i[4]))}</b></a><span>${i[1] || ''}</span><span>linked to ${n} result${n > 1 ? 's' : ''}</span></div></div>` : '';
    }).join('')}`);
    box.querySelectorAll<HTMLElement>('[data-doc]').forEach(a => a.onclick = e => { e.stopPropagation(); docDrawer(+a.dataset.doc!); });
  }
}

// map
async function map() {
  view('map', `<div class="stage" id="ev"></div>
    <div class="float tl"><form class="qbox" style="box-shadow:none;border-radius:9px;padding:2px 2px 2px 10px"><input placeholder="Find passages on the map" style="font-size:14px;padding:6px 0"><button class="go" style="padding:6px 11px">Find</button></form><div id="found" class="small mut" style="margin-top:6px"></div></div>
    <div class="float bl"><div class="legend" id="lg"></div></div>`);
  const [md, { EmbeddingView }, buf] = await Promise.all([meta(), import('embedding-atlas'), fetch('/data/map.bin').then(r => r.arrayBuffer())]); const N = md.n;
  const x = new Float32Array(buf, 0, N), y = new Float32Array(buf, 4 * N, N);
  const cat0 = new Uint8Array(buf, 8 * N, N);
  const doc = new Uint16Array(buf.slice(9 * N, 11 * N)), page = new Uint16Array(buf.slice(11 * N, 13 * N));
  const ids = new Uint32Array(buf.slice(13 * N, 17 * N)), at = new Map<number, number>(); ids.forEach((id, i) => at.set(id, i));
  const hidden = new Set<number>();
  const el = $('#ev');
  // spatial grid for nearest-point lookup
  const xs = [Math.min(...x), Math.max(...x)], ys = [Math.min(...y), Math.max(...y)], G = 160;
  const cell = (a: number, lo: number, hi: number) => Math.max(0, Math.min(G - 1, Math.floor((a - lo) / (hi - lo) * G)));
  const grid = new Map<number, number[]>();
  for (let i = 0; i < N; i++) { const k = cell(x[i], xs[0], xs[1]) * G + cell(y[i], ys[0], ys[1]); (grid.get(k) || grid.set(k, []).get(k)!).push(i); }
  const point = (i: number) => ({ x: x[i], y: y[i], category: cat0[i], identifier: i, text: '' });
  const cache = new Map<number, any>();
  const chunk = (id: number) => (cache.has(id) ? Promise.resolve(cache.get(id)) : get(`/api/chunk/${id}`).then(r => (cache.set(id, r), r)));
  let cat = new Uint8Array(cat0);
  // concept labels drawn as an HTML overlay: greedy placement by passage count, no overlaps
  const labs = [...md.labels].sort((a, b) => b.docs - a.docs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const LabelLayer = class { el: HTMLDivElement; constructor(target: HTMLDivElement, props: any) { this.el = target; this.el.className = 'maplabels'; this.update(props); }
    update(props: any) {
      const { proxy } = props; const placed: number[][] = []; let html = '';
      for (const l of labs) {
        const p = proxy.location(l.x, l.y); const w = l.content.length * 6.6 + 12, h = 20;
        const r = [p.x - w / 2, p.y - h / 2, p.x + w / 2, p.y + h / 2];
        if (r[0] < 0 || r[1] < 0 || r[2] > proxy.width || r[3] > proxy.height) continue;
        if (placed.some(q => r[0] < q[2] && r[2] > q[0] && r[1] < q[3] && r[3] > q[1])) continue;
        placed.push(r); html += `<span style="left:${p.x}px;top:${p.y}px">${esc(l.content)}</span>`;
      }
      this.el.innerHTML = html;
    }
    destroy() {} };
  const ev = new EmbeddingView(el, {
    data: { x: new Float32Array(x), y: new Float32Array(y), category: cat },
    categoryColors: COLORS, width: el.clientWidth, height: el.clientHeight, pixelRatio: devicePixelRatio,
    config: { colorScheme: 'light', mode: 'points', pointSize: 2.2, autoLabelEnabled: false, downsampleMaxPoints: null },
    theme: { fontFamily: getComputedStyle(document.body).fontFamily, clusterLabelColor: '#1d2633', clusterLabelOutlineColor: 'rgba(255,255,255,0.92)', clusterLabelOpacity: 0.95, statusBar: false, statusBarTextColor: '#8a9099', statusBarBackgroundColor: '#ffffff', brandingLink: null } as any,
    querySelection: async (qx, qy, unit) => {
      const r = unit * 8; let best = -1, bd = r * r;
      const cx = cell(qx, xs[0], xs[1]), cy = cell(qy, ys[0], ys[1]);
      for (let a = cx - 1; a <= cx + 1; a++) for (let b = cy - 1; b <= cy + 1; b++) for (const i of grid.get(a * G + b) || []) {
        if (hidden.has(cat[i])) continue;
        const d = (x[i] - qx) ** 2 + (y[i] - qy) ** 2; if (d < bd) { bd = d; best = i; }
      }
      return best < 0 ? null : point(best);
    },
    customOverlay: { class: LabelLayer, props: {} } as any,
    customTooltip: {
      class: class { el: HTMLDivElement; constructor(target: HTMLDivElement, props: any) { this.el = target; this.update(props); }
        update(props: any) { const i = Number(props.tooltip.identifier); const d = md.docs[doc[i]];
          this.el.innerHTML = `<div class="float tip" style="position:static;padding:10px 12px"><b>${esc(d?.[0])} · p.${page[i]}</b><div class="mut">…</div></div>`;
          chunk(ids[i]).then(c => { const t = this.el.querySelector('.tip div'); if (t) { t.textContent = c.text.slice(0, 300) + (c.text.length > 300 ? ' …' : ''); t.classList.remove('mut'); } }); }
        destroy() {} },
    } as any,
    onSelection: sel => { if (sel?.length) { const i = Number(sel[0].identifier); passageDrawer(ids[i], doc[i], page[i]); } },
  });
  const ro = new ResizeObserver(() => ev.update({ width: el.clientWidth, height: el.clientHeight })); ro.observe(el);
  cleanup = () => { ro.disconnect(); ev.destroy(); };
  // legend toggles fade an area to the background colour
  const present = [...new Set(cat0)].sort((a, b) => a - b);
  const lg = $('#lg');
  lg.innerHTML = [...present].sort((a, b) => (ORDER.indexOf(AREAS[a]) + 1 || 99) - (ORDER.indexOf(AREAS[b]) + 1 || 99)).map(i => `<span data-i="${i}"><i style="background:${COLORS[i]}"></i>${AREAS[i]}</span>`).join('');
  lg.querySelectorAll<HTMLElement>('span').forEach(s => s.onclick = () => {
    const i = +s.dataset.i!; hidden.has(i) ? hidden.delete(i) : hidden.add(i); s.classList.toggle('off');
    const colors = COLORS.map((c, j) => (hidden.has(j) ? '#eef0f2' : c)); ev.update({ categoryColors: colors });
  });
  // search: highlight hits as a selection
  $('form', app).onsubmit = async e => {
    e.preventDefault(); const q = $<HTMLInputElement>('input', app).value.trim(); if (!q) return;
    $('#found').textContent = 'Searching…';
    const hits = await get<any[]>('/api/ask', { q, n: 20 });
    const on = hits.filter(h => at.has(h.chunk)); ev.update({ selection: on.map(h => point(at.get(h.chunk)!)) });
    $('#found').innerHTML = on.length ? `${on.length} passages highlighted · <a href="#/search?q=${encodeURIComponent(q)}">open results</a>` : 'No match';
  };
}
async function passageDrawer(id: number, d: number, p: number) {
  const md = await meta(); const c = await get(`/api/chunk/${id}`);
  openDrawer(`<h2>${esc(md.docs[d]?.[0])}</h2><div class="small mut">p.${p} · ${esc(md.docs[d]?.[3])}</div>
    <div class="abs" style="margin-top:14px">“${esc(c.text)}”</div>
    <div style="margin-top:16px;display:flex;gap:8px"><a class="btn pri" href="#/read/${d}/${p}?q=${encodeURIComponent(c.text.slice(0, 200))}">Open page</a><button class="btn" id="dd">Document</button></div>`);
  $('#dd', drawer).onclick = () => docDrawer(d);
}


// concepts / projects
async function conceptsView(focusId?: string) {
  const cs = await concepts();
  const areas = ORDER.filter(a => cs.some(c => c.area === a));
  view('concepts', `<div class="page"><div class="areas">${areas.map(a => `<div class="area"><h3><i style="background:${col(a)}"></i>${a}</h3>${cs.filter(c => c.area === a).map(c => `<a href="#/concept/${c.id}">${esc(c.name)}</a>`).join('')}</div>`).join('')}</div></div>`);
  if (focusId) conceptDrawer(focusId);
}
async function projectsView() {
  const [ps, cs] = await Promise.all([fetch('/data/projects.json').then(r => r.json()), concepts()]);
  view('projects', `<div class="page">${ps.map((p: any) => `<div class="proj"><div><h3>${esc(p.name)}</h3><div class="small mut">${esc(p.repo)}${p.sources.length ? ' · ' + p.sources.length + ' sources' : ''}</div></div>
    <div><div class="cl">${p.concepts.map((k: string) => { const c = cs.find(x => x.id === k)!; return `<a href="#/concept/${k}">${esc(c.name)}</a>`; }).join(' · ')}</div>
    ${p.sources.length ? `<div class="lbl">Sources used</div>${p.sources.map((s: string) => { const m = /^\[(\d+):(\d+)\]\s*(.*)$/.exec(s); return m ? `<div class="row"><a href="#/read/${m[1]}/${m[2]}">${esc(m[3])}</a></div>` : `<div class="row">${esc(s)}</div>`; }).join('')}` : ''}</div></div>`).join('')}</div>`);
}

function readView(doc: number, page: number, quote?: string) {
  view('', '<div class="reader" id="rd" style="height:100%"></div>');
  readerPane($('#rd'), doc, page, quote);
}

// command palette
async function palette() {
  if ($('.pal')) return;
  const [md, cs] = await Promise.all([meta(), concepts()]);
  const items = [...cs.map(c => ({ k: 'Concept', t: c.name, h: `#/concept/${c.id}` })), ...Object.entries(md.docs).map(([id, d]) => ({ k: d[2] === 'course' ? 'Course' : 'Paper', t: d[0] + (d[1] ? ', ' + d[1] : ''), h: `#/read/${id}/1` }))];
  const p = document.createElement('div'); p.className = 'pal';
  p.innerHTML = '<div class="box"><input placeholder="Ask, or jump to a concept or paper"><div class="list"></div></div>';
  document.body.appendChild(p);
  const inp = $<HTMLInputElement>('input', p), list = $('.list', p); let sel = 0, cur: { k: string; t: string; h: string }[] = [];
  const draw = () => {
    const t = inp.value.trim().toLowerCase();
    cur = [...(t ? [{ k: 'Search', t: inp.value.trim(), h: `#/search?q=${encodeURIComponent(inp.value.trim())}` }] : []), ...items.filter(i => !t || i.t.toLowerCase().includes(t)).slice(0, 9)];
    sel = Math.min(sel, cur.length - 1);
    list.innerHTML = cur.map((c, i) => `<div class="it ${i === sel ? 'on' : ''}" data-i="${i}"><span class="k">${c.k}</span>${esc(c.t)}</div>`).join('');
    list.querySelectorAll<HTMLElement>('.it').forEach(x => x.onclick = () => { go(cur[+x.dataset.i!].h); p.remove(); });
  };
  inp.oninput = () => { sel = 0; draw(); };
  inp.onkeydown = e => {
    if (e.key === 'ArrowDown') { sel = Math.min(cur.length - 1, sel + 1); draw(); e.preventDefault(); }
    if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); draw(); e.preventDefault(); }
    if (e.key === 'Enter' && cur[sel]) { go(cur[sel].h); p.remove(); }
  };
  p.onclick = e => { if (e.target === p) p.remove(); };
  draw(); inp.focus();
}
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); } });

// router
// admin: fill the vector index after a data load
async function adminView() {
  const me = await get<any>('/api/me');
  view('', `<div class="page"><h2>Admin</h2><div class="small mut">${esc(me.email || '')}</div>
    ${me.admin ? '<p><button class="btn pri" id="emb">Embed new passages</button> <button class="btn" id="pack">Pack vectors for offline builds</button> <button class="btn" id="tag">Turn on vector filters</button> <button class="btn" id="pdfs">Check PDFs</button></p><div id="es" class="small"></div>' : '<p class="mut">Not an admin.</p>'}</div>`);
  if (!me.admin) return;
  $('#emb').onclick = async () => {
    const b = $<HTMLButtonElement>('#emb'), st = $('#es'); b.disabled = true; let total = 0;
    let fails = 0;
    for (;;) {
      const r = await fetch('/api/admin/embed?limit=150', { method: 'POST' }).catch(() => null);
      if (!r || !r.ok) {
        const msg = r ? `${r.status} ${await r.text()}` : 'network error';
        if (++fails > 8) { st.textContent = `Stopped after ${fails} failures: ${msg}`; break; }
        st.textContent = `${total} embedded · retrying (${msg})`;
        await new Promise(res => setTimeout(res, 2000 * fails));
        continue;
      }
      fails = 0;
      const j = await r.json(); total += j.done; st.textContent = `${total} embedded, ${j.remaining} left`;
      if (!j.remaining) { st.textContent += ' · done'; break; }
    }
    b.disabled = false;
  };
  $('#tag').onclick = async () => {
    const b = $<HTMLButtonElement>('#tag'), st = $('#es'); b.disabled = true; let after = 0, total = 0, fails = 0;
    for (;;) {
      const r = await fetch(`/api/admin/tag?after=${after}&limit=1000`, { method: 'POST' }).catch(() => null);
      if (!r || !r.ok) {
        const msg = r ? `${r.status} ${await r.text()}` : 'network error';
        if (++fails > 8) { st.textContent = `Stopped after ${fails} failures: ${msg}`; break; }
        st.textContent = `${total} tagged · retrying (${msg})`; await new Promise(res => setTimeout(res, 2000 * fails)); continue;
      }
      fails = 0; const j = await r.json(); total += j.vectors; after = j.last;
      st.textContent = `${total} vectors tagged, ${j.remaining} left`;
      if (!j.remaining) { st.textContent += ` · vector filters: ${j.filters}`; break; }
    }
    b.disabled = false;
  };
  $('#pdfs').onclick = async () => {
    const st = $('#es'); st.textContent = 'Listing R2…';
    const j = await get<any>('/api/admin/pdfs').catch(() => null);
    st.innerHTML = j ? `${j.in_r2} of ${j.docs} papers have their PDF in R2 (${j.gb} GB)` + (j.missing.length ? '<br>Missing: ' + j.missing.map((d: any) => `${d.id} ${esc(d.title)}`).join('<br>') : '') : 'Check failed';
  };
  $('#pack').onclick = async () => {
    const st = $('#es'); st.textContent = 'Packing…';
    const r = await fetch('/api/admin/pack', { method: 'POST' }).catch(() => null);
    const j = r && r.ok ? await r.json() : null;
    st.textContent = j ? `${j.vectors} vectors packed into vec/all.bin (${j.missing} embedded passages without a stored vector)` : `Pack failed: ${r ? r.status : 'network error'}`;
  };
}

function go(h: string) { if (location.hash === h) route(); else location.hash = h; }
function route() {
  const h = location.hash.slice(1) || '/';
  const [path, qs] = h.split('?'); const q = new URLSearchParams(qs || ''); const parts = path.split('/').filter(Boolean);
  if (parts[0] !== 'concept') closeDrawer();
  switch (parts[0]) {
    case undefined: return search('');
    case 'search': return search(q.get('q') || '', q.get('k') || '', q.get('since') || '');
    case 'map': return map();
    case 'graph': location.replace('/space/'); return;   // the old 3D concept graph; the Space view replaced it
    case 'concepts': return conceptsView();
    case 'concept': return document.querySelector('.areas') ? conceptDrawer(parts[1]) : conceptsView(parts[1]);
    case 'projects': return projectsView();
    case 'admin': return adminView();
    case 'read': return readView(+parts[1], +parts[2] || 1, q.get('q') || undefined);
    default: return search('');
  }
}
addEventListener('hashchange', route);
route();
