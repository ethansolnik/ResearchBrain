import { niceTitle } from '../src/titles';
export interface Env {
  DB: D1Database; VEC: VectorizeIndex; PDFS: R2Bucket; AI: Ai; ASSETS: Fetcher; ADMIN_EMAILS: string;
  ACCESS_TEAM: string; ACCESS_AUD: string; SITE_URL: string;
}

// Qwen3-Embedding-0.6B (Qwen, June 2025, Apache-2.0): 1024 dims, instruction-aware
export const MODEL = '@cf/qwen/qwen3-embedding-0.6b';
export const DIM = 1024, PER_CALL = 32;
export const INSTRUCTION = 'Given a question about finance or quantitative research, retrieve passages from research papers and course notes that answer it';
export const STOP = new Set('a an the of in on for to and or is are was were be by with what how why does do which that this from as at it its into than vs versus about can when where who whom whose there their they them these those has have had not but if then so such also more most other some any all each been being will would should could may might our we you your my me he she his her who'.split(' '));

export const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
export const clean = (s: string) => s.replace(/­/g, '').replace(/\s+/g, ' ').trim();
export const SENT = /(?<=[.!?])["”’)]?\s+(?=[A-Z(“"])/;
export const sentences = (t: string) => clean(t).split(SENT).filter(Boolean);

export const sane = (t: string) => ((t as any).toWellFormed ? (t as any).toWellFormed() : t).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g, ' ').slice(0, 2000) || ' ';
export const unit = (v: number[]) => { const n = Math.hypot(...v) || 1; return v.map(x => x / n); };
export type Out = { data: number[][] };
/** Passages (and any text compared with a query): documents, no instruction */
export async function embed(env: Env, text: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < text.length; i += PER_CALL) {
    const r = await env.AI.run(MODEL, { documents: text.slice(i, i + PER_CALL).map(sane) } as any) as unknown as Out;
    if (!r?.data || r.data.length !== Math.min(PER_CALL, text.length - i) || r.data[0].length !== DIM) throw new Error('embedding: unexpected shape');
    for (const v of r.data) out.push(unit(v));
  }
  return out;
}
/** A user's question: query side, with the retrieval instruction */
export async function embedQuery(env: Env, q: string): Promise<number[]> {
  const key = MODEL + '\n' + INSTRUCTION + '\n' + sane(q).trim().replace(/\s+/g, ' ');
  await env.DB.prepare('create table if not exists qcache(k text primary key, v text not null)').run();
  const hit = await env.DB.prepare('select v from qcache where k=?').bind(key).first<{ v: string }>();
  if (hit) {
    const b = Uint8Array.from(atob(hit.v), c => c.charCodeAt(0));
    const v = Array.from(new Float32Array(b.buffer));
    if (v.length === DIM) return v;
  }
  const r = await env.AI.run(MODEL, { queries: [sane(q)], instruction: INSTRUCTION } as any) as unknown as Out;
  if (!r?.data?.[0] || r.data[0].length !== DIM) throw new Error('embedding: unexpected shape');
  const f = new Float32Array(unit(r.data[0]));   // stored and returned as float32, so a fresh and a cached call are identical
  const by = new Uint8Array(f.buffer); let s = '';
  for (let i = 0; i < by.length; i++) s += String.fromCharCode(by[i]);
  await env.DB.prepare('insert or ignore into qcache(k,v) values(?,?)').bind(key, btoa(s)).run();
  const kept = await env.DB.prepare('select v from qcache where k=?').bind(key).first<{ v: string }>();
  const b = Uint8Array.from(atob(kept!.v), c => c.charCodeAt(0));
  return Array.from(new Float32Array(b.buffer));
}
export async function embedSafe(env: Env, text: string[]): Promise<(number[] | null)[]> {
  const out: (number[] | null)[] = [];
  for (let i = 0; i < text.length; i += PER_CALL) {
    const part = text.slice(i, i + PER_CALL);
    try { out.push(...await embed(env, part)); }
    catch {
      for (const t of part) { try { out.push((await embed(env, [t]))[0]); } catch { out.push(null); } }
    }
  }
  return out;
}
export function packVecs(ids: number[], vs: number[][]): Uint8Array {
  const n = ids.length, buf = new ArrayBuffer(8 + n * 8 + n * DIM), dv = new DataView(buf);
  dv.setUint32(0, n, true); dv.setUint32(4, DIM, true);
  const q = new Int8Array(buf, 8 + n * 8);
  ids.forEach((id, i) => {
    const v = vs[i]; let m = 0; for (const x of v) m = Math.max(m, Math.abs(x));
    const sc = m / 127 || 1; dv.setUint32(8 + i * 4, id, true); dv.setFloat32(8 + n * 4 + i * 4, sc, true);
    for (let j = 0; j < DIM; j++) q[i * DIM + j] = Math.round(v[j] / sc);
  });
  return new Uint8Array(buf);
}
export const dot = (a: number[], b: number[]) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

export function ftsQuery(q: string): [string, boolean] {
  if (/"|\bAND\b|\bOR\b|\bNEAR\(/.test(q)) return [q, true];
  const w = (q.toLowerCase().match(/[a-z0-9\-]+/g) || []).filter(x => !STOP.has(x) && x.length > 1);
  return [w.map(x => `"${x}"`).join(' OR '), false];
}

export type DocRow = { id: number; title: string; folder: string; pages: number; year: number | null; venue: string | null; cites: number | null; abstract: string | null; abstract_src: string | null; doi: string | null; kind: string; authors?: string | null; year_first?: number | null };
export async function docInfo(env: Env, id: number) { return env.DB.prepare('select * from docs where id=?').bind(id).first<DocRow>(); }
export async function pageText(env: Env, doc: number, page: number) {
  const r = await env.DB.prepare('select p.text from page_rows r join pages p on p.rowid=r.rid where r.doc=? and r.page=?').bind(doc, page).first<{ text: string }>();
  return r ? r.text : null;   // stored already cleaned, so chunk offsets apply directly
}
export const label = (folder: string) => { const p = folder.split('\\'); return (p[1] || p[0]).slice(0, 45); };
export const short = (d: DocRow) => `${niceTitle(d.title, d.folder).slice(0, 90)}${d.year ? ', ' + d.year : ''}`;


/** Small key/value table for site state */
export async function getState(env: Env, k: string): Promise<string | null> {
  await env.DB.prepare('create table if not exists site_state(k text primary key, v text)').run();
  return (await env.DB.prepare('select v from site_state where k=?').bind(k).first<{ v: string }>())?.v ?? null;
}
export async function setState(env: Env, k: string, v: string) {
  await env.DB.prepare('create table if not exists site_state(k text primary key, v text)').run();
  await env.DB.prepare('insert into site_state(k,v) values(?,?) on conflict(k) do update set v=excluded.v').bind(k, v).run();
}
export const vecMeta = (doc: number, year: number | null, kind: string) => ({ doc, year: year ?? 0, kind });

export const NOT_TEXT = ['boilerplate', 'references', 'contents'];
const cols = new Map<string, Set<string>>();
export async function hasCol(env: Env, table: 'chunks' | 'docs', col: string) {
  if (!cols.has(table)) cols.set(table, new Set((await env.DB.prepare(`pragma table_info(${table})`).all<{ name: string }>()).results.map(c => c.name)));
  return cols.get(table)!.has(col);
}
export const hasRoles = (env: Env) => hasCol(env, 'chunks', 'role');
