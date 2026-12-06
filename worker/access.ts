/** Checks the Cloudflare Access token on a request (Cf-Access-Jwt-Assertion) */
let certCache: { at: number; team: string; keys: any[] | null } = { at: 0, team: '', keys: null };
async function certs(team: string, refetch = false) {
  const age = Date.now() - certCache.at;
  if (!certCache.keys || certCache.team !== team || age > 3_600_000 || (refetch && age > 60_000)) {
    const r = await fetch(`${team}/cdn-cgi/access/certs`);
    if (!r.ok) throw new Error(`Access certs: HTTP ${r.status}`);
    certCache = { at: Date.now(), team, keys: ((await r.json()) as any).keys };
  }
  return certCache.keys!;
}
const b64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), c => c.charCodeAt(0));
export const teamUrl = (v: string) => {
  let t = String(v || '').trim().toLowerCase().replace(/\/+$/, '');
  if (!t.includes('.')) t += '.cloudflareaccess.com';
  return t.startsWith('https://') ? t : 'https://' + t.replace(/^http:\/\//, '');
};

/** { email } for a valid token issued by `team` for application `aud`, else { reason } */
export async function verifyAccess(req: Request, team: string, aud: string): Promise<{ email?: string; reason?: string }> {
  const token = req.headers.get('cf-access-jwt-assertion') || '';
  if (!token) return { reason: 'no Access token on the request' };
  if (!team || !aud) return { reason: 'ACCESS_TEAM or ACCESS_AUD not configured' };
  const [h, p, s] = token.split('.');
  if (!s) return { reason: 'malformed Access token' };
  let header: any, payload: any;
  try { header = JSON.parse(new TextDecoder().decode(b64url(h))); payload = JSON.parse(new TextDecoder().decode(b64url(p))); }
  catch { return { reason: 'malformed Access token' }; }
  const iss = teamUrl(team);
  if (payload.iss !== iss) return { reason: 'token from another Access team' };
  if (!payload.exp || payload.exp * 1000 < Date.now()) return { reason: 'Access token expired' };
  if (![].concat(payload.aud || []).includes(aud as never)) return { reason: 'token is for another Access application' };
  const jwk = (await certs(iss)).find(k => k.kid === header.kid) || (await certs(iss, true)).find(k => k.kid === header.kid);
  if (!jwk) return { reason: 'token signing key not found' };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) return { reason: 'token signature invalid' };
  return { email: String(payload.email || payload.common_name || 'service token').toLowerCase() };
}
