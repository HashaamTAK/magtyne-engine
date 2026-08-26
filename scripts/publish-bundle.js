#!/usr/bin/env node
/* magtyne engine · publish the static site bundle (public/) into supabase `site_files`
 * usage: ENGINE_EMAIL=owner@x ENGINE_PASSWORD=... node scripts/publish-bundle.js
 * only owners/admins can write (rls). no dependencies · node 18+ fetch.
 * after publishing, redeploy on vercel (the build fetches this bundle · see DEPLOY.md).
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const cfgSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'config.js'), 'utf8');
const URL_ = /supabaseUrl:\s*'([^']+)'/.exec(cfgSrc)[1];
const KEY = /supabaseKey:\s*'([^']+)'/.exec(cfgSrc)[1];
const EMAIL = process.env.ENGINE_EMAIL;
const PASS = process.env.ENGINE_PASSWORD || (process.env.ENGINE_PASSWORD_FILE ? fs.readFileSync(process.env.ENGINE_PASSWORD_FILE, 'utf8').trim() : '');
if (!EMAIL || !PASS) { console.error('set ENGINE_EMAIL and ENGINE_PASSWORD (or ENGINE_PASSWORD_FILE) for an owner or admin account'); process.exit(2); }
const ROOT = path.join(__dirname, '..', 'public');
const TEXT = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt', '.md']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
(async () => {
  const tok = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASS })
  }).then(r => r.json());
  if (!tok.access_token) { console.error('sign in failed:', tok.error_description || tok.msg || tok); process.exit(1); }
  const files = walk(ROOT);
  let total = 0;
  for (const f of files) {
    const rel = path.relative(ROOT, f).split(path.sep).join('/');
    const buf = fs.readFileSync(f);
    const text = TEXT.has(path.extname(f).toLowerCase());
    const row = {
      path: rel, encoding: text ? 'utf8' : 'base64',
      content: text ? buf.toString('utf8') : buf.toString('base64'),
      sha256: crypto.createHash('sha256').update(buf).digest('hex'), bytes: buf.length
    };
    const r = await fetch(`${URL_}/rest/v1/site_files?on_conflict=path`, {
      method: 'POST',
      headers: { apikey: KEY, Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row)
    });
    if (!r.ok) { console.error('upload failed', rel, r.status, await r.text()); process.exit(1); }
    total += buf.length;
    console.log('  ↑', rel, buf.length, 'bytes');
  }
  // remove stale paths no longer in public/
  const keep = new Set(files.map(f => path.relative(ROOT, f).split(path.sep).join('/')));
  const existing = await fetch(`${URL_}/rest/v1/site_files?select=path`, { headers: { apikey: KEY, Authorization: `Bearer ${tok.access_token}` } }).then(r => r.json());
  for (const row of existing) if (!keep.has(row.path)) {
    await fetch(`${URL_}/rest/v1/site_files?path=eq.${encodeURIComponent(row.path)}`, { method: 'DELETE', headers: { apikey: KEY, Authorization: `Bearer ${tok.access_token}` } });
    console.log('  ×', row.path, '(removed)');
  }
  console.log(`published ${files.length} files · ${(total / 1024).toFixed(0)} kb · now redeploy on vercel`);
})().catch(e => { console.error(e); process.exit(1); });
