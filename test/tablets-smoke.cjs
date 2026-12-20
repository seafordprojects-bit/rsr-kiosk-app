const { chromium } = require('playwright');
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 390, height: 844 } });
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  const now = Date.now(), iso = ms => new Date(now - ms).toISOString();
  const row = { device_id: 'app-1', name: 'Mandaue Kiosk', online: true, last_seen: iso(30e3), battery: 88, charging: true, screen_on: true,
    page_ok: true, device_owner: true, sched_on: '06:45', sched_off: '00:15', wifi: true, wifi_signal: 3, app_version: 18, page_version: 'v2026-11-12b',
    battery_unrestricted: false, events: [{ event: 'office: set_wifi RSR Mandaue', at: iso(6e4) }],
    net: { type: 'mobile', since: iso(40 * 6e4), mobile_signal: 3, mobile_ok: true, down_today_min: 52, down_7d_min: 190,
      periods: [{ kind: 'mobile', from: iso(40 * 6e4), to: null }, { kind: 'offline', from: iso(5 * 36e5), to: iso(4.8 * 36e5), reason: 'Wi-Fi off / not connected' }] },
    punches: { queue: 2, offline_queue: 1, stuck: 1, stuck_details: [{ name: 'Juan <b>Dela Cruz</b>', code: 'RSR-0012', date: '11/16/2026', times: 'in 07:58 AM', reason: 'server rejected' }], oldest_unsynced_at: iso(20 * 6e4), reported_at: iso(2 * 6e4) },
    sim: { provider: 'GOMO', close_days: 365, operator: 'GOMO', state: 'ready', sms_ok: false, data_today_mb: 120,
      load: { id: 4, provider: 'GOMO', promo: 'GO+99', gb: 25, load_date: '2026-11-01', expires_on: '2026-12-01', source: 'screenshot', days_left: 15, used_mb: 6200, has_shot: true },
      closes_on: '2027-11-01', texts: [{ from: 'GOMO', body: 'Your data is running low <script>x</script>', at: iso(36e5), kind: 'low' }] } };
  const phone = { device_id: 'app-2', name: 'Carmen roll-call phone', phone: true, page_url: 'https://seafordprojects-bit.github.io/rsr-engineering/monitoring/roll-call.html', online: false, last_seen: iso(36e5), battery: 60, charging: false, events: [],
    device_owner: false, battery_unrestricted: false, net: { type: 'mobile', mobile_ok: false }, sim: { provider: 'SMART', load: { expires_on: '2026-11-01', days_left: -1 } }, modem: { load_gb: 16, left_gb: 2 } };
  const carmen = { device_id: 'app-3', name: 'Carmen Kiosk', model: 'samsung SM-X115 / Android 16', batt_wear_pct: 53, batt_cap_mah: 2712, batt_design_mah: 5100, batt_cap_n: 541, batt_health: 'good', online: true, last_seen: iso(1e4), battery: 70, charging: true, events: [],
    power_windows: '08:00-11:30,13:00-16:30,18:00-21:00+24:00', sleep_from: new Date(Date.now() + 864e5).toISOString(), sleep_until: new Date(Date.now() + 4 * 864e5).toISOString(),
    power: { cuts_7d: 3, off_min_7d: 905, rows: [
      { off_at: '2026-11-18T13:00:00Z', on_at: '2026-11-19T00:00:00Z', batt_off: 98, batt_on: 61 },
      { off_at: '2026-11-17T02:15:00Z', on_at: '2026-11-17T04:10:00Z', batt_off: 90, batt_on: 72 },
      { off_at: '2026-11-15T13:05:00Z', on_at: null, batt_off: 95, died_at: '2026-11-17T10:00:00Z' } ] }, net: { type: 'wifi', down_today_min: 0, down_7d_min: 0, periods: [] }, punches: null, sim: { provider: 'DITO', state: 'ready', sms_ok: true, texts: [], load: null },
    modem: { host: '192.168.1.1', last_read_at: iso(5 * 6e4), inbox: 13, restarts: 1, used_today_gb: 0.35, used_7d_gb: 1.2, load_gb: 16, load_date: '2026-11-17',
      used_since_load_gb: 6.01, left_gb: 9.99, gb_per_day: 0.8, days_to_empty: 12, alerted_gb: 10, mode: 'test', test_day: 3, test_days: 14 } };
  let saved = null, modemSaved = null;
  // (2026-12-08) the page signs in first (rsr-engineering auth-gate.js, admin account): every call must carry the
  // SIGNED-IN token, never the bare public key. A fake session is put in the browser's storage before the page loads.
  const FAKE = 'signed-in-admin-token', auths = [];
  let refuse = false;
  await p.addInitScript(tok => { try { localStorage.setItem('sb-wpmcbjrisuyjvobvzaus-auth-token', JSON.stringify({ access_token: tok, refresh_token: 'r',
    token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', aud: 'authenticated', role: 'authenticated', email: 'admin@rsrengg.com' } })); } catch (e) {} }, FAKE);
  await p.route('https://wpmcbjrisuyjvobvzaus.supabase.co/**', async r => {
    const fn = r.request().url().split('/rpc/')[1], body = JSON.parse(r.request().postData() || '{}');
    if (fn) auths.push(r.request().headers()['authorization'] || '');
    if (fn && refuse) return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: '42501', message: 'permission denied for function ' + fn }) });
    let res = {};
    if (fn === 'kiosk_app_list') res = [row, phone, carmen];
    if (fn === 'kiosk_app_load_add') { saved = body.p_load; res = { ok: true, id: 9 }; }
    if (fn === 'kiosk_app_modem_set') { modemSaved = body; res = { ok: true }; }
    r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res) });
  });
  const fs = require('fs'), path = require('path'), ROOT = path.resolve(__dirname, '..');
  const UMD = process.env.SUPABASE_UMD || path.join(process.env.LOCAL_MODS || '', 'node_modules/@supabase/supabase-js/dist/umd/supabase.js');
  if (!fs.existsSync(UMD)) { console.log('FAILED: set SUPABASE_UMD or LOCAL_MODS (supabase-js UMD not found at ' + UMD + ')'); process.exit(1); }
  await p.route('https://cdn.jsdelivr.net/**', r => /@supabase\/supabase-js@/.test(r.request().url())
    ? r.fulfill({ status: 200, contentType: 'application/javascript', body: fs.readFileSync(UMD, 'utf8') }) : r.abort());
  // the site: this repo under /rsr-kiosk-app/, a stand-in sign-in gate under /rsr-engineering/ (records how it was asked)
  const GATE = "window.__gate=[];window.RSRAuth={ADMIN_ONLY:['admin@rsrengg.com','secretary@rsrengg.com'],gate:function(sb,o){window.__gate.push({o:o,client:!!(sb&&sb.rpc)});return Promise.resolve();}};";
  await p.route('https://seafordprojects-bit.github.io/**', r => {
    const u = new URL(r.request().url());
    if (u.pathname === '/rsr-engineering/auth-gate.js') return r.fulfill({ status: 200, contentType: 'application/javascript', body: GATE });
    const f = u.pathname.startsWith('/rsr-kiosk-app/') ? path.join(ROOT, u.pathname.slice(15)) : '';
    return f && fs.existsSync(f) ? r.fulfill({ status: 200, path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await p.goto('https://seafordprojects-bit.github.io/rsr-kiosk-app/tablets.html');
  await p.fill('#pc', '123456'); await p.click('#go'); await p.waitForTimeout(800);
  const early = {};
  // redesign 2026-11-18: status first - overview, what needs attention, tiles; problem parts open by themselves
  const pre = await p.textContent('#list');
  early.overview = pre.includes('3tablets') && pre.includes('2online') && pre.includes('2need attention');
  early.attention = pre.includes('1 stuck punch (will not sync by themselves)') && pre.includes('On MOBILE DATA (Wi-Fi down)') && pre.includes('Yard WiFi load under 10 GB');
  early.phoneAllGood = await p.isVisible('#list > :nth-child(2 of .card) .pill.ok');
  // tiles work like tabs (owner 2026-11-18): the first problem part shows right under the tiles; tap = open / close
  const C1 = '#list > :nth-child(1 of .card)';
  early.problemOpen = await p.isVisible(C1 + ' .panel button[data-cmd="retry_punches"]');
  early.onePanel = (await p.$$(C1 + ' .panel')).length === 1;
  early.quietClosed = !(await p.isVisible(C1 + ' button[data-cmd="restart"]'));
  await p.click(C1 + ' .tile:has-text("SIM GOMO")'); await p.waitForTimeout(300);
  early.tileOpensPart = await p.isVisible(C1 + ' .panel button:has-text("I just loaded")') && !(await p.isVisible(C1 + ' button[data-cmd="retry_punches"]'));
  early.panelUnderTiles = await p.evaluate(c => { const card = document.querySelector(c), tl = card.querySelector('.tiles'), pn = card.querySelector('.panel'), q = card.querySelector('.quick');
    return !!(tl && pn && q && (tl.compareDocumentPosition(pn) & 4) && (pn.compareDocumentPosition(q) & 4)); }, C1);
  await p.click(C1 + ' .tile:has-text("SIM GOMO")'); await p.waitForTimeout(200);
  early.tapAgainCloses = (await p.$$(C1 + ' .panel')).length === 0;
  await p.evaluate(() => load()); await p.waitForTimeout(300);
  early.closedStaysClosed = (await p.$$(C1 + ' .panel')).length === 0;
  await p.click(C1 + ' .chip:has-text("Fix")'); await p.waitForTimeout(200);
  early.restartInDanger = await p.isVisible(C1 + ' .panel .danger-zone button[data-cmd="restart"]');
  await p.click(C1 + ' .panel .x'); await p.waitForTimeout(200);
  early.xCloses = (await p.$$(C1 + ' .panel')).length === 0;
  // read every part's text: open each part on every card in turn (as the owner would tap them)
  const all = await p.evaluate(() => { let html = '', text = ''; const cnt = {};
    for (const t of lastRows) for (const sec of ['battery','power','punches','net','sim','modem','details','settings','fix','events']) {
      sel[t.device_id] = sec; render(lastRows);
      const pn = document.getElementById('pnl-' + t.device_id); if (!pn) continue;
      html += pn.innerHTML; text += pn.textContent;
      for (const bt of pn.querySelectorAll('button[data-cmd]')) cnt[bt.dataset.cmd] = (cnt[bt.dataset.cmd] || 0) + 1;
    }
    for (const t of lastRows) delete sel[t.device_id]; render(lastRows);
    return { html, text, cnt }; });
  const txt = all.text;
  const checks = {
    stuck: txt.includes('1 stuck (refused by the server)'), waiting: txt.includes('3 waiting to sync'),
    mobile: txt.includes('MOBILE DATA'), down: txt.includes('today 52 min') && txt.includes('3 h 10 min'),
    battery: txt.includes('not "Unrestricted"'), sim: txt.includes('SIM - GOMO') && txt.includes('6.1 GB of 25 GB (24%)') && txt.includes('15 days left'),
    closes: txt.includes('Number closes if no load by'), smsNo: txt.includes('NOT allowed on this tablet'),
    noScriptInjected: (await p.$$('#list script')).length === 0 && !all.html.includes('<b>Dela'),
    phoneNoSim: !(await p.innerHTML('#list > :nth-child(2 of .card)')).includes('SIM - ') && !(await p.innerHTML('#list > :nth-child(2 of .card)')).includes('Yard WiFi load'),
    carmenNoLoad: txt.includes('No load recorded yet'),
    modem: txt.includes('Yard WiFi load') && txt.includes('about 9.99 GB of 16 GB') && txt.includes('12 days') && txt.includes('TEST day 3 of 14')
      && txt.includes('13 texts in the modem') && txt.includes('restarted 1x'),
    modemNotRead: txt.includes('Not read yet. The tablet reads the PLDT modem'),
    modemBtns: all.cnt.read_modem === 2, retryBtn: all.cnt.retry_punches === 1, wifiBtn: all.cnt.set_wifi === 3,
    restartBtns: all.cnt.restart === 3,
    batteryPart: txt.includes('BATTERY LIFE') && txt.includes('Still measuring'),
    powerPart: txt.includes('Holiday sleep planned:') && txt.includes('Power log') && txt.includes('3 cuts, 15 h 5 min without power')
      && txt.includes('generator hours') && txt.includes('Tablet died') && txt.includes('Power OFF') && txt.includes('Power back after 1 h 55 min')
      && txt.includes('Power is OFF now'),
    planBtn: all.html.includes('Plan holiday sleep') && all.html.includes('Cancel plan') };
  Object.assign(checks, early);
  await p.screenshot({ path: require('os').tmpdir() + '/tab1.png', fullPage: true });
  // record a yard load (prompts)
  const answers = ['16', '2026-11-17']; p.on('dialog', d => d.accept(answers.shift()));
  await p.click('#list > :nth-child(3 of .card) .tile:has-text("Yard WiFi")'); await p.waitForTimeout(200);
  await p.click('#list > :nth-child(3 of .card) button.primary:has-text("Record yard load")'); await p.waitForTimeout(400);
  checks.modemSaved = !!modemSaved && modemSaved.p_device === 'app-3' && modemSaved.p.add_gb === '16' && modemSaved.p.load_date === '2026-11-17';
  p.removeAllListeners('dialog');
  // open record load, no reader (CDN blocked): file -> proof kept, typed details saved
  // plan a holiday sleep on Carmen (prompts)
  await p.click('#list > :nth-child(3 of .card) .tile:has-text("Power")'); await p.waitForTimeout(200);
  let sleepSaved = null;
  await p.route('**/rpc/kiosk_app_sleep_set', r => { sleepSaved = JSON.parse(r.request().postData()); r.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); });
  const ans2 = ['2026-12-24 18:00', '2026-12-28 07:00']; p.on('dialog', d => d.accept(ans2.shift()));
  await p.click('#list > :nth-child(3 of .card) button:has-text("Plan holiday sleep")'); await p.waitForTimeout(400);
  checks.sleepSaved = !!sleepSaved && sleepSaved.p_device === 'app-3' && sleepSaved.p_from === '2026-12-24 18:00' && sleepSaved.p_until === '2026-12-28 07:00';
  p.removeAllListeners('dialog');
  // the owner opens SIM on Mandaue (it stays open across refreshes), then Record load
  await p.click('#list > :nth-child(1 of .card) .tile:has-text("SIM GOMO")'); await p.waitForTimeout(100);
  checks.partOpens = await p.isVisible('#list > :nth-child(1 of .card) button.primary:has-text("Record load")');
  await p.evaluate(() => load()); await p.waitForTimeout(300);
  checks.partStaysOpen = await p.isVisible('#list > :nth-child(1 of .card) button.primary:has-text("Record load")');
  await p.click('#list > :nth-child(1 of .card) button.primary:has-text("Record load")');
  await p.waitForTimeout(200);
  checks.modal = await p.isVisible('#loadBox');
  checks.prefilled = (await p.inputValue('#lProv')) === 'GOMO' && /^\d{4}-\d{2}-\d{2}$/.test(await p.inputValue('#lDate'));
  // make a small png for the file input
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFeEQHbQSAP2/D/F+RkmyAAAAAElFTkSuQmCC', 'base64');
  await p.setInputFiles('#loadFile', { name: 'shot.png', mimeType: 'image/png', buffer: png });
  await p.waitForTimeout(1500);
  checks.readFailGraceful = (await p.textContent('#loadStatus')).includes('Could not read it') && (await p.textContent('#loadStatus')).includes('kept as proof');
  await p.fill('#lGb', '25'); await p.fill('#lExp', '2026-12-16');
  await p.screenshot({ path: require('os').tmpdir() + '/tab2.png', fullPage: false });
  await p.click('#loadSave'); await p.waitForTimeout(500);
  checks.saved = saved && saved.source === 'screenshot' && saved.gb === '25' && saved.expires_on === '2026-12-16' && /^\/9j\//.test(saved.shot) && !(await p.isVisible('#loadBox'));
  checks.wide = await p.evaluate(() => document.documentElement.scrollWidth <= 392);
  // (2026-12-08) sign-in: the page asks the gate for the ADMIN accounts only, with its own client
  checks.gateAdminOnly = await p.evaluate(() => !!(window.__gate && window.__gate.length && window.__gate[0].client && window.__gate[0].o
    && Array.isArray(window.__gate[0].o.allow) && window.__gate[0].o.allow.includes('admin@rsrengg.com') && window.__gate[0].o.allow.includes('secretary@rsrengg.com') && window.__gate[0].o.allow.length === 2));
  checks.signedInCalls = auths.length > 3 && auths.every(a => a === 'Bearer ' + FAKE);
  // the server refuses (sign-in expired / device not approved): a plain "sign in" message, not "cannot reach the server"
  refuse = true; await p.evaluate(() => load()); await p.waitForTimeout(400);
  const m = await p.textContent('#msg');
  checks.refusedSaysSignIn = /Sign-in needed/.test(m) && !/Cannot reach the server/.test(m);
  checks.versionStamp = /v2026-12-20a/.test(await p.evaluate(() => PAGE_VERSION));
  // (2026-12-20) Galaxy Tab A9 (SM-X115): no false "Battery worn out (53%)" - not in the list, not on the tile, a plain note in the battery part
  const a9 = await p.evaluate(t => ({ issues: issues(t).map(x => x.txt).join(' | '), part: batteryPart(t, false), card: document.body.innerText }), carmen).catch(e => ({ err: String(e) }));
  checks.a9NoWearWarning = !a9.err && !/worn out|wearing/i.test(a9.issues) && /cannot measure its battery life/.test(a9.part) && !/53%/.test(a9.part) && !/battery life 53%/.test(a9.card);
  console.log(JSON.stringify(checks, null, 1)); console.log('ERRORS', JSON.stringify(errs));
  await b.close();
  const okAll = Object.values(checks).every(v => v === true) && errs.every(e => /ERR_FAILED|status of 401 \(Unauthorized\)/.test(e))   // 401: the refused-sign-in step on purpose;
  console.log(okAll ? 'ALL PASS' : 'FAILED'); process.exit(okAll ? 0 : 1);
})();
