/* magtyne engine · vercel build step (used only when the vercel project is NOT git-linked)
 * source of truth is the git repo: clone it and copy public/ into place.
 * fallback: the supabase `site_files` bundle (see scripts/publish-bundle.js) when SITE_REPO is empty.
 * keep it dependency-free.
 */
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execSync } = require('child_process');
const OUT = path.join(__dirname, 'public');
const REPO = process.env.SITE_REPO === undefined ? 'https://github.com/HashaamTAK/magtyne-engine.git' : process.env.SITE_REPO;
const BRANCH = process.env.SITE_BRANCH || 'main';
const URL_ = process.env.SUPABASE_URL || 'https://xwgjmplamqymfrddhrrd.supabase.co';
const KEY = process.env.SUPABASE_KEY || 'sb_publishable_7j8lKXt-GmzfDX-PkfO7Pg_sIGVCr8o';

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dest, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}

async function fromGit() {
  const tmp = path.join(__dirname, '.src');
  fs.rmSync(tmp, { recursive: true, force: true });
  execSync(`git clone --depth 1 --branch ${BRANCH} ${REPO} "${tmp}"`, { stdio: 'inherit' });
  const sha = execSync('git rev-parse --short HEAD', { cwd: tmp }).toString().trim();
  fs.rmSync(OUT, { recursive: true, force: true });
  copyDir(path.join(tmp, 'public'), OUT);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`assembled public/ from ${REPO}@${BRANCH} (${sha})`);
}

async function fromSupabase() {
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
  }
  console.log(`assembled ${list.length} files into public/ from supabase site_files`);
}

(REPO ? fromGit() : fromSupabase()).catch(e => { console.error(e); process.exit(1); });
