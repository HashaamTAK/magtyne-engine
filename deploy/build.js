/* magtyne engine · vercel build step
 * pulls the published site bundle out of supabase `site_files` (public read) and writes it to public/.
 * this is the deploy source when no git remote is linked (see DEPLOY.md) · keep it dependency-free.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const URL_ = process.env.SUPABASE_URL || 'https://xwgjmplamqymfrddhrrd.supabase.co';
const KEY = process.env.SUPABASE_KEY || 'sb_publishable_7j8lKXt-GmzfDX-PkfO7Pg_sIGVCr8o';
const OUT = path.join(__dirname, 'public');

(async () => {
  const list = await fetch(`${URL_}/rest/v1/site_files?select=path,encoding,sha256,bytes`, { headers: { apikey: KEY } }).then(r => r.json());
  if (!Array.isArray(list) || list.length === 0) throw new Error('site_files is empty · run scripts/publish-bundle.js first');
  fs.rmSync(OUT, { recursive: true, force: true });
  for (const f of list) {
    const row = await fetch(`${URL_}/rest/v1/site_files?select=content&path=eq.${encodeURIComponent(f.path)}`, { headers: { apikey: KEY, Accept: 'application/vnd.pgrst.object+json' } }).then(r => r.json());
    const buf = f.encoding === 'base64' ? Buffer.from(row.content, 'base64') : Buffer.from(row.content, 'utf8');
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (sha !== f.sha256) throw new Error(`sha mismatch for ${f.path}`);
    const dest = path.join(OUT, f.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    console.log('  ↓', f.path, buf.length, 'bytes');
  }
  console.log(`assembled ${list.length} files into public/`);
})().catch(e => { console.error(e); process.exit(1); });
