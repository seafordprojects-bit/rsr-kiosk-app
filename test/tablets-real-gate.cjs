// Tablets page with the REAL sign-in gate (rsr-engineering/auth-gate.js beside this repo) and supabase-js 2.39.3
// (review 2026-12-08: the smoke test uses a stand-in gate). Three cases:
//   A. admin account on an APPROVED admin device -> the page opens, every call carries the signed-in token
//   B. admin account on a device NOT approved    -> the gate's device screen; the page never asks the server for tablets
//   C. not signed in                              -> the sign-in form; no tablet call at all
// Run from this folder: LOCAL_MODS=<folder with node_modules/@supabase/supabase-js> node tablets-real-gate.cjs
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..'), GATE = path.resolve(ROOT, '../rsr-engineering/auth-gate.js');
const UMD = process.env.SUPABASE_UMD || path.join(process.env.LOCAL_MODS || '', 'node_modules/@supabase/supabase-js/dist/umd/supabase.js');
if (!fs.existsSync(GATE) || !fs.existsSync(UMD)) { console.log('FAILED: need ' + GATE + ' and the supabase-js UMD (' + UMD + ')'); process.exit(1); }
const TOKEN = 'signed-in-admin-token';

async function run(b, { signedIn, device }) {
  const p = await b.newPage({ viewport: { width: 390, height: 844 } });
  const calls = [];
  if (signedIn) await p.addInitScript(tok => { try { localStorage.setItem('sb-wpmcbjrisuyjvobvzaus-auth-token', JSON.stringify({ access_token: tok, refresh_token: 'r',
    token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', aud: 'authenticated', role: 'authenticated', email: 'admin@rsrengg.com' } })); } catch (e) {} }, TOKEN);
  await p.route('https://wpmcbjrisuyjvobvzaus.supabase.co/**', r => {
    const u = r.request().url(), fn = u.split('/rpc/')[1];
    if (fn) calls.push({ fn, auth: r.request().headers()['authorization'] || '' });
    let res = {};
    if (fn === 'admin_device_status') res = { state: device };
    if (fn === 'kiosk_app_list') res = [{ device_id: 'app-3', name: 'Carmen Kiosk', online: true, last_seen: new Date().toISOString(), battery: 80, charging: true, events: [] }];
    if (/auth\/v1\/user/.test(u)) res = { id: 'u1', aud: 'authenticated', role: 'authenticated', email: 'admin@rsrengg.com' };
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
  });
  await p.route('https://cdn.jsdelivr.net/**', r => /@supabase\/supabase-js@/.test(r.request().url())
    ? r.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(UMD, 'utf8') }) : r.abort());
  await p.route('https://seafordprojects-bit.github.io/**', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/rsr-engineering/auth-gate.js') return r.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(GATE, 'utf8') });
    const f = u.pathname.startsWith('/rsr-kiosk-app/') ? path.join(ROOT, u.pathname.slice(15)) : '';
    return f && fs.existsSync(f) ? r.fulfill({ status: 200, path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await p.goto('https://seafordprojects-bit.github.io/rsr-kiosk-app/tablets.html');
  await p.waitForTimeout(1500);
  const out = { calls, loginVisible: await p.isVisible('#login'), gateForm: await p.isVisible('#rsr-auth-root input[type="password"], #rsr-auth-root input[type="email"]'),
    gateRoot: await p.isVisible('#rsr-auth-root'), page: p };
  if (out.loginVisible) { await p.fill('#pc', '123456'); await p.click('#go'); await p.waitForTimeout(800); out.listText = await p.textContent('#list'); }
  return out;
}

(async () => {
  const b = await chromium.launch(); const checks = {};
  const A = await run(b, { signedIn: true, device: 'active' });
  checks.A_pageOpens = A.loginVisible && !A.gateRoot;
  checks.A_listShown = /Carmen Kiosk/.test(A.listText || '');
  checks.A_tokenOnEveryCall = A.calls.length >= 2 && A.calls.every(c => c.auth === 'Bearer ' + TOKEN);
  checks.A_deviceChecked = A.calls.some(c => c.fn === 'admin_device_status');
  const B = await run(b, { signedIn: true, device: 'none' });
  checks.B_deviceScreen = B.gateRoot && !B.loginVisible;
  checks.B_noTabletCall = !B.calls.some(c => /^kiosk_app_/.test(c.fn));
  const C = await run(b, { signedIn: false, device: 'active' });
  checks.C_signInForm = C.gateForm && !C.loginVisible;
  checks.C_noTabletCall = !C.calls.some(c => /^kiosk_app_/.test(c.fn));
  console.log(JSON.stringify(checks, null, 1));
  await b.close();
  const okAll = Object.values(checks).every(v => v === true);
  console.log(okAll ? 'ALL PASS' : 'FAILED'); process.exit(okAll ? 0 : 1);
})();
