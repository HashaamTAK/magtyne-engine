/* magtyne engine · two-browser realtime e2e
 * usage: ENGINE_URL=https://... ENGINE_EMAIL=owner@x ENGINE_PASSWORD=... node tests/e2e.js
 *        (or ENGINE_PASSWORD_FILE=path/to/file)
 * needs: node 18+, `playwright` resolvable (npm i -g playwright && npx playwright install chromium)
 */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('fs');
const URL_ = process.env.ENGINE_URL || 'http://127.0.0.1:8765/';
const EMAIL = process.env.ENGINE_EMAIL || 'magtyne@gmail.com';
const PASS = process.env.ENGINE_PASSWORD || (process.env.ENGINE_PASSWORD_FILE ? fs.readFileSync(process.env.ENGINE_PASSWORD_FILE, 'utf8').trim() : '');
if (!PASS) { console.error('set ENGINE_PASSWORD or ENGINE_PASSWORD_FILE'); process.exit(2); }

async function login(page) {
  await page.goto(URL_, { waitUntil: 'load' });
  await page.waitForSelector('#mt-email', { timeout: 20000 });
  assert.equal(await page.evaluate(() => document.body.classList.contains('mt-locked')), true, 'engine must be hidden behind the gate');
  await page.fill('#mt-email', EMAIL); await page.fill('#mt-pass', PASS); await page.click('#mt-login-go');
  await page.waitForFunction(() => !document.body.classList.contains('mt-locked'), null, { timeout: 30000 });
  await page.waitForFunction(() => (document.querySelector('#cloud-status-pill')?.textContent || '').includes('synced'), null, { timeout: 30000 });
}

(async () => {
  const browser = await chromium.launch();
  const A = await (await browser.newContext()).newPage();
  const B = await (await browser.newContext()).newPage();
  const errs = [];
  [A, B].forEach((p, i) => p.on('pageerror', e => errs.push((i ? 'B' : 'A') + ': ' + e.message)));

  await login(A); await login(B);
  console.log('both sessions signed in and synced');

  const title = 'e2e idea ' + Date.now();
  await A.evaluate(t => { state.ideas.push(normalizeIdea({ id: gid(), title: t, summary: '', status: 'queued', priority: 3, time: 3, categories: [], tags: [], assignees: [], createdAt: Date.now() })); save(); }, title);
  let t0 = Date.now();
  await B.waitForFunction(t => state.ideas.some(i => i.title === t), title, { timeout: 15000 });
  console.log('create A→B in', Date.now() - t0, 'ms');

  await A.evaluate(t => { state.ideas = state.ideas.filter(i => i.title !== t); save(); }, title);
  t0 = Date.now();
  await B.waitForFunction(t => !state.ideas.some(i => i.title === t), title, { timeout: 15000 });
  console.log('delete A→B in', Date.now() - t0, 'ms');

  // offline edit queues and flushes on reconnect
  await A.context().setOffline(true);
  await A.evaluate(t => { state.context = t; save(); }, 'offline note ' + title);
  await A.waitForTimeout(1500);
  await A.context().setOffline(false);
  await A.evaluate(() => window.dispatchEvent(new Event('online')));
  t0 = Date.now();
  await B.waitForFunction(t => state.context === t, 'offline note ' + title, { timeout: 30000 });
  console.log('offline edit flushed A→B in', Date.now() - t0, 'ms');

  // a stranger cannot sign in
  const C = await (await browser.newContext()).newPage();
  await C.goto(URL_); await C.waitForSelector('#mt-email');
  await C.fill('#mt-email', 'nobody@example.com'); await C.fill('#mt-pass', 'wrongwrong'); await C.click('#mt-login-go');
  await C.waitForFunction(() => /invalid/i.test(document.querySelector('#mt-msg')?.textContent || ''), null, { timeout: 15000 });
  console.log('stranger refused');

  assert.deepEqual(errs, [], 'no page errors');
  console.log('E2E PASS');
  await browser.close();
})().catch(e => { console.error('E2E FAIL', e); process.exit(1); });
