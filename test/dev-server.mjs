// Serves docs/ with a stand-in for Supabase sign-in, backed by a temporary Postgres. For local testing only.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
const [psql, pgPort, port] = process.argv.slice(2);
const me = '11111111-1111-4111-8111-111111111111', refreshes = new Map(), accesses = new Map();   // token -> sign-in level
const CODE = '123456';   // the only 2-step code this stand-in accepts
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    const sql = async (text) => (await promisify(execFile)(psql, ['-h', '127.0.0.1', '-p', pgPort, '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', text])).stdout;
    const user = async () => ({ id: me, factors: JSON.parse(await sql("select coalesce(jsonb_agg(jsonb_build_object('id', id, 'status', status, 'factor_type', 'totp')), '[]') from auth.mfa_factors")) });
    const sessionFor = async (aal) => { const access = crypto.randomUUID(), refresh = crypto.randomUUID(); accesses.set(access, aal); refreshes.set(refresh, aal); return { access_token: access, refresh_token: refresh, expires_in: 3600, user: await user() }; };
    const level = accesses.get(req.headers.authorization?.slice(7));
    const factor = /^\/auth\/v1\/factors\/([0-9a-f-]{36})(\/challenge|\/verify)?$/.exec(url.pathname);
    if (req.method === 'DELETE' && factor && level) {
      const verified = (await sql(`select status from auth.mfa_factors where id = '${factor[1]}'`)).trim() === 'verified';
      if (verified && level !== 'aal2') return send(422, { error_code: 'insufficient_aal' });
      await sql(`delete from auth.mfa_factors where id = '${factor[1]}'`); return send(200, { id: factor[1] });
    }
    if (req.method === 'GET' && url.pathname === '/auth/v1/user') return level ? send(200, await user()) : send(401, {});
    if (req.method === 'GET') {
      if (url.pathname === '/config.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end('export const SUPABASE_URL = location.origin; export const SUPABASE_KEY = "test";'); }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!/^[\w-]+\.\w+$/.test(name)) return send(404, {});
      const body = await readFile(new URL('../docs/' + name, import.meta.url));
      res.writeHead(200, { 'Content-Type': types[extname(name)], 'Cache-Control': 'no-store' }); return res.end(body);
    }
    let text = ''; for await (const c of req) text += c;
    const body = JSON.parse(text);
    if (url.pathname === '/auth/v1/token') {
      const password = url.searchParams.get('grant_type') === 'password';
      if (password ? body.password !== 'local-test-only-pass' : !refreshes.has(body.refresh_token))
        return send(400, { error_code: password ? 'invalid_credentials' : 'refresh_token_not_found' });
      const aal = password ? 'aal1' : refreshes.get(body.refresh_token);
      refreshes.delete(body.refresh_token);
      return send(200, await sessionFor(aal));
    }
    const access = req.headers.authorization?.slice(7);
    if (!accesses.has(access)) return send(401, { code: 'PGRST301' });
    if (url.pathname === '/auth/v1/logout') { accesses.delete(access); res.writeHead(204); return res.end(); }
    if (url.pathname === '/auth/v1/factors') {
      const id = crypto.randomUUID(); await sql(`insert into auth.mfa_factors values ('${id}', '${me}', 'unverified')`);
      return send(200, { id, type: 'totp', totp: { secret: 'TESTKEY', uri: 'otpauth://totp/Food%20log:test?secret=TESTKEY&issuer=Food%20log' } });
    }
    if (factor?.[2] === '/challenge') return send(200, { id: crypto.randomUUID() });
    if (factor?.[2] === '/verify') {
      if (body.code !== CODE) return send(422, { error_code: 'mfa_verification_failed' });
      await sql(`update auth.mfa_factors set status = 'verified' where id = '${factor[1]}'`);
      for (const map of [accesses, refreshes]) for (const [t, aal] of map) if (aal === 'aal1') map.delete(t);   // like Supabase, ends password-only sign-ins
      return send(200, await sessionFor('aal2'));
    }
    const fn = /^\/rest\/v1\/rpc\/(sync_entries|sync_recipes)$/.exec(url.pathname)?.[1];
    if (!fn) return send(404, {});
    const quote = (s) => `'${s.replaceAll("'", "''")}'`;
    const stdout = await sql(
      `begin; set local role authenticated; set local "request.jwt.claim.sub" = '${me}'; set local "request.jwt.claims" = '{"aal":"${level}"}'; select public.${fn}(${quote(JSON.stringify(body.changes))}, ${Number(body.since)}); commit;`);
    send(200, JSON.parse(stdout));
  } catch (err) { console.error(err.message); send(err.code === 'ENOENT' ? 404 : 400, {}); }
}).listen(Number(port), '127.0.0.1');
