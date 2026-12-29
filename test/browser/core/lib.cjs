// Shared harness for the browser journeys. Local only: every request that does not go to the server under test is aborted and recorded.
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:19705';
const SHOTS = process.env.SHOTS || require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'educrm-shots-'));
let ipSeq = Number(process.env.IPSEQ || 10);
const log = [];
const note = (kind, who, text) => { log.push({ kind, who, text }); };

async function mk(browser, o = {}) {
  const vp = o.vp || [1440, 900];
  const ip = o.ip || `203.0.113.${ipSeq++}`;
  const who = o.who || 'ctx';
  const ctx = await browser.newContext({
    viewport: { width: vp[0], height: vp[1] }, timezoneId: o.tz || 'Asia/Kolkata', reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': ip }, hasTouch: !!o.mobile, isMobile: !!o.mobile, locale: o.locale || 'en-IN',
  });
  await ctx.route((url) => url.origin !== new URL(BASE).origin && !/^(data|blob|about):/.test(url.href), (route) => { note('blocked-external', who, route.request().url()); route.abort(); });
  const page = await ctx.newPage();
  wire(page, who, o);
  ctx.on('page', (p) => { if (p !== page) { note('popup', who, p.url()); wire(p, who + ':popup', o); } });
  page.who = who; page.ip = ip;
  return page;
}
function wire(page, who, o = {}) {
  page.on('pageerror', (e) => note('pageerror', who, `${page.url().replace(BASE, '')} :: ${String(e.message).slice(0, 300)}`));
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') note('console-' + m.type(), who, `${page.url().replace(BASE, '')} :: ${m.text().slice(0, 300)}`); });
  page.on('response', (r) => { if (r.status() >= 400) note('http', who, `${r.status()} ${r.request().method()} ${r.url().replace(BASE, '')} @ ${page.url().replace(BASE, '')}`); });
  page.on('requestfailed', (r) => { const u = r.url(); if (u.startsWith(BASE) && !/api\/events/.test(u)) note('requestfailed', who, `${r.method()} ${u.replace(BASE, '')} ${r.failure()?.errorText}`); });
}
async function enrol(page, label) {
  await page.goto(BASE);
  await page.waitForSelector('.gate h1');
  if (await page.locator('text=Enter an enrolment code').count()) {
    await page.click('text=Enter an enrolment code');
    await page.click('.demo .chip');
    await page.fill('input[placeholder="Desk 14"]', label || page.who);
    await page.click('text=Register device');
  }
  await page.waitForSelector('text=Work email');
}
async function signIn(page, role, label) {
  await enrol(page, label);
  await page.click(`.demo .chip:has-text("${role}")`);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.shell');
  return page;
}
const shot = async (page, name, full = false) => { await page.waitForTimeout(250); await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: full }).catch((e) => note('shot-failed', page.who, name + ' ' + e.message.slice(0, 80))); };

/** Looks at the page as rendered: sideways overflow, things sticking out of the window, and text that should never reach a person. */
async function scan(page, label) {
  const r = await page.evaluate(() => {
    const de = document.documentElement; const W = window.innerWidth;
    const clipped = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const s = getComputedStyle(p); if (/(auto|scroll|hidden|clip)/.test(s.overflowX)) return true; } return false; };
    const path = (el) => { const a = []; for (let p = el; p && p !== document.body && a.length < 4; p = p.parentElement) a.unshift(p.tagName.toLowerCase() + (p.className && typeof p.className === 'string' ? '.' + p.className.trim().split(/\s+/).join('.') : '')); return a.join(' > '); };
    const out = [];
    for (const el of document.body.querySelectorAll('*')) {
      const b = el.getBoundingClientRect(); if (!b.width || !b.height) continue;
      const s = getComputedStyle(el); if (s.visibility === 'hidden' || s.display === 'none' || s.position === 'fixed' && s.opacity === '0') continue;
      if ((b.right > W + 1 || b.left < -1) && !clipped(el)) out.push(`${path(el)} [${Math.round(b.left)}..${Math.round(b.right)} of ${W}] "${(el.innerText || '').slice(0, 40).replace(/\n/g, ' ')}"`);
    }
    const text = document.body.innerText;
    const bad = [...new Set((text.match(/[^\n]{0,30}(undefined|NaN|Invalid Date|\[object Object\]|null null|\bnull\b)[^\n]{0,30}/g) || []))];
    const codes = [...new Set((text.match(/[^\n]{0,30}\b(server_error|bad_[a-z_]+|not_found|forbidden|slot_taken|no_consent|too_long|signed_out|rate_limited|slow_down)\b[^\n]{0,30}/g) || []))];
    return { sideways: de.scrollWidth - W, out: out.slice(0, 8), outCount: out.length, bad, codes, h1: document.querySelector('h1')?.innerText?.replace(/\n/g, ' ') || '' };
  });
  if (r.sideways > 1) note('overflow-page', page.who, `${label}: page scrolls sideways by ${r.sideways}px`);
  if (r.outCount) note('overflow-el', page.who, `${label}: ${r.outCount} element(s) outside the window, e.g. ${r.out.slice(0, 3).join(' || ')}`);
  if (r.bad.length) note('bad-text', page.who, `${label}: ${r.bad.join(' | ')}`);
  if (r.codes.length) note('raw-code', page.who, `${label}: ${r.codes.join(' | ')}`);
  return r;
}
const dump = (filter) => { const rows = log.filter((l) => !filter || filter(l)); const seen = new Map(); for (const l of rows) { const k = `${l.kind} | ${l.who} | ${l.text}`; seen.set(k, (seen.get(k) || 0) + 1); } for (const [k, n] of seen) console.log(`${n > 1 ? `x${n} ` : ''}${k}`); if (!rows.length) console.log('(nothing recorded)'); };
const night = async (page) => { await page.click('button.me'); await page.click('[role="menu"] button:has-text("Night mode")'); await page.waitForTimeout(200); };
module.exports = { chromium, mk, enrol, signIn, shot, scan, dump, log, note, night, BASE, SHOTS };
