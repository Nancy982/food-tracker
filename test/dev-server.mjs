// Serves docs/ with a stand-in for Supabase sign-in, backed by a temporary Postgres. For local testing only.
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
const [psql, pgPort, port] = process.argv.slice(2);
const me = '11111111-1111-4111-8111-111111111111', refreshes = new Set(), accesses = new Set();
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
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
      if (password ? body.password !== 'local-test-only-pass' : !refreshes.delete(body.refresh_token))
        return send(400, { error_code: password ? 'invalid_credentials' : 'refresh_token_not_found' });
      const access = crypto.randomUUID(), refresh = crypto.randomUUID();
      accesses.add(access); refreshes.add(refresh);
      return send(200, { access_token: access, refresh_token: refresh, expires_in: 3600, user: { id: me } });
    }
    const access = req.headers.authorization?.slice(7);
    if (!accesses.has(access)) return send(401, { code: 'PGRST301' });
    if (url.pathname === '/auth/v1/logout') { accesses.delete(access); res.writeHead(204); return res.end(); }
    const fn = /^\/rest\/v1\/rpc\/(sync_entries|sync_recipes)$/.exec(url.pathname)?.[1];
    if (!fn) return send(404, {});
    const quote = (s) => `'${s.replaceAll("'", "''")}'`;
    const { stdout } = await promisify(execFile)(psql, ['-h', '127.0.0.1', '-p', pgPort, '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c',
      `begin; set local role authenticated; set local "request.jwt.claim.sub" = '${me}'; select public.${fn}(${quote(JSON.stringify(body.changes))}, ${Number(body.since)}); commit;`]);
    send(200, JSON.parse(stdout));
  } catch (err) { console.error(err.message); send(err.code === 'ENOENT' ? 404 : 400, {}); }
}).listen(Number(port), '127.0.0.1');
