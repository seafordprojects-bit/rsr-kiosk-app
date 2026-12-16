const PUBLIC_CHECK = "select t as table_name,\n       has_table_privilege('anon', 'public.' || t, 'select') as public_can_read,\n       has_table_privilege('authenticated', 'public.' || t, 'select') as signed_in_can_read\n  from unnest(array['kiosk_app_devices','kiosk_app_events','kiosk_app_shots','kiosk_app_conn','kiosk_app_data_days',\n                    'kiosk_app_sms','kiosk_app_loads','kiosk_app_load_shots','kiosk_app_modem','kiosk_app_modem_reads','kiosk_app_power_log','kiosk_app_enroll']) t;\n";
// SQL test for kiosk-app.sql on a throwaway local Postgres (npm i embedded-postgres pg; run as a non-root user from this folder).
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import fs from 'fs';
const db = new EmbeddedPostgres({ databaseDir: './.pgdata', user: 'postgres', password: 'pw', port: 54329, persistent: false });
await db.initialise(); await db.start();
const c = new pg.Client({ host:'localhost', port:54329, user:'postgres', password:'pw', database:'postgres' });
await c.connect();
const q = async (s, p) => (await c.query(s, p)).rows;
let fails = 0; const ok = (cond, msg) => { console.log((cond?'PASS ':'FAIL ')+msg); if(!cond) fails++; };
await c.query(`
create role anon; create role authenticated;
create table public.attendance_records(id int);
create table public.kiosk_health(device_id text primary key, site text, stuck_count int not null default 0, queue_length int not null default 0, stuck_details jsonb, offline_queue_length int not null default 0, oldest_unsynced_at timestamptz, last_seen timestamptz not null default now());
create schema cron; create table cron.job(jobid serial, jobname text, schedule text, command text, active boolean default true);
create function cron.schedule(n text, s text, cmd text) returns bigint language sql as $$ insert into cron.job(jobname,schedule,command) values (n,s,cmd) returning jobid::bigint $$;
create function cron.unschedule(n text) returns boolean language plpgsql as $$ begin delete from cron.job where jobname=n; if not found then raise exception 'no job'; end if; return true; end $$;
create table public.sent(id serial, msg text);
create function public.kiosk_alert_send(p_msg text) returns void language sql as $$ insert into public.sent(msg) values (p_msg) $$;
create table public.fails(n int); insert into public.fails values (0);
create function public.admin_verify_passcode(p_input text) returns boolean language plpgsql as $$ begin if p_input='123456' then return true; end if; update public.fails set n=n+1; return false; end $$;
`);
const sql = fs.readFileSync('./kiosk-app.sql','utf8');
await c.query(sql); await c.query(sql); ok(true,'migration runs twice (idempotent)');
ok((await q(`select count(*)::int n from cron.job where jobname='kiosk-app-tick'`))[0].n===1,'one cron job');
const TOK = {};   // the secret each test tablet got on its first report
const beat = async p => {
  const body = Object.assign({}, p);
  if (TOK[p.device_id] && !('token' in p)) body.token = TOK[p.device_id];
  const r = (await q(`select public.kiosk_app_beat($1::jsonb) r`,[JSON.stringify(body)]))[0].r;
  if (r && r.token) TOK[p.device_id] = r.token;
  if (r) delete r.token;
  return r;
};
ok(JSON.stringify(await beat({device_id:'x; drop'}))==='{}','bad id ignored');
// ENROLL WINDOW (2026-12-14): outside an open window a stranger's tablet is not registered and gets no secret
ok(JSON.stringify((await q(`select public.kiosk_app_beat('{"device_id":"app-stranger"}'::jsonb) r`))[0].r)==='{}' && (await q(`select count(*)::int n from kiosk_app_devices`))[0].n===0,'no window: new tablet not registered');
await q(`insert into kiosk_app_devices (device_id, token) values ('app-unconf','secret-unconf')`);
ok((await q(`select public.kiosk_app_beat('{"device_id":"app-unconf"}'::jsonb) r`))[0].r.error==='token','no window: an unconfirmed tablet secret is not handed out');
await q(`delete from kiosk_app_devices where device_id='app-unconf'`);
await q(`insert into kiosk_app_enroll(until, opened_by) values (now() - interval '1 minute','test')`);
ok(JSON.stringify((await q(`select public.kiosk_app_beat('{"device_id":"app-stranger"}'::jsonb) r`))[0].r)==='{}','an ended window does not count');
ok((await q(`select has_table_privilege('anon','public.kiosk_app_enroll','select,insert,update,delete') a, has_table_privilege('authenticated','public.kiosk_app_enroll','select,insert,update,delete') b`)).every(x=>!x.a&&!x.b),'enroll table closed to public and signed-in');
await q(`insert into kiosk_app_enroll(until, opened_by) values (now() + interval '1 day','test')`);
let r = await beat({device_id:'app-abc123',name:'Carmen kiosk',battery:80,charging:true,app_version:5,screen_on:true,event:'tablet restarted'});
ok(JSON.stringify(r)==='{}','first beat no command');
ok((await q(`select name from kiosk_app_devices`))[0].name==='Carmen kiosk','device saved');
// wrong passcode -> error json, and counter increments (not rolled back)
r = (await q(`select public.kiosk_app_command('000000','app-abc123','reload','') r`))[0].r;
ok(r.error==='wrong passcode','wrong passcode returns error');
ok((await q(`select n from fails`))[0].n===1,'wrong try counted (not rolled back)');
r = (await q(`select public.kiosk_app_command('123456','app-abc123','schedule','25:00-01:00') r`))[0].r; ok(!!r.error,'bad schedule rejected');
r = (await q(`select public.kiosk_app_command('123456','app-abc123','format_disk','') r`))[0].r; ok(!!r.error,'unknown command rejected');
r = (await q(`select public.kiosk_app_command('123456','app-zzz','reload','') r`))[0].r; ok(r.error==='tablet not found','missing tablet');
r = (await q(`select public.kiosk_app_command('123456','app-abc123','restart','') r`))[0].r; ok(r.ok===true,'command queued');
r = await beat({device_id:'app-abc123',charging:true,battery:80}); ok(r.cmd==='restart' && r.cmd_id>0,'beat returns command');
await q(`select public.kiosk_app_ack('app-abc123','wrong-token',$1,'fake')`,[r.cmd_id]);
ok(JSON.stringify(await beat({device_id:'app-abc123',charging:true,battery:80})).includes('restart'),'ack with wrong token ignored');
await q(`select public.kiosk_app_ack('app-abc123',$1,$2,'restarting')`,[TOK['app-abc123'],r.cmd_id]);
r = await beat({device_id:'app-abc123',charging:true,battery:80}); ok(!r.cmd && !r.cmd_id,'after ack no command');
// stale command expires
await q(`select public.kiosk_app_command('123456','app-abc123','reload','')`); await q(`update kiosk_app_devices set cmd_at=now()-interval '31 minutes'`);
r = await beat({device_id:'app-abc123',charging:true,battery:80}); ok(!r.cmd && !r.cmd_id,'30-min old command expires');
// list
let L = (await q(`select public.kiosk_app_list('123456') r`))[0].r; ok(Array.isArray(L)&&L.length===1&&L[0].online===true&&L[0].events.length>=1,'list works with events');
ok((await q(`select public.kiosk_app_list('1') r`))[0].r.error==='wrong passcode','list wrong passcode');
// tick: event notice
await q(`select public.kiosk_app_tick()`); let S=(await q(`select msg from sent order by id`)).map(x=>x.msg);
ok(S.some(m=>m.includes('tablet restarted')),'restart event sent to Telegram'); ok(!S.some(m=>m.includes('office:')),'office commands not re-sent');
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent`))[0].n===0,'no duplicate on next tick');
// low battery
await beat({device_id:'app-abc123',charging:false,battery:15});
await q(`select public.kiosk_app_tick()`); S=(await q(`select msg from sent order by id`)).map(x=>x.msg);
ok(S.filter(m=>m.includes('battery LOW')).length===1,'low battery alert once');
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%battery LOW%'`))[0].n===1,'low battery not repeated');
// NOT CHARGING: alert after 5 min with battery %, reminder after 30 min (day) / 2 h (night)
await q(`delete from sent`);
await q(`update kiosk_app_devices set unplugged_since=now()-interval '3 minutes' where device_id='app-abc123'`);
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%NOT CHARGING for%'`))[0].n===0,'no not-charging alert before 5 min');
await q(`update kiosk_app_devices set unplugged_since=now()-interval '75 minutes' where device_id='app-abc123'`);
await q(`select public.kiosk_app_tick()`);
let M=(await q(`select msg from sent where msg like '%NOT CHARGING for%'`)).map(x=>x.msg);
ok(M.length===1 && M[0].includes('1 h 15 min') && M[0].includes('Battery 15%'),'not-charging alert shows time + battery %: '+M[0]);
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%NOT CHARGING for%'`))[0].n===1,'no repeat right away');
await q(`update kiosk_app_devices set unplugged_alerted_at=now()-interval '31 minutes'`);
await q(`select public.kiosk_app_tick()`);
const hr = (await q(`select extract(hour from now() at time zone 'Asia/Manila')::int h`))[0].h;
const rem=(await q(`select count(*)::int n from sent where msg like '%NOT CHARGING for%'`))[0].n;
ok((hr>=6&&hr<22)? rem===2 : rem===1, 'reminder after 30 min in daytime, not at night (hour '+hr+')');
await q(`update kiosk_app_devices set unplugged_alerted_at=now()-interval '121 minutes'`);
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%NOT CHARGING for%'`))[0].n===rem+1,'reminder after 2 h always');
// battery steps 50/30/20/10, each once
await q(`delete from sent`); await q(`update kiosk_app_devices set batt_step=100, low_batt_alerted=false where device_id='app-abc123'`);
for (const b of [60,48,47,29,19,9,8]) { await beat({device_id:'app-abc123',charging:false,battery:b}); await q(`select public.kiosk_app_tick()`); }
const steps=(await q(`select msg from sent where msg like '%battery%' order by id`)).map(x=>x.msg);
ok(steps.length===4 && steps[0].includes('48%') && steps[1].includes('29%') && steps[2].includes('LOW 19%') && steps[3].includes('CRITICAL 9%'),'battery steps once each: '+JSON.stringify(steps));
await beat({device_id:'app-abc123',charging:true,battery:9});
await q(`select public.kiosk_app_tick()`);
ok((await q(`select unplugged_since is null and not low_batt_alerted and batt_step=100 and not unplugged_alerted ok from kiosk_app_devices where device_id='app-abc123'`))[0].ok,'charging resets flags');
ok((await q(`select count(*)::int n from sent where msg like '%charging again. Battery 9%'`))[0].n===1,'charging-again notice with battery %');
// silent tablet skipped
await q(`update kiosk_app_devices set last_seen=now()-interval '20 minutes', charging=false, battery=5, low_batt_alerted=false`);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg not like '%OFFLINE%'`))[0].n===0,'silent tablet: no battery alerts (only the offline alarm)');
// 20 tablet cap
for (let i=0;i<25;i++) await beat({device_id:'app-t'+i});
ok((await q(`select count(*)::int n from kiosk_app_devices`))[0].n===20,'max 20 tablets');
// flood guard: same event within 60 s dropped
await q(`delete from kiosk_app_events`);
for (let i=0;i<5;i++) await beat({device_id:'app-abc123',charging:true,battery:80,event:'tablet restarted'});
ok((await q(`select count(*)::int n from kiosk_app_events`))[0].n===1,'duplicate events dropped');
for (let i=0;i<30;i++) await beat({device_id:'app-abc123',charging:true,battery:80,event:'updated to build '+(100+i)});
ok((await q(`select count(*)::int n from kiosk_app_events`))[0].n===20,'max 20 events per hour');
await q(`delete from sent`); await q(`update kiosk_app_events set notified=false, event='tablet restarted '||id`);
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%tablet restarted%'`))[0].n===5,'max 5 Telegram event messages per tick');
// schedule text validated
await beat({device_id:'app-abc123',sched_on:"0');x",sched_off:'22:30'});
ok((await q(`select sched_on is null and sched_off='22:30' ok from kiosk_app_devices where device_id='app-abc123'`))[0].ok,'bad schedule text not stored');
// 7-day cleanup
await q(`update kiosk_app_devices set last_seen=now()-interval '8 days' where device_id='app-t3'`);
await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from kiosk_app_devices where device_id='app-t3'`))[0].n===0,'stale tablet removed after 7 days');
// dashboard status RPC (no passcode, read-only)
let ST=(await q(`select public.kiosk_app_status() r`))[0].r;
ok(Array.isArray(ST) && ST.length>0 && 'battery' in ST[0] && 'charging' in ST[0] && !('cmd' in ST[0]) && !('page_url' in ST[0]) && !('device_id' in ST[0]),'status RPC: battery/charging only, no tablet ids');
// ---- security ----
const fake = (await q(`select public.kiosk_app_beat('{"device_id":"app-abc123","charging":true,"battery":100,"name":"Hacked"}') r`))[0].r;
ok(fake.error==='token' && (await q(`select name from kiosk_app_devices where device_id='app-abc123'`))[0].name==='Carmen kiosk','report without the secret is ignored');
await beat({device_id:'app-abc123',name:'Carmen <b>kiosk</b>',event:'hello <script>'});
ok((await q(`select name from kiosk_app_devices where device_id='app-abc123'`))[0].name==='Carmen bkioskb','name: only letters, digits, space . _ -');
ok((await q(`select count(*)::int n from kiosk_app_events where event like '%script%' or event like 'hello%'`))[0].n===0,'unknown event text dropped');
await beat({device_id:'app-abc123',name:'Carmen kiosk'});
// ---- Wi-Fi / offline / heat (2026-11-03) ----
const MH = (await q(`select extract(hour from now() at time zone 'Asia/Manila')::int*60 + extract(minute from now() at time zone 'Asia/Manila')::int m`))[0].m;
const inWork = MH >= 360 && MH < 1320;
const hh = m => String(Math.floor(((m%1440)+1440)%1440/60)).padStart(2,'0')+':'+String(((m%1440)+1440)%1440%60).padStart(2,'0');
await q(`delete from sent`);
await beat({device_id:'app-w1',name:'Carmen kiosk',charging:true,battery:70,wifi:true,internet:true,wifi_signal:3,battery_temp:'33.5',sched_on:'00:00',sched_off:'23:59'});
let W=(await q(`select wifi,internet,wifi_signal,battery_temp::float t from kiosk_app_devices where device_id='app-w1'`))[0];
ok(W.wifi===true && W.internet===true && W.wifi_signal===3 && W.t===33.5,'wifi/signal/temp stored');
await beat({device_id:'app-w1',wifi_signal:'9',battery_temp:'hot'});
W=(await q(`select wifi_signal,battery_temp from kiosk_app_devices where device_id='app-w1'`))[0];
ok(W.wifi_signal===null && W.battery_temp===null,'bad wifi/temp values not stored');
// offline 12 min with last report "no wifi"
await beat({device_id:'app-w1',name:'Carmen kiosk',charging:true,battery:70,wifi:false,sched_on:'00:00',sched_off:'23:59'});
await q(`update kiosk_app_devices set last_seen=now()-interval '12 minutes' where device_id='app-w1'`);
await q(`select public.kiosk_app_tick()`);
let O=(await q(`select msg from sent where msg like '%OFFLINE%'`)).map(x=>x.msg);
ok(inWork ? (O.length===1 && O[0].includes('Carmen kiosk is OFFLINE - no report for 12 min') && O[0].includes('no Wi-Fi')) : O.length===0, 'offline alert at 10+ min (work hours): '+O[0]);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===O.length,'offline not repeated within the hour');
if (inWork) { await q(`update kiosk_app_devices set offline_alerted_at=now()-interval '61 minutes' where device_id='app-w1'`);
  await q(`select public.kiosk_app_tick()`); ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===2,'offline reminder after 60 min'); }
// battery ran out
await q(`delete from sent`);
await q(`update kiosk_app_devices set charging=false,battery=8,offline_alerted_at=null,offline_first_at=null,last_seen=now()-interval '15 minutes' where device_id='app-w1'`);
await q(`select public.kiosk_app_tick()`);
O=(await q(`select msg from sent where msg like '%OFFLINE%'`)).map(x=>x.msg);
ok(!inWork || (O.length===1 && O[0].includes('battery probably ran out')),'offline reason: battery ran out');
// back online with the tablet's own reason
await q(`delete from sent`);
await beat({device_id:'app-w1',charging:true,battery:9,outage:{from:'x',to:'y',minutes:25,reason:'Wi-Fi connected but no internet'}});
await q(`select public.kiosk_app_tick()`);
O=(await q(`select msg from sent where msg like '%back ONLINE%'`)).map(x=>x.msg);
ok(!inWork || (O.length===1 && O[0].includes('offline 25 min - Wi-Fi connected but no internet') && O[0].includes('Battery 9%')),'back online with reason: '+O[0]);
ok((await q(`select count(*)::int n from kiosk_app_events where device_id='app-w1' and event='was offline 25 min: Wi-Fi connected but no internet'`))[0].n===1,'outage logged as event');
await beat({device_id:'app-w1',charging:true,battery:9,outage:{minutes:25,reason:'Wi-Fi connected but no internet'}});
ok((await q(`select count(*)::int n from kiosk_app_events where device_id='app-w1' and event like 'was offline%'`))[0].n===1,'same outage not logged twice');
await beat({device_id:'app-w1',outage:{minutes:5,reason:'<script>'}});
ok((await q(`select count(*)::int n from kiosk_app_events where event like '%script%'`))[0].n===0,'unknown outage reason ignored');
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%back ONLINE%'`))[0].n===O.length,'back online sent once');
// flapping Wi-Fi: back online, then offline again 15 min later -> no second OFFLINE within the hour
if (inWork) { await q(`delete from sent`);
  await q(`update kiosk_app_devices set last_seen=now()-interval '15 minutes' where device_id='app-w1'`);
  await q(`select public.kiosk_app_tick()`);
  ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===0,'flapping Wi-Fi: no new OFFLINE within the hour');
  await q(`update kiosk_app_devices set last_seen=now() where device_id='app-w1'`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select count(*)::int n from sent where msg like '%back ONLINE%'`))[0].n===0,'no BACK ONLINE without an OFFLINE'); }
// screen schedule says asleep -> no offline alarm
await q(`delete from sent`);
await q(`update kiosk_app_devices set sched_on=$1, sched_off=$2, last_seen=now()-interval '20 minutes', offline_alerted_at=null, offline_first_at=null where device_id='app-w1'`,[hh(MH+60),hh(MH+600)]);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===0,'no offline alarm while the screen schedule has it off');
// within 15 min after ON time -> no alarm yet
await q(`update kiosk_app_devices set sched_on=$1, sched_off=$2 where device_id='app-w1'`,[hh(MH-10),hh(MH+600)]);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===0,'15-min grace after screen ON time');
// retired tablet (2 days silent) -> no alarm
await q(`update kiosk_app_devices set sched_on='00:00', sched_off='23:59', last_seen=now()-interval '2 days' where device_id='app-w1'`);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%OFFLINE%'`))[0].n===0,'tablet silent over 24 h: no alarm');
// hot battery
await q(`delete from sent`);
await beat({device_id:'app-w1',charging:true,battery:80,battery_temp:'46.2'});
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%HOT - battery 46.2 C%'`))[0].n===1,'hot alert once');
await beat({device_id:'app-w1',charging:true,battery:80,battery_temp:'42'}); await q(`select public.kiosk_app_tick()`);
ok((await q(`select hot_alerted from kiosk_app_devices where device_id='app-w1'`))[0].hot_alerted===true,'hot flag stays until below 40 C');
await beat({device_id:'app-w1',charging:true,battery:80,battery_temp:'38'}); await q(`select public.kiosk_app_tick()`);
ok((await q(`select hot_alerted from kiosk_app_devices where device_id='app-w1'`))[0].hot_alerted===false,'hot flag clears below 40 C');
L = (await q(`select public.kiosk_app_list('123456') r`))[0].r;
ok(L.some(x=>'wifi_signal' in x && 'battery_temp' in x && 'last_outage' in x),'list includes wifi/temp/outage');
// ---- generator hours (Carmen) ----
if (MH > 90 && MH < 1290) {
  await q(`delete from kiosk_app_devices where device_id like 'app-t%'`);   // free the 20-tablet cap used earlier
  await q(`delete from sent`);
  await beat({device_id:'app-g1',name:'Carmen kiosk G',charging:true,battery:80,sched_on:'06:45',sched_off:'22:30'});
  let R = (await q(`select public.kiosk_app_set_power('000000','app-g1','08:00-11:30') r`))[0].r; ok(R.error==='wrong passcode','set power: passcode needed');
  R = (await q(`select public.kiosk_app_set_power('123456','app-g1','11:30-08:00') r`))[0].r; ok(!!R.error,'set power: end before start rejected');
  R = (await q(`select public.kiosk_app_set_power('123456','app-g1','8-11') r`))[0].r; ok(!!R.error,'set power: bad format rejected');
  R = (await q(`select public.kiosk_app_set_power('123456','app-g1','08:00-11:30, 13:00-16:30,18:00-21:00+24:00') r`))[0].r; ok(R.ok===true,'set power: Carmen hours accepted (spaces, +24:00 overtime)');
  ok((await q(`select power_windows from kiosk_app_devices where device_id='app-g1'`))[0].power_windows==='08:00-11:30,13:00-16:30,18:00-21:00+24:00','set power: stored clean');
  R = (await q(`select public.kiosk_app_set_power('123456','app-g1','08:00-08:20') r`))[0].r; ok(!!R.error,'set power: under 30 min rejected');
  R = (await q(`select public.kiosk_app_set_power('123456','app-g1','18:00-21:00+20:00') r`))[0].r; ok(!!R.error,'set power: overtime before stop rejected');
  const ST=(await q(`select public.kiosk_app_power_state('08:00-11:30,13:00-16:30,18:00-21:00+24:00', m) s, m from unnest(array[455,485,680,687,690,750,790,1000,1095,1100,1258,1265,1439,5]) m`)).map(x=>x.m+':'+x.s).join(' ');
  ok(ST==='455:off 485:grace 680:on 687:grace 690:off 750:off 790:grace 1000:off 1095:on 1100:on 1258:grace 1265:overtime 1439:overtime 5:off','power states through a Carmen day: '+ST);
  await q(`select public.kiosk_app_set_power('123456','app-g1','08:00-11:30,13:00-16:30,18:00-21:00+24:00')`);
  ok((await q(`select public.kiosk_app_power_on('08:00-11:30,13:00-16:30',${8*60+20}) a, public.kiosk_app_power_on('08:00-11:30,13:00-16:30',${8*60+10}) b, public.kiosk_app_power_on('08:00-11:30,13:00-16:30',${12*60}) c, public.kiosk_app_power_on(null,${12*60}) d`))[0].a===true,'power_on: 8:20 on');
  const P=(await q(`select public.kiosk_app_power_on('08:00-11:30,13:00-16:30',${8*60+10}) b, public.kiosk_app_power_on('08:00-11:30,13:00-16:30',${12*60}) c, public.kiosk_app_power_on(null,${12*60}) d, public.kiosk_app_power_on('08:00-11:30',${11*60+27}) e`))[0];
  ok(P.b===false && P.c===false && P.d===true && P.e===false,'power_on: 15-min start grace, lunch off, grid always on, 5 min before stop');
  // generator OFF now, not charging, plenty of battery -> silence
  await q(`select public.kiosk_app_set_power('123456','app-g1',$1)`,[hh(MH+60)+'-'+hh(MH+120)]);
  await beat({device_id:'app-g1',charging:false,battery:90});
  await q(`update kiosk_app_devices set unplugged_since=now()-interval '40 minutes', batt_step=100 where device_id='app-g1'`);
  await beat({device_id:'app-g1',charging:false,battery:48});
  await q(`select public.kiosk_app_tick()`);
  let G=(await q(`select msg from sent`)).map(x=>x.msg).filter(m=>m.includes('Carmen kiosk'));
  ok(G.length===0,'generator off, battery fine: no alerts at all (no NOT CHARGING, no 50% step): '+JSON.stringify(G));
  // generator OFF, battery too low to last -> one run-out warning
  await beat({device_id:'app-g1',charging:false,battery:15});
  await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  G=(await q(`select msg from sent where msg like '%may RUN OUT%'`)).map(x=>x.msg);
  ok(G.length===1 && G[0].includes('on battery (generator off): 15%') && G[0].includes('Generator back at'),'run-out warning once: '+G[0]);
  ok((await q(`select count(*)::int n from sent where msg like '%LOW 15%'`))[0].n===0,'generator off: no 20% LOW step');
  await beat({device_id:'app-g1',charging:false,battery:9}); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select count(*)::int n from sent where msg like '%CRITICAL 9%'`))[0].n===1,'generator off: 10% CRITICAL still sent');
  // status for dashboard
  let ST2=(await q(`select public.kiosk_app_status() r`))[0].r.find(x=>x.name==='Carmen kiosk G');
  ok(ST2.power_expected===false && ST2.may_run_out===true && !!ST2.power_back_at,'status: generator off, may run out, back-at time');
  // generator ON (window started 30 min ago) and not charging -> NOT CHARGING with generator wording
  await q(`delete from sent`);
  await q(`select public.kiosk_app_set_power('123456','app-g1',$1)`,[hh(MH-30)+'-'+hh(MH+120)]);
  await beat({device_id:'app-g1',charging:false,battery:60});
  await q(`update kiosk_app_devices set unplugged_alerted_at=null, unplugged_alerted=false where device_id='app-g1'`);
  await q(`select public.kiosk_app_tick()`);
  G=(await q(`select msg from sent where msg like '%NOT CHARGING%'`)).map(x=>x.msg);
  ok(G.length===1 && G[0].includes('generator should be ON') && G[0].includes('Battery 60%'),'generator on + not charging: alert: '+G[0]);
  ST2=(await q(`select public.kiosk_app_status() r`))[0].r.find(x=>x.name==='Carmen kiosk G');
  ok(ST2.power_expected===true && ST2.may_run_out===false,'status: generator on');
  ok((await q(`select count(*)::int n from sent where msg like '%60%% and NOT CHARGING%' or msg like '%battery 60%'`))[0].n===0,'no stale battery-step message when generator comes on');
  // generator just started (grace): no NOT CHARGING and NO false run-out warning
  await q(`delete from sent`);
  await q(`select public.kiosk_app_set_power('123456','app-g1',$1)`,[hh(MH-3)+'-'+hh(MH+120)]);
  await beat({device_id:'app-g1',charging:false,battery:40});
  await q(`update kiosk_app_devices set unplugged_alerted_at=null, unplugged_alerted=false, risk_alerted_for=null where device_id='app-g1'`);
  await q(`select public.kiosk_app_tick()`);
  ok((await q(`select count(*)::int n from sent`))[0].n===0,'generator start grace: no NOT CHARGING, no false run-out');
  ST2=(await q(`select public.kiosk_app_status() r`))[0].r.find(x=>x.name==='Carmen kiosk G');
  ok(ST2.power_state==='grace' && ST2.may_run_out===false && ST2.generator===true,'status in grace: no may_run_out');
  // overtime part: on battery is normal; no NOT CHARGING, no 50/30/20 steps
  await q(`delete from sent`);
  await q(`select public.kiosk_app_set_power('123456','app-g1',$1)`,[hh(MH-120)+'-'+hh(MH-30)+'+'+hh(MH+120)]);
  await beat({device_id:'app-g1',charging:false,battery:45});
  await q(`update kiosk_app_devices set unplugged_since=now()-interval '40 minutes', unplugged_alerted_at=null, unplugged_alerted=false, batt_step=100, risk_alerted_for=null where device_id='app-g1'`);
  await q(`select public.kiosk_app_tick()`);
  G=(await q(`select msg from sent`)).map(x=>x.msg);
  ok(!G.some(m=>m.includes('NOT CHARGING')||m.includes('45% and NOT')),'overtime part: no NOT CHARGING, no steps: '+JSON.stringify(G));
  // window started only 10 min ago -> grace, no alert
  await q(`delete from sent`);
  await q(`select public.kiosk_app_set_power('123456','app-g1',$1)`,[hh(MH-10)+'-'+hh(MH+120)]);
  await q(`update kiosk_app_devices set unplugged_alerted_at=null, unplugged_alerted=false where device_id='app-g1'`);
  await q(`select public.kiosk_app_tick()`);
  ok((await q(`select count(*)::int n from sent where msg like '%NOT CHARGING%'`))[0].n===0,'generator start grace 15 min');
  // charging again resets the run-out flag
  await beat({device_id:'app-g1',charging:true,battery:20}); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select risk_alerted_for is null ok from kiosk_app_devices where device_id='app-g1'`))[0].ok,'charging clears run-out flag');
  // need_pct: 1 h awake = 20% + 10 margin = 30
  ok((await q(`select public.kiosk_app_need_pct(now(), now()+interval '1 hour', '00:00','23:59') n`))[0].n===25,'need 25% for 1 h awake (starting estimate 15%/h + 10)');
  ok((await q(`select public.kiosk_app_need_pct(now(), now()+interval '1 hour', '00:00','23:59', 8, null) n`))[0].n===18,'measured 8%/h used: need 18%');
  ok((await q(`select public.kiosk_app_need_pct(now(), now()+interval '1 hour', '00:00','23:59', 500, null) n`))[0].n===50,'crazy measured rate clamped to 40%/h');
  // a Carmen night at 9 PM with the starting estimate: 21:00-22:30 on, 22:30-06:45 off, 06:45-08:00 on
  const night=(await q(`select public.kiosk_app_need_pct('2026-11-03 21:00+08','2026-11-04 08:00+08','06:45','22:30') n`))[0].n;
  ok(night <= 80,'9 PM to 8 AM need with starting estimate is under 85% (no nightly false warning): '+night);
  ok((await q(`select public.kiosk_app_set_power('123456','app-g1','') r`))[0].r.ok===true && (await q(`select power_windows is null ok from kiosk_app_devices where device_id='app-g1'`))[0].ok,'clear generator hours = grid power');
}
// ---- drain learning ----
await q(`delete from kiosk_app_devices where device_id like 'app-t%'`);
await beat({device_id:'app-d1',name:'Drain test',charging:false,battery:80,screen_on:true});
let D=(await q(`select drain_anchor_batt b, drain_anchor_screen s from kiosk_app_devices where device_id='app-d1'`))[0];
ok(D.b===80 && D.s===true,'drain: anchor set on battery');
await q(`update kiosk_app_devices set drain_anchor_at=now()-interval '30 minutes', last_seen=now()-interval '1 minute' where device_id='app-d1'`);
await beat({device_id:'app-d1',charging:false,battery:75,screen_on:true});
D=(await q(`select drain_on::float r, drain_on_n n, drain_anchor_batt b from kiosk_app_devices where device_id='app-d1'`))[0];
ok(D.n===1 && Math.abs(D.r-10)<0.2 && D.b===75,'drain: 5 points in 30 min = 10%/h learned: '+D.r);
// screen off overnight with a long gap: counts as sleep drain
await beat({device_id:'app-d1',charging:false,battery:75,screen_on:false});
await q(`update kiosk_app_devices set drain_anchor_at=now()-interval '8 hours', last_seen=now()-interval '8 hours' where device_id='app-d1'`);
await beat({device_id:'app-d1',charging:false,battery:51,screen_on:true});
D=(await q(`select drain_off::float r, drain_off_n n from kiosk_app_devices where device_id='app-d1'`))[0];
ok(D.n===1 && Math.abs(D.r-3)<0.1,'drain: night sleep 24 points in 8 h = 3%/h: '+D.r);
// screen ON with a long gap: dropped
await q(`update kiosk_app_devices set drain_anchor_at=now()-interval '3 hours', last_seen=now()-interval '3 hours' where device_id='app-d1'`);
await beat({device_id:'app-d1',charging:false,battery:40,screen_on:true});
D=(await q(`select drain_on_n n from kiosk_app_devices where device_id='app-d1'`))[0];
ok(D.n===1,'drain: screen-on measurement across a reporting gap is dropped');
// charging clears the anchor
await beat({device_id:'app-d1',charging:true,battery:41,screen_on:true});
ok((await q(`select drain_anchor_at is null ok from kiosk_app_devices where device_id='app-d1'`))[0].ok,'drain: charging ends the measurement');
// list shows learned rates only after 3 measurements, and asleep flag
await q(`update kiosk_app_devices set drain_on_n=3, sched_on='00:00', sched_off='00:01' where device_id='app-d1'`);
L = (await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id==='app-d1');
ok(L.drain_on!==null && L.drain_off===null && L.asleep===true,'list: learned rate after 3, asleep by schedule');
// ---- weak charger, named tablets kept, evening screen-off ----
await q(`delete from sent`);
await beat({device_id:'app-w2',name:'Weak test',charging:true,charge_state:'discharging',battery:60});
await q(`update kiosk_app_devices set weak_since=now()-interval '16 minutes' where device_id='app-w2'`);
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%PLUGGED IN but NOT taking charge%'`))[0].n===1,'weak charger alert once');
await beat({device_id:'app-w2',charging:true,charge_state:'not_charging',battery:85});
ok((await q(`select weak_since is null ok from kiosk_app_devices where device_id='app-w2'`))[0].ok,'not_charging at 85% (Protect battery) is not a weak charger');
await q(`update kiosk_app_devices set last_seen=now()-interval '9 days' where device_id='app-w2'`);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from kiosk_app_devices where device_id='app-w2'`))[0].n===1,'named tablet silent 9 days is kept (generator hours survive a shutdown)');
ok((await q(`select public.kiosk_app_forget('123456','app-w2') r`))[0].r.ok===true && (await q(`select count(*)::int n from kiosk_app_devices where device_id='app-w2'`))[0].n===0,'office can forget a tablet');
// ---- token: lost first reply must not lock the tablet out ----
const t1 = (await q(`select public.kiosk_app_beat('{"device_id":"app-tk1","name":"Token test"}') r`))[0].r;
ok(/^[0-9a-f-]{36}$/.test(t1.token||''),'first report gets a secret');
const t2 = (await q(`select public.kiosk_app_beat('{"device_id":"app-tk1","battery":50}') r`))[0].r;
ok(t2.token===t1.token && !t2.error,'first reply lost: next report without secret accepted, same secret sent again');
const t3 = (await q(`select public.kiosk_app_beat($1::jsonb) r`,[JSON.stringify({device_id:'app-tk1',token:t1.token,battery:49})]))[0].r;
ok(!t3.error && !t3.token && (await q(`select token_confirmed c from kiosk_app_devices where device_id='app-tk1'`))[0].c===true,'secret sent back: confirmed');
const t4 = (await q(`select public.kiosk_app_beat('{"device_id":"app-tk1","battery":10}') r`))[0].r;
ok(t4.error==='token' && (await q(`select battery from kiosk_app_devices where device_id='app-tk1'`))[0].battery===49,'after confirm: report without secret refused');
const t5 = (await q(`select public.kiosk_app_beat('{"device_id":"app-tk1","token":"guess"}') r`))[0].r;
ok(t5.error==='token','wrong secret refused');
await beat({device_id:'app-tk1',token:t1.token,name:'Niño kiosk'});
ok((await q(`select name from kiosk_app_devices where device_id='app-tk1'`))[0].name==='Niño kiosk','accented names kept');
// ---- page version + last page error + screenshot (2026-11-04) ----
await beat({device_id:'app-tk1',token:t1.token,page_version:'v2026-10-16d',page_error:'Uncaught TypeError: x is <b>null</b>',page_error_at:'2026-11-04T06:00:00Z'});
let PV=(await q(`select page_version,page_error,page_error_at from kiosk_app_devices where device_id='app-tk1'`))[0];
ok(PV.page_version==='v2026-10-16d','kiosk page version saved');
ok(PV.page_error==='Uncaught TypeError: x is bnull/b' && PV.page_error_at!==null,'last page error saved, < > stripped');
await beat({device_id:'app-tk1',token:t1.token,page_version:'<script>alert(1)</script>'});
ok((await q(`select page_version v from kiosk_app_devices where device_id='app-tk1'`))[0].v==='v2026-10-16d','junk version ignored (old one kept)');
await beat({device_id:'app-tk1',token:t1.token,page_error:'x'.repeat(5000)});
ok((await q(`select length(page_error) n from kiosk_app_devices where device_id='app-tk1'`))[0].n<=300,'long error cut to 300');
await beat({device_id:'app-tk1',token:t1.token});
ok((await q(`select page_error e from kiosk_app_devices where device_id='app-tk1'`))[0].e!==null,'a report without an error keeps the last error');
r=(await q(`select public.kiosk_app_command('123456','app-tk1','screenshot','') r`))[0].r; ok(r.ok===true,'screenshot command accepted');
const JPG='/9j/'+'A'.repeat(2000);
r=(await q(`select public.kiosk_app_shot_put('app-tk1','guess',$1) r`,[JPG]))[0].r; ok(r.error==='token','shot with wrong secret refused');
ok((await q(`select count(*)::int n from kiosk_app_shots`))[0].n===0,'nothing stored on refusal');
r=(await q(`select public.kiosk_app_shot_put('app-tk1',$1,$2) r`,[t1.token,'hello<script>']))[0].r; ok(r.error==='not a jpeg','non-jpeg refused');
r=(await q(`select public.kiosk_app_shot_put('app-tk1',$1,$2) r`,[t1.token,'/9j/'+'A'.repeat(700001)]))[0].r; ok(r.error==='too big','over-size picture refused');
r=(await q(`select public.kiosk_app_shot_put('app-tk1',$1,$2) r`,[t1.token,JPG]))[0].r; ok(r.ok===true,'shot stored');
r=(await q(`select public.kiosk_app_shot_put('app-tk1',$1,$2) r`,[t1.token,JPG+'B']))[0].r;
ok((await q(`select count(*)::int n from kiosk_app_shots`))[0].n===1,'only the latest shot per tablet is kept');
r=(await q(`select public.kiosk_app_shot_get('000000','app-tk1') r`))[0].r; ok(r.error==='wrong passcode' && !r.jpeg,'shot needs the admin passcode');
r=(await q(`select public.kiosk_app_shot_get('123456','app-tk1') r`))[0].r; ok(r.jpeg===JPG+'B' && !!r.taken_at,'office gets the latest shot');
r=(await q(`select public.kiosk_app_shot_get('123456','app-none') r`))[0].r; ok(r.error==='no screenshot yet','no shot yet');
L=(await q(`select public.kiosk_app_list('123456') r`))[0].r; const LT=L.find(x=>x.device_id==='app-tk1');
ok(LT.page_version==='v2026-10-16d' && !!LT.page_error && !!LT.shot_at && !('jpeg' in LT),'list shows version, error, shot time (never the picture itself)');
r=await beat({device_id:'app-tk1',token:t1.token,battery:48,page_error:'later error',page_error_at:'2026-02-31T25:00:00Z'});
ok(!r.error && (await q(`select battery from kiosk_app_devices where device_id='app-tk1'`))[0].battery===48,'impossible error time never breaks the heartbeat');
ok((await q(`select page_error_at>now()-interval '1 minute' f from kiosk_app_devices where device_id='app-tk1'`))[0].f===true,'bad error time -> report time used');
await beat({device_id:'app-tk1',token:t1.token,page_error:'future',page_error_at:'2099-01-01T00:00:00Z'});
ok((await q(`select page_error_at<=now() f from kiosk_app_devices where device_id='app-tk1'`))[0].f===true,'error time never in the future');
await q(`select public.kiosk_app_forget('123456','app-tk1')`);
ok((await q(`select count(*)::int n from kiosk_app_shots where device_id='app-tk1'`))[0].n===0,'forget tablet also deletes its screenshot');
// ROLL-CALL PHONE (owner 2026-11-12): page = Job Monitoring -> no OFFLINE / NOT CHARGING, battery only 20% + 10%
const RC='https://seafordprojects-bit.github.io/rsr-engineering/monitoring/roll-call.html?site=Carmen';
ok((await q(`select public.kiosk_app_is_phone($1) a, public.kiosk_app_is_phone($2) b, public.kiosk_app_is_phone(null) c, public.kiosk_app_is_phone($3) d`,
   [RC,'https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Mandaue','https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?x=/monitoring/'])).map(x=>[x.a,x.b,x.c,x.d].join())[0]==='true,false,false,false',
   'phone = Job Monitoring page only (kiosk, empty, query trick = tablet)');
await q(`delete from sent`);
await beat({device_id:'app-ph1',name:'Carmen roll-call phone',battery:60,charging:false,screen_on:false,page_url:RC});
await q(`update kiosk_app_devices set unplugged_since=now()-interval '3 hours' where device_id='app-ph1'`);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone%'`))[0].n===0,'phone on battery 60%: no NOT CHARGING, no 50% step');
await beat({device_id:'app-ph1',battery:45,charging:false,page_url:RC}); await q(`select public.kiosk_app_tick()`);
await beat({device_id:'app-ph1',battery:28,charging:false,page_url:RC}); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone%'`))[0].n===0,'phone 45% / 28%: still quiet (no 50/30 steps)');
await beat({device_id:'app-ph1',battery:19,charging:false,page_url:RC}); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
let PH=(await q(`select msg from sent where msg like '%Carmen roll-call phone%'`)).map(x=>x.msg);
ok(PH.length===1 && /battery LOW 19%/.test(PH[0]),'phone 19%: one LOW alert');
await beat({device_id:'app-ph1',battery:9,charging:false,page_url:RC}); await q(`select public.kiosk_app_tick()`);
PH=(await q(`select msg from sent where msg like '%Carmen roll-call phone%'`)).map(x=>x.msg);
ok(PH.length===2 && /CRITICAL 9%/.test(PH[1]),'phone 9%: one CRITICAL alert');
await q(`update kiosk_app_devices set last_seen=now()-interval '5 hours' where device_id='app-ph1'`);
await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone%OFFLINE%'`))[0].n===0,'phone silent for hours (in the yard): no OFFLINE alert');
await beat({device_id:'app-ph1',battery:15,charging:true,page_url:RC}); await q(`select public.kiosk_app_tick()`);
ok((await q(`select batt_step from kiosk_app_devices where device_id='app-ph1'`))[0].batt_step===100 &&
   (await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone%' and (msg like '%ONLINE%' or msg like '%charging again%')`))[0].n===0,
   'phone charging: steps reset quietly, no back-ONLINE / charging-again message');
const PST=(await q(`select public.kiosk_app_status() r`))[0].r;
ok(!PST.some(x=>x.name==="Carmen roll-call phone") && PST.length>0,'dashboard charging banner leaves the phone out, tablets stay');
// phone stays a phone when it briefly shows another page or no page yet; a /kiosk/ page makes it a tablet again
await beat({device_id:'app-ph1',battery:15,charging:true,page_url:'https://seafordprojects-bit.github.io/rsr-engineering/index.html'});
await q(`update kiosk_app_devices set last_seen=now()-interval '3 hours' where device_id='app-ph1'`); await q(`select public.kiosk_app_tick()`);
await q(`update kiosk_app_devices set page_url=null, last_seen=now()-interval '3 hours' where device_id='app-ph1'`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone%OFFLINE%'`))[0].n===0 &&
   (await q(`select phone_mode from kiosk_app_devices where device_id='app-ph1'`))[0].phone_mode===true,'phone showing another RSR page / no page: still a phone, no OFFLINE');
const LP=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id==='app-ph1');
ok(LP && LP.phone===true,'Tablets page list marks it as phone');
// weak charger on the phone: plugged in but not taking charge 15 min -> one alert
await beat({device_id:'app-ph1',battery:40,charging:true,charge_state:'discharging',page_url:RC});
await q(`update kiosk_app_devices set weak_since=now()-interval '20 minutes' where device_id='app-ph1'`);
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Carmen roll-call phone is PLUGGED IN but NOT taking charge%'`))[0].n===1,'phone weak charger: one alert');
await beat({device_id:'app-ph1',battery:50,charging:true,page_url:'https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Carmen'});
await q(`select public.kiosk_app_tick()`);
ok((await q(`select phone_mode from kiosk_app_devices where device_id='app-ph1'`))[0].phone_mode===false,'re-pointed to /kiosk/ = tablet again');
await q(`delete from kiosk_app_devices where device_id='app-ph1'`);
await q(`delete from sent`);

// ===================== BUILD-6 (2026-11-16) =====================
{
await q(`delete from sent`);
const B6='app-b6tab', MAN=`https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Mandaue`;
await beat({device_id:B6,name:'Mandaue Kiosk',battery:90,charging:true,screen_on:true,page_url:MAN,kiosk_device_id:'kd-1',net_type:'wifi',
            sim_operator:'GOMO<script>',sim_state:'ready',sms_ok:true,mobile_ok:true,mobile_signal:3});
let D=(await q(`select * from kiosk_app_devices where device_id=$1`,[B6]))[0];
ok(D.net_type==='wifi' && D.sim_operator==='GOMOscript' && D.sim_state==='ready' && D.sms_ok===true && D.mobile_signal===3,'beat saves connection + SIM info (cleaned)');
// stuck punches from the kiosk page's own report
await q(`insert into kiosk_health(device_id, stuck_count, queue_length, stuck_details, offline_queue_length) values ('kd-1',1,3,'[{"name":"Juan","date":"2026-11-16","times":"in 07:58 AM","reason":"server rejected"}]',2)`);
let LB=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===B6);
ok(LB.punches && LB.punches.stuck===1 && LB.punches.queue===3 && LB.punches.offline_queue===2 && LB.punches.stuck_details[0].name==='Juan','list shows waiting + stuck punches with names');
ok(LB.net.type==='wifi' && LB.net.down_today_min===0 && Array.isArray(LB.net.periods),'list shows connection, no downtime yet');
ok(LB.sim.operator==='GOMOscript' && LB.sim.load===null && LB.sim.texts.length===0,'list shows SIM card, no load yet');
// Wi-Fi down -> mobile data: a period opens; 30 min later one alert; back on Wi-Fi closes it + one message
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'mobile'});
ok((await q(`select count(*)::int n from kiosk_app_conn where device_id=$1 and kind='mobile' and ended_at is null`,[B6]))[0].n===1,'leaving Wi-Fi opens a downtime period');
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'mobile'});
ok((await q(`select count(*)::int n from kiosk_app_conn where device_id=$1`,[B6]))[0].n===1,'same state: no second period');
await q(`update kiosk_app_devices set net_since=now()-interval '35 minutes' where device_id=$1`,[B6]);
await q(`update kiosk_app_conn set started_at=now()-interval '35 minutes' where device_id=$1`,[B6]);
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
// mobile-data alerts only 6 AM - 10 PM Manila: before / after that the test expects none (it ran at 5:27 AM once)
const WK=(await q(`select extract(hour from now() at time zone 'Asia/Manila')::int h`))[0].h, IN_WORK = WK>=6 && WK<22;
ok((await q(`select count(*)::int n from sent where msg like '%Mandaue Kiosk is on MOBILE DATA for 35 min%'`))[0].n===(IN_WORK?1:0),'on mobile data 30+ min: one alert (6 AM - 10 PM)');
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'wifi'});
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from sent where msg like '%Mandaue Kiosk is back on Wi-Fi. It was on mobile data 35 min%'`))[0].n===(IN_WORK?1:0),'back on Wi-Fi: one message with how long');
LB=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===B6);
ok(LB.net.down_7d_min>=34 && LB.net.down_7d_min<=36 && LB.net.periods[0].kind==='mobile' && LB.net.periods[0].to,'downtime 7 days counts the closed period');
// outage reported by the tablet when it is back -> closed offline period
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'wifi',outage:{minutes:12,reason:'Wi-Fi off / not connected',from:'x',to:'y'}});
ok((await q(`select count(*)::int n from kiosk_app_conn where device_id=$1 and kind='offline' and ended_at is not null and reason like 'Wi-Fi off%'`,[B6]))[0].n===1,'offline outage becomes a closed period');
// mobile data per day: only today and 2 days before, bad keys ignored, never lowered
const td=(await q(`select to_char((now() at time zone 'Asia/Manila')::date,'YYYY-MM-DD') d`))[0].d;
const old=(await q(`select to_char((now() at time zone 'Asia/Manila')::date-10,'YYYY-MM-DD') d`))[0].d;
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,mobile_days:{[td]:52428800,[old]:999,'2026-02-30':5,'x':1}});
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,mobile_days:{[td]:1000}});
let DD=await q(`select day::text, bytes::bigint from kiosk_app_data_days where device_id=$1`,[B6]);
ok(DD.length===1 && DD[0].day===td && Number(DD[0].bytes)===52428800,'data days: today only, bad dates ignored, never lowered');
// telco texts
const tok=TOK[B6];
const sms=async (from, body, at) => (await q(`select public.kiosk_app_sms_put($1,$2,$3,$4,$5) r`,[B6,tok,from,body,at||null]))[0].r;
ok((await sms('GOMO','x')).ok && true,'text accepted with the tablet secret');
ok((await q(`select public.kiosk_app_sms_put($1,'bad','GOMO','hi',null) r`,[B6]))[0].r.error==='token','text with a wrong secret refused');
ok((await sms('+639171234567','Hi boss, utang nako')).ignored===true && (await q(`select count(*)::int n from kiosk_app_sms where body like 'Hi boss%'`))[0].n===0,'personal number text never stored');
ok((await sms('09171234567','hello')).ignored===true,'personal number (09..) never stored');
await q(`delete from kiosk_app_sms`);
let rr=await sms('GOMO','You have successfully registered to GO+99 with 25GB data valid for 30 days. Thank you!');
ok(rr.ok,'load text accepted');
ok((await sms('GOMO','You have successfully registered to GO+99 with 25GB data valid for 30 days. Thank you!')).duplicate===true,'same text again = duplicate, not a second load');
let LD=await q(`select * from kiosk_app_loads where device_id=$1`,[B6]);
ok(LD.length===1 && Number(LD[0].gb)===25 && LD[0].source==='text','load text -> load recorded by itself (25 GB)');
const exp30=(await q(`select ((now() at time zone 'Asia/Manila')::date + 30)::text d`))[0].d;
ok((await q(`select expires_on::text e from kiosk_app_loads where device_id=$1`,[B6]))[0].e===exp30,'valid for 30 days -> expiry = load day + 30');
await sms('DITO','Your 365-day promo is valid until Nov 16, 2027. You have successfully subscribed. Data: 1.5GB');
ok((await q(`select expires_on::text e, gb from kiosk_app_loads where device_id=$1 order by id desc limit 1`,[B6]))[0].e==='2027-11-16','valid until Nov 16, 2027 read');
await sms('GOMO','Your data promo will expire on 12/20/2026. Reload now to keep surfing.');
await sms('GOMO','Your GO+99 promo has expired. Reload now.');
await sms('GOMO','Your data is running low. Only 500MB left.');
ok((await sms('SHOPEE','11.11 sale! Free shipping')).ignored===true,'shop sender never stored');
ok((await sms('GCash','Your OTP is 123456')).ignored===true,'GCash / bank code never stored');
await sms('GOMO','Congrats! You received 1GB FREE data valid for 3 days.');
await sms('8080','Get 50GB! Promo valid until Nov 30, 2026. Dial *143# now.');
await sms('DITO','You received P50 load from 09171234567 via Pasaload.');
let K=(await q(`select kind from kiosk_app_sms where device_id=$1 order by id`,[B6])).map(x=>x.kind).join(',');
ok(K==='load,load,expiring,expired,low,other,other,other','texts sorted; freebie, ad and pasaload are "other" ('+K+')');
ok((await q(`select count(*)::int n from kiosk_app_loads where device_id=$1`,[B6]))[0].n===2,'freebie / pasaload never become a load');
ok((await q(`select body from kiosk_app_sms where body like '%Pasaload%'`))[0].body.includes('09*********') ,'a person\'s number inside a telco text is masked');
// instant (owner 2026-11-16): the Telegram goes out inside kiosk_app_sms_put, no tick needed
let SM=(await q(`select msg from sent order by id`)).map(x=>x.msg);
ok(SM.some(m=>m.includes('LOAD RECEIVED (GOMOscript text') && m.includes(': 25 GB, expires')),'Telegram: load received with GB, at once (no tick)');
ok(SM.some(m=>m.includes('(EXPIRED,')) && SM.some(m=>m.includes('(expiring,')) && SM.some(m=>m.includes('(data low,')),'Telegram: expired / expiring / low texts');
ok(!SM.some(m=>m.includes('SHOPEE') || m.includes('11.11') || m.includes('50GB') || m.includes('FREE') || m.includes('Pasaload')),'ads, freebies, pasaload never sent to Telegram');
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(!(await q(`select msg from sent`)).some(x=>x.msg.includes(' text (') || x.msg.includes('LOAD RECEIVED')),'texts sent once (tick never resends)');
// leftover: a text that was stored but not yet sent (e.g. older server) goes out on the next tick, once
await q(`insert into kiosk_app_sms (device_id, sender, body, received_at, kind) values ($1,'GOMO','Your data is running low. Only 100MB left.', now(), 'low')`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('Only 100MB')).length===1,'leftover text sent by the tick, once');
ok((await q(`select public.kiosk_app_sms_alert(id) r from kiosk_app_sms where body like '%Only 100MB%'`))[0].r===false,'alert on an already-sent text does nothing');
// a broken Telegram sender never loses a text: the put still saves it, the tick sends it later
await q(`alter function public.kiosk_alert_send(text) rename to kiosk_alert_send_x`);
ok((await sms('GOMO','Your data is running low. Only 7MB left.')).ok===true && (await q(`select notified from kiosk_app_sms where body like '%Only 7MB%'`))[0].notified===false,'Telegram broken: text still saved, left for the tick');
await q(`alter function public.kiosk_alert_send_x(text) rename to kiosk_alert_send`);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('Only 7MB')).length===1,'tick sends it once Telegram works again');
// OTP for the telco app: Telegram AT ONCE (owner 2026-11-16), on the Tablets page 15 min, never a load, then deleted
await q(`delete from sent`);
await sms('DITO','Your DITO OTP is 482913. Do not share this code with anyone.');
let OT=(await q(`select msg from sent`)).map(x=>x.msg).filter(m=>m.includes('482913'));
ok(OT.length===1 && OT[0].includes('CODE: 482913'),'OTP sent to Telegram at once with the code ('+OT[0]+')');
await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('482913')).length===1,'OTP sent once (tick never resends)');
ok((await sms('DITO','Your DITO OTP is 482913. Do not share this code with anyone.')).duplicate===true && (await q(`select msg from sent`)).filter(x=>x.msg.includes('482913')).length===1,'app re-send of the same OTP: no second Telegram');
let SI=(await q(`select public.kiosk_app_sim_info($1) r`,[B6]))[0].r;
ok(SI.otp && SI.otp.code==='482913' && !SI.texts.some(x=>x.body.includes('482913')),'OTP shown on its own on the SIM card');
await q(`update kiosk_app_sms set created_at=now()-interval '16 minutes' where body like '%482913%'`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select count(*)::int n from kiosk_app_sms where body like '%482913%'`))[0].n===0 && (await q(`select public.kiosk_app_sim_info($1) r`,[B6]))[0].r.otp===null,'OTP deleted after 15 min');
// a load / expiry text ending with "never share your OTP" is NOT a code (review 2026-11-16)
await sms('DITO','You have successfully registered to Level-Up 99, 25GB valid until 11/20/2026. DITO will never ask for your OTP.');
ok((await q(`select kind from kiosk_app_sms where body like '%Level-Up 99%'`))[0].kind==='load','load text with an OTP warning stays a load');
await sms('GOMO','Your promo will expire on 12/20/2026. Never share your PIN with anyone.');
ok((await q(`select kind from kiosk_app_sms where body like '%Never share your PIN%'`))[0].kind==='expiring','expiry text with a PIN warning stays expiring');
await sms('GOMO','On 11/16/2026 your verification code is 771204. Do not share.');
SI=(await q(`select public.kiosk_app_sim_info($1) r`,[B6]))[0].r;
ok(SI.otp && SI.otp.code==='771204','the code next to "code is" is shown, not the date');
await sms('DITO','551177 is your DITO one-time PIN.');
ok((await q(`select kind from kiosk_app_sms where body like '551177%'`))[0].kind==='otp','"551177 is your ... PIN" is a code');
// a code that reached the server late (tablet was offline) still shows 15 min from when it arrived
await q(`delete from sent`);
await sms('DITO','Your OTP is 909090.', new Date(Date.now()-40*60000).toISOString().replace(/\.\d+Z$/,'Z'));   // the app's format: no milliseconds
ok(!(await q(`select msg from sent`)).some(x=>x.msg.includes('909090')),'late code (40 min old) never sent to Telegram as "use it now"');
SI=(await q(`select public.kiosk_app_sim_info($1) r`,[B6]))[0].r;
ok(SI.otp && SI.otp.code==='909090','late code still shown (15 min from server receive time)');
await q(`delete from kiosk_app_sms where kind='otp' or body like '%Level-Up 99%' or body like '%Never share your PIN%'`);
await q(`delete from kiosk_app_loads where device_id=$1 and created_at > now() - interval '1 minute' and gb=25 and expires_on='2026-11-20'`,[B6]);
// parser edge cases
const P=async (b)=>(await q(`select public.kiosk_app_parse_load($1,'2026-11-16') r`,[b]))[0].r;
ok((await P('Bad date 02/30/2027 until')).expires_on===null,'impossible date never breaks parsing');
ok((await P('Registered 500MB valid until 16 Dec 2026')).expires_on==='2026-12-16','16 Dec 2026 read');
ok(Math.abs((await P('Registered 500MB')).gb-0.49)<0.01,'MB counted as GB');
ok((await P('valid until Jan 5, 2020')).expires_on===null,'date before the load day ignored');
// owner records a load (screenshot / typed)
await q(`delete from kiosk_app_loads; delete from kiosk_app_sms`);
let R=(await q(`select public.kiosk_app_load_add('000000',$1,'{"load_date":"2026-11-16"}') r`,[B6]))[0].r; ok(R.error==='wrong passcode','record load: wrong passcode');
R=(await q(`select public.kiosk_app_load_add('123456',$1,$2) r`,[B6,JSON.stringify({load_date:'2099-01-01'})]))[0].r; ok(!!R.error,'record load: future date refused');
R=(await q(`select public.kiosk_app_load_add('123456',$1,$2) r`,[B6,JSON.stringify({load_date:td,expires_on:'2020-01-01'})]))[0].r; ok(!!R.error,'record load: expiry before load refused');
R=(await q(`select public.kiosk_app_load_add('123456',$1,$2) r`,[B6,JSON.stringify({load_date:td,gb:'abc'})]))[0].r; ok(!!R.error,'record load: bad GB refused');
R=(await q(`select public.kiosk_app_load_add('123456',$1,$2) r`,[B6,JSON.stringify({load_date:td,shot:'<img>'})]))[0].r; ok(!!R.error,'record load: non-JPEG screenshot refused');
R=(await q(`select public.kiosk_app_load_add('123456',$1,$2) r`,[B6,JSON.stringify({provider:'GOMO',promo:'GO+99 <b>',gb:'25',load_date:td,expires_on:exp30,source:'screenshot',shot:'/9j/AAAA'})]))[0].r;
ok(R.ok===true,'record load from screenshot saved');
LB=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===B6);
ok(LB.sim.load && LB.sim.load.promo==='GO+99 b' && LB.sim.load.has_shot===true && LB.sim.load.days_left===30 && LB.sim.load.used_mb===50,'SIM card: load, proof, days left, data used since load');
ok((await q(`select public.kiosk_app_load_shot_get('123456',$1) r`,[B6]))[0].r.jpeg==='/9j/AAAA','proof screenshot readable with passcode');
ok((await q(`select public.kiosk_app_load_shot_get('1',$1) r`,[B6]))[0].r.error==='wrong passcode','proof needs passcode');
// SIM provider + closing rule
R=(await q(`select public.kiosk_app_sim_set('123456',$1,'gomo',null) r`,[B6]))[0].r;
ok(R.ok && (await q(`select sim_provider, sim_close_days from kiosk_app_devices where device_id=$1`,[B6]))[0].sim_close_days===365,'GOMO: closes after 365 days by default');
ok((await q(`select public.kiosk_app_sim_set('123456',$1,'DITO',5) r`,[B6]))[0].r.error,'closing days under 30 refused');
const mh=(await q(`select extract(hour from now() at time zone 'Asia/Manila')::int h`))[0].h;
if (mh>=8 && mh<20) {
  // expiry reminders: 3 days before -> one message; nothing again; expired -> one message
  await q(`update kiosk_app_loads set expires_on=(now() at time zone 'Asia/Manila')::date+3 where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  SM=(await q(`select msg from sent`)).map(x=>x.msg);
  ok(SM.filter(m=>m.includes('load expires in 3 days')).length===1,'expiry: 3 days before, once');
  await q(`update kiosk_app_loads set expires_on=(now() at time zone 'Asia/Manila')::date where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('load EXPIRED today')).length===1,'expired today: once');
  // long load: 30-day reminder, not the 7-day one at the same time (fresh reminders, as for a new load)
  await q(`update kiosk_app_devices set sim_alerts='{}' where device_id=$1`,[B6]);
  await q(`update kiosk_app_loads set load_date=(now() at time zone 'Asia/Manila')::date-300, expires_on=(now() at time zone 'Asia/Manila')::date+25 where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
  SM=(await q(`select msg from sent`)).map(x=>x.msg);
  ok(SM.filter(m=>m.includes('load expires in 25 days')).length===1,'365-day load: 30-day reminder');
  // number closing: GOMO 365 days since the last load -> 30 then 7 days before
  ok(!SM.some(m=>m.includes('number closes')),'closing not yet (65 days left)');
  await q(`update kiosk_app_loads set load_date=(now() at time zone 'Asia/Manila')::date-340 where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('number closes in 25 days')).length===1,'number closing: 30-day warning once');
  await q(`update kiosk_app_loads set load_date=(now() at time zone 'Asia/Manila')::date-360 where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('NUMBER WILL CLOSE in 5 days')).length===1,'number closing: 7-day warning once');
  // 80% data used
  await q(`update kiosk_app_loads set gb=0.05 where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('(80%+)')).length===1,'80% of the data used: once');
  // a NEW load starts fresh reminders
  await q(`select public.kiosk_app_load_add('123456',$1,$2)`,[B6,JSON.stringify({load_date:td,expires_on:(await q(`select ((now() at time zone 'Asia/Manila')::date+2)::text d`))[0].d,source:'typed'})]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('load expires in 2 days')).length===1,'new load: its own reminders');
  const maxId=(await q(`select max(id)::text m from kiosk_app_loads`))[0].m;
  ok(Object.keys((await q(`select sim_alerts from kiosk_app_devices where device_id=$1`,[B6]))[0].sim_alerts).every(k=>k.endsWith(':'+maxId)),'old load reminders cleaned out');
  // no load recorded at all -> one reminder this month
  await q(`delete from kiosk_app_loads where device_id=$1`,[B6]); await q(`update kiosk_app_devices set sim_alerts='{}' where device_id=$1`,[B6]);
  await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
  ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('no load recorded yet for its GOMO SIM')).length===1,'no load recorded: one reminder a month');
} else { console.log('SKIP SIM reminder tests (run between 8 AM and 8 PM Manila)'); }
// "I just loaded": no text in 30 min -> ask for the screenshot, once; a text in time -> nothing
await q(`delete from kiosk_app_loads where device_id=$1`,[B6]);
await q(`select public.kiosk_app_load_wait('123456',$1)`,[B6]);
await q(`update kiosk_app_devices set load_wait_from=now()-interval '31 minutes' where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('no GOMO text reached the tablet in 30 min')).length===1,'no load text after "I just loaded": asks for the screenshot once');
await q(`select public.kiosk_app_load_wait('123456',$1)`,[B6]);
await sms('GOMO','You have successfully registered to GO+50 with 10GB valid for 7 days.');
await q(`update kiosk_app_devices set load_wait_from=now()-interval '31 minutes' where device_id=$1`,[B6]);
await q(`update kiosk_app_loads set created_at=now() where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(!(await q(`select msg from sent`)).some(x=>x.msg.includes('no GOMO text reached')),'load text came in time: no screenshot request');
// mobile data not working 30 min -> one alert; works again with no load -> asks for the screenshot
await q(`delete from kiosk_app_loads where device_id=$1`,[B6]);
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'wifi',mobile_ok:false,sim_state:'ready'});
await q(`update kiosk_app_devices set mobile_bad_since=now()-interval '40 minutes' where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('mobile data is NOT working')).length===1,'mobile data not working 30 min: one alert');
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,net_type:'wifi',mobile_ok:true});
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('mobile data works again') && x.msg.includes('send the screenshot')).length===1,'works again without a load text: asks for the screenshot');
// set Wi-Fi: validated, password never logged, removed on ack
R=(await q(`select public.kiosk_app_command('123456',$1,'set_wifi',$2) r`,[B6,JSON.stringify({ssid:'RSR "x"',pass:'12345678'})]))[0].r; ok(!!R.error,'Wi-Fi name with quotes refused');
R=(await q(`select public.kiosk_app_command('123456',$1,'set_wifi',$2) r`,[B6,JSON.stringify({ssid:'RSR Mandaue',pass:'short'})]))[0].r; ok(!!R.error,'Wi-Fi password under 8 refused');
R=(await q(`select public.kiosk_app_command('123456',$1,'set_wifi','not json') r`,[B6]))[0].r; ok(!!R.error,'unreadable Wi-Fi details refused');
R=(await q(`select public.kiosk_app_command('123456',$1,'set_wifi',$2) r`,[B6,JSON.stringify({ssid:'RSR Mandaue',pass:'s3cretPass!'})]))[0].r; ok(R.ok,'Set Wi-Fi queued');
ok(!(await q(`select event from kiosk_app_events where device_id=$1`,[B6])).some(x=>x.event.includes('s3cretPass')),'password never in the event log');
ok(!JSON.stringify((await q(`select public.kiosk_app_list('123456') r`))[0].r).includes('s3cretPass'),'password never in the Tablets page list');
rr=await beat({device_id:B6,battery:90,charging:true,page_url:MAN});
ok(rr.cmd==='set_wifi' && JSON.parse(rr.arg).pass==='s3cretPass!' && JSON.parse(rr.arg).switch===true,'tablet receives the Wi-Fi details');
await q(`select public.kiosk_app_ack($1,$2,$3,'done: added RSR Mandaue')`,[B6,TOK[B6],rr.cmd_id]);
ok((await q(`select cmd_arg from kiosk_app_devices where device_id=$1`,[B6]))[0].cmd_arg===null,'password removed from the server after the tablet confirms');
await q(`select public.kiosk_app_command('123456',$1,'set_wifi',$2)`,[B6,JSON.stringify({ssid:'RSR Mandaue',pass:'s3cretPass!'})]);
await q(`update kiosk_app_devices set cmd_at=now()-interval '31 minutes' where device_id=$1`,[B6]); await q(`select public.kiosk_app_tick()`);
ok((await q(`select cmd_arg from kiosk_app_devices where device_id=$1`,[B6]))[0].cmd_arg===null,'unclaimed Wi-Fi password removed after 30 min');
R=(await q(`select public.kiosk_app_command('123456',$1,'retry_punches','') r`,[B6]))[0].r; ok(R.ok,'Retry stuck punches command accepted');
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,event:'screen on failed'});
ok((await q(`select count(*)::int n from kiosk_app_events where device_id=$1 and event='screen on failed'`,[B6]))[0].n===1,'"screen on failed" event logged');
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).some(x=>x.msg.includes('screen did NOT turn on by itself')),'"screen on failed" goes to Telegram');
await q(`delete from sent`);
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,event:'screen woken by phone call'});
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('screen woken by your phone call')).length===1,'call wake: Telegram AT ONCE from the report (no tick needed)');
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(!(await q(`select msg from sent`)).some(x=>x.msg.includes('phone call')),'call wake: the tick does not send it a second time');
await q(`update kiosk_app_events set at=now()-interval '20 seconds' where device_id=$1 and event='screen woken by phone call'`,[B6]);
await q(`delete from sent`);
await beat({device_id:B6,battery:90,charging:true,page_url:MAN,event:'screen woken by phone call'});
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('phone call')).length===1,'second call: its own Telegram at once (every call)');
// downtime: an outage reported for time already on mobile data is counted once
await q(`delete from kiosk_app_conn where device_id=$1`,[B6]);
await q(`insert into kiosk_app_conn(device_id,kind,started_at,ended_at) values ($1,'mobile',now()-interval '3 hours',now()-interval '10 minutes'),($1,'offline',now()-interval '2 hours 10 minutes',now()-interval '10 minutes')`,[B6]);
ok((await q(`select public.kiosk_app_down_min($1, now()-interval '1 day') m`,[B6]))[0].m===170,'overlapping periods counted once (170 min)');
// an open mobile period of a silent tablet stops counting 2 min after its last report
await q(`delete from kiosk_app_conn where device_id=$1`,[B6]);
await q(`insert into kiosk_app_conn(device_id,kind,started_at) values ($1,'mobile',now()-interval '5 hours')`,[B6]);
await q(`update kiosk_app_devices set last_seen=now()-interval '4 hours' where device_id=$1`,[B6]);
ok((await q(`select public.kiosk_app_down_min($1, now()-interval '1 day') m`,[B6]))[0].m===62,'silent tablet: open period stops at last report + 2 min');
await q(`delete from kiosk_app_conn where device_id=$1`,[B6]); await q(`update kiosk_app_devices set last_seen=now() where device_id=$1`,[B6]);
// BROWNOUT (grid tablet): charger and Wi-Fi lost together -> brownout wording; offline after that -> brownout reason
await q(`update kiosk_app_devices set power_windows=null, unplugged_alerted=false, unplugged_alerted_at=null, offline_alerted_at=null, offline_first_at=null where device_id=$1`,[B6]);
await beat({device_id:B6,battery:80,charging:false,page_url:MAN,net_type:'mobile',wifi:false});
await q(`update kiosk_app_devices set unplugged_since=now()-interval '6 minutes' where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
const mh2=(await q(`select extract(hour from now() at time zone 'Asia/Manila')::int h`))[0].h;
ok((await q(`select msg from sent`)).some(x=>x.msg.includes('POSSIBLE BROWNOUT') && x.msg.includes('reporting on mobile data') && x.msg.includes('Battery 80%')),'brownout: charger + Wi-Fi lost together');
await q(`update kiosk_app_devices set unplugged_alerted_at=now()-interval '35 minutes' where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(!(await q(`select msg from sent`)).some(x=>x.msg.includes('BROWNOUT')),'brownout update not after 35 min');
await q(`update kiosk_app_devices set unplugged_alerted_at=now()-interval '61 minutes' where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).filter(x=>x.msg.includes('BROWNOUT') && x.msg.includes('Updates every hour')).length===1,'brownout update every hour');
await q(`update kiosk_app_devices set last_seen=now()-interval '15 minutes', sched_on=null, sched_off=null where device_id=$1`,[B6]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
if (mh2>=6 && mh2<22) ok((await q(`select msg from sent`)).some(x=>x.msg.includes('is OFFLINE') && x.msg.includes('possible BROWNOUT')),'offline after unplugged: brownout reason');
await beat({device_id:B6,battery:79,charging:true,page_url:MAN,net_type:'wifi',wifi:true});
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok((await q(`select msg from sent`)).some(x=>x.msg.includes('Mandaue Kiosk is charging again')),'power back: charging again message');
await q(`update kiosk_app_devices set offline_first_at=null, offline_alerted_at=null where device_id=$1`,[B6]);
// a Wi-Fi password is only handed to a tablet that confirmed its secret
await q(`select public.kiosk_app_command('123456',$1,'set_wifi',$2)`,[B6,JSON.stringify({ssid:'X1',pass:'abcdefgh'})]);
await q(`update kiosk_app_devices set token_confirmed=false where device_id=$1`,[B6]);
ok(JSON.stringify(await beat({device_id:B6,battery:90,charging:true,page_url:MAN,token:''})).indexOf('abcdefgh')<0,'unconfirmed tablet never receives a Wi-Fi password');
await q(`update kiosk_app_devices set token_confirmed=true, cmd=null, cmd_arg=null where device_id=$1`,[B6]);
// forget removes build-6 rows too? (kept: loads are history) - tick cleanup keeps loads
await q(`delete from sent`);
}

// ---- BUILD-7 yard WiFi modem (owner 2026-11-17). Worked example Raffy can check by hand (1 GB = 1,073,741,824 bytes):
//  read 1: modem total 47,319,271 bytes (real 2026-11-17 figure)      -> starting point, used 0
//  owner records a 16 GB load                                           -> left 16.00 GB
//  read 2: total 47,319,271 + 1 GB                                      -> used 1.00 GB, left 15.00 -> "below 20 GB" at once
//  read 3: MODEM RESTARTED, total 0.5 GB (connect time went down)       -> +0.50 (all of it is new): used 1.50, left 14.50
//  read 4: total 0.5 GB + 4.5 GB = 5.0 GB                               -> +4.50: used 6.00, left 10.00 (not below 10: no alert)
//  read 5: total 5.0 GB + 0.01 GB                                       -> used 6.01, left 9.99 -> "below 10 GB"
//  read 6: total 5.01 GB + 5.2 GB                                       -> used 11.21, left 4.79 -> "below 5 GB, LOAD NOW" (one alert, not two)
//  owner loads 16 GB more (no-expiry data adds up)                      -> left 4.79 + 16 = 20.79, alerts start again
{
const G=1073741824, B7='app-b7tab', MAN='https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Carmen';
await beat({device_id:B7,name:'Carmen Kiosk',battery:90,charging:true,page_url:MAN,net_type:'wifi'});
await beat({device_id:B7,battery:90,charging:true,page_url:MAN,net_type:'wifi'});   // secret confirmed
const t0=Date.now()-50*60000; let n=0;
const at=()=>new Date(t0+(n++)*60000).toISOString().replace(/\.\d+Z$/,'Z');
const mread=async (m, extra) => { if (typeof m.total_bytes==='number') m.total_bytes=Math.round(m.total_bytes); return beat(Object.assign({device_id:B7,battery:90,charging:true,page_url:MAN,net_type:'wifi',modem:Object.assign({at:at(),host:'192.168.1.1'},m)}, extra||{})); };
const M=async()=>(await q(`select * from kiosk_app_modem where device_id=$1`,[B7]))[0];
const left=async()=>{ const m=await M(); return Math.round((Number(m.load_gb) - (Number(m.cum_bytes)-Number(m.load_cum))/G)*100)/100; };
const sentN=async(s)=>(await q(`select msg from sent where msg like $1`,['%'+s+'%'])).length;
const set=async(p,pc)=>(await q(`select public.kiosk_app_modem_set($1,$2,$3::jsonb) r`,[pc||'123456',B7,JSON.stringify(p)]))[0].r;
await q(`delete from sent`);
await mread({total_bytes:47319271,total_secs:21580,day_bytes:49282023,month_bytes:49282023,month_clear:'2026-11-17',inbox:12});
let m=await M();
ok(m && Number(m.cum_bytes)===0 && Number(m.last_total)===47319271 && m.inbox===12,'modem read 1: starting point only (used 0), inbox 12');
ok((await q(`select count(*)::int n from kiosk_app_modem_reads where device_id=$1`,[B7]))[0].n===1,'read saved');
ok((await set({add_gb:'16'},'000000')).error==='wrong passcode','record yard load: wrong passcode refused');
ok((await set({add_gb:'abc'})).error && (await set({add_gb:'0'})).error && (await set({add_gb:'16',load_date:'2099-01-01'})).error,'record yard load: bad GB / future date refused');
ok((await set({left_gb:'5'})).error==='record a load first','correct GB left needs a load first');
ok((await set({add_gb:'16'})).ok===true && await left()===16,'16 GB load recorded: left 16.00');
m=await M(); ok(m.test_until && Math.round((new Date(m.test_until)-new Date(m.test_from))/864e5)===13,'first load starts the 14-day TEST');
await mread({total_bytes:47319271+G,total_secs:22000,inbox:12});
ok(await left()===15,'read 2: used 1.00 GB, left 15.00');
ok(await sentN('below 20 GB')===1 && await sentN('about 15 GB left of 16 GB')===1,'below 20 GB: Telegram AT ONCE (owner: let it fire)');
await mread({total_bytes:0.5*G,total_secs:300,inbox:12});
m=await M(); ok(await left()===14.5 && m.restarts===1,'read 3: modem restarted -> +0.50 counted, left 14.50, restart counted');
await mread({total_bytes:5*G,total_secs:900,inbox:12});
ok(await left()===10 && await sentN('below 10 GB')===0,'read 4: left exactly 10.00: no "below 10" yet');
await mread({total_bytes:5.01*G,total_secs:960,inbox:12});
ok(await left()===9.99 && await sentN('below 10 GB')===1,'read 5: left 9.99 -> "below 10 GB" once');
await mread({total_bytes:5.01*G,total_secs:970,inbox:12});
ok(await sentN('below 10 GB')===1 && await sentN('below 20 GB')===1,'same level again: no repeat');
await mread({total_bytes:10.21*G,total_secs:2000,inbox:12});
ok(await left()===4.79 && await sentN('below 5 GB')===1 && await sentN('LOAD NOW')===1,'read 6: left 4.79 -> "below 5 GB, LOAD NOW" (one message)');
// old / repeated / bad readings
const before=Number((await M()).cum_bytes);
await beat({device_id:B7,battery:90,charging:true,page_url:MAN,modem:{at:new Date(t0).toISOString().replace(/\.\d+Z$/,'Z'),host:'192.168.1.1',total_bytes:99*G}});
ok(Number((await M()).cum_bytes)===before,'an older read is ignored');
await beat({device_id:B7,battery:90,charging:true,page_url:MAN,modem:{at:at(),total_bytes:'abc'}});
await beat({device_id:B7,battery:90,charging:true,page_url:MAN,modem:{at:at(),total_bytes:-5}});
ok(Number((await M()).cum_bytes)===before,'bad totals ignored');
await beat({device_id:B7,token:'wrong',battery:90,charging:true,page_url:MAN,modem:{at:at(),total_bytes:50*G}});
ok(Number((await M()).cum_bytes)===before,'reading with a wrong secret ignored');
await mread({total_bytes:10.21*G,total_secs:2100,inbox:12},{modem_err:'no modem found<script>'});
ok((await q(`select modem_err from kiosk_app_devices where device_id=$1`,[B7]))[0].modem_err==='no modem foundscript','modem error kept, cleaned');
await mread({total_bytes:10.21*G,total_secs:2200,inbox:12});
ok((await q(`select modem_err from kiosk_app_devices where device_id=$1`,[B7]))[0].modem_err===null,'good read clears the error');
ok((await q(`select host from kiosk_app_modem where device_id=$1`,[B7]))[0].host==='192.168.1.1','host stays the modem address');
// second load adds to what is left (Magic Data has no expiry)
ok((await set({add_gb:'16'})).ok && await left()===20.79,'second 16 GB load: 4.79 + 16 = 20.79 left');
m=await M(); ok(m.alerted_gb===null && m.restarts===0,'new load: alerts and restart count start again');
ok(Math.round((new Date(m.test_until)-new Date(m.test_from))/864e5)===13,'second load does not restart the test');
await mread({total_bytes:10.22*G,total_secs:2300,inbox:12});
ok(await sentN('of 20.79 GB')===0,'20.78 left: no alert');
await mread({total_bytes:11.22*G,total_secs:2400,inbox:12});
ok(await sentN('of 20.79 GB (below 20 GB)')===1,'below 20 again after the new load');
// correct GB left (seen in the Smart app)
ok((await set({left_gb:'12.5'})).ok && await left()===12.5,'owner corrects GB left to 12.50');
await mread({total_bytes:11.23*G,total_secs:2500,inbox:12});
ok(await sentN('about 12.5 GB left')===0,'corrected figure under 20: not alerted again');
await mread({total_bytes:13.73*G,total_secs:2600,inbox:12});
ok(await left()===9.99 && await sentN('(below 10 GB)')===2,'then below 10 alerts as usual');
// texts in the modem: only the count
await q(`delete from sent`);
await mread({total_bytes:13.73*G,total_secs:2700,inbox:13});
ok(await sentN('received 1 new text (13 in its inbox)')===1,'new text in the modem: Telegram (count only)');
await mread({total_bytes:13.73*G,total_secs:2800,inbox:13});
ok(await sentN('new text')===1,'same count: no repeat');
await mread({total_bytes:13.73*G,total_secs:2900,inbox:455});
await mread({total_bytes:13.73*G,total_secs:3000,inbox:456});
ok(await sentN('inbox is almost full')===1,'inbox almost full: once');
await mread({total_bytes:13.73*G,total_secs:3100});
ok((await M()).inbox===456,'inbox not answered (locked): last count kept, no alert');
// Tablets page
let LM=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===B7);
ok(LM.modem && Number(LM.modem.left_gb)===9.99 && LM.modem.mode==='test' && LM.modem.test_day===1 && LM.modem.test_days===14 && LM.modem.inbox===456,'Tablets page: GB left, TEST day 1 of 14, inbox');
ok((await q(`select public.kiosk_app_command('123456',$1,'read_modem','') r`,[B7]))[0].r.ok===true,'office button "Read modem" accepted');
// test length
ok((await set({test_days:'99'})).error && (await set({test_days:'x'})).error,'test days 0-60 only');
ok((await set({test_days:'7'})).ok,'test restarted for 7 days');
m=await M(); ok(Math.round((new Date(m.test_until)-new Date(m.test_from))/864e5)===6 && m.test_summary===false,'7-day test set');
// day parts at the report times (rows placed on a past day so the clock does not matter): night 0.10, 10-3 0.80, 3-7:10 0.30
const D=(await q(`select (now() at time zone 'Asia/Manila')::date - 3 as d`))[0].d;
const ds=(await q(`select to_char($1::date,'YYYY-MM-DD') s`,[D]))[0].s;
const B8='app-b8tab';
await q(`insert into kiosk_app_devices(device_id,name,token) values ($1,'Test Modem','t')`,[B8]);
await q(`insert into kiosk_app_modem(device_id,cum_bytes,load_gb,load_cum,load_date,load_at,test_from,test_until,test_summary)
         values ($1,${Math.round(1.2*G)},16,0,$2::date-1,now()-interval '4 days',$2::date-1,$2::date,false)`,[B8,D]);
for (const [d,tm,cum] of [[-1,'19:05',0],[0,'09:59',0.1],[0,'14:58',0.9],[0,'19:08',1.2]])
  await q(`insert into kiosk_app_modem_reads(device_id,at,total_bytes,cum_bytes) values ($1, (($2::date + $3::int) + $4::time) at time zone 'Asia/Manila', 0, $5)`,[B8,D,d,tm,Math.round(cum*G)]);
const PT=(await q(`select public.kiosk_app_modem_parts($1,$2::date) j`,[B8,D]))[0].j;
ok(Math.round(PT.night/G*100)===10 && Math.round(PT.am/G*100)===80 && Math.round(PT.pm/G*100)===30 && Math.round(PT.day/G*100)===120,'day parts: night 0.10, 10 AM-3 PM 0.80, 3-7:10 PM 0.30, day 1.20 GB');
let MS=(await q(`select public.kiosk_app_modem_msg($1,'summary') m`,[B8]))[0].m;
ok(MS.includes('TEST finished (2 days)') && MS.includes('average 0.6 GB a day') && MS.includes('highest 1.2 GB') && MS.includes('night (7:10 PM-10 AM) average 0.05 GB') && MS.includes('From now on: one report every Monday'),'test summary: day before the first read counts 0 ('+MS+')');
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok(await sentN('Test Modem - Yard WiFi TEST finished')===((await q(`select extract(hour from now() at time zone 'Asia/Manila')::int h`))[0].h>=7?1:0),'tick sends the summary once after the test ends (never before 7 AM)');
MS=(await q(`select public.kiosk_app_modem_msg($1,'test') m`,[B7]))[0].m;
ok(MS.includes('Carmen Kiosk - Yard WiFi TEST day 1 of 7') && MS.includes('GB left') && !MS.includes('?'),'evening TEST line, no unknown parts ('+MS+')');
MS=(await q(`select public.kiosk_app_modem_msg($1,'weekly') m`,[B7]))[0].m;
ok(MS.includes('Yard WiFi weekly: used') && MS.includes('GB left'),'weekly line ('+MS+')');
ok((await q(`select public.kiosk_app_modem_msg($1,'weekly') m`,['app-none']))[0].m===null,'no modem: no message');
// reads stopped for 2 days while the tablet still reports
await q(`update kiosk_app_modem set last_read_at=now()-interval '3 days' where device_id=$1`,[B7]);
await q(`update kiosk_app_devices set last_seen=now(), modem_err='no modem found' where device_id=$1`,[B7]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok(await sentN('Carmen Kiosk - the yard WiFi modem has not been read for 2 days (no modem found)')===1,'modem not read for 2 days: alert once');
await mread({total_bytes:13.74*G,total_secs:3200});
ok((await M()).read_fail_alerted===false,'read again: alert can come again later');
// review 2026-11-17: another modem / a huge jump / a restart the total did not show / never read / test 0
let c0=Number((await M()).cum_bytes);
await mread({host:'192.168.8.1',total_bytes:3*G,total_secs:50});
ok(Number((await M()).cum_bytes)===c0 && (await M()).host==='192.168.8.1','another modem (address changed): new starting point, nothing added');
await mread({host:'192.168.8.1',total_bytes:40*G,total_secs:60});
ok(Number((await M()).cum_bytes)===c0,'a jump over 30 GB in one read: new starting point, not counted');
await mread({host:'192.168.8.1',total_bytes:40*G+0.1*G,total_secs:100,month_bytes:Math.round(1*G),month_clear:'2026-11-01'});
c0=Number((await M()).cum_bytes);
// modem restarted between reads but its connect time is already higher again: total says +0.2, month counter says +1.2
await mread({host:'192.168.8.1',total_bytes:40*G+0.3*G,total_secs:5000,month_bytes:Math.round(2.2*G),month_clear:'2026-11-01'});
ok(Math.round((Number((await M()).cum_bytes)-c0)/G*100)===120,'restart hidden from the total: month counter adds the real 1.20 GB');
c0=Number((await M()).cum_bytes);
await mread({host:'192.168.8.1',total_bytes:40*G+0.5*G,total_secs:5100,month_bytes:Math.round(0.1*G),month_clear:'2026-12-01'});
ok(Math.round((Number((await M()).cum_bytes)-c0)/G*100)===20,'new month (counter cleared): the total is used (+0.20)');
const B9='app-b9tab';
await q(`insert into kiosk_app_devices(device_id,name,token,last_seen) values ($1,'Never Read','t',now())`,[B9]);
ok((await q(`select public.kiosk_app_modem_set('123456',$1,'{"test_days":"0"}') r`,[B9]))[0].r.ok===true,'test 0 before any load');
ok((await q(`select public.kiosk_app_modem_set('123456',$1,'{"add_gb":"16"}') r`,[B9]))[0].r.ok===true,'load recorded, modem never read');
ok((await q(`select test_until from kiosk_app_modem where device_id=$1`,[B9]))[0].test_until===null,'test 0 kept: the first load does not start the test');
await q(`update kiosk_app_modem set load_at=now()-interval '3 days' where device_id=$1`,[B9]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(await sentN('Never Read - the yard WiFi modem has not been read for 2 days')===1,'load recorded but the modem never read for 2 days: alert');
await q(`delete from kiosk_app_devices where device_id in ($1,$2)`,[B8,B9]); await q(`delete from kiosk_app_modem where device_id in ($1,$2)`,[B8,B9]);
await q(`delete from sent`);
}

// ---- battery wear (owner 2026-11-18). Worked example: new Tab A9 battery = 5100 mAh.
//  readings of 3,800 mAh: the average moves slowly from the first reading; after 30 readings 3,800 / 5,100 = 75% -> "wearing" (under 80%)
//  readings of 3,000 mAh pull it under 65% -> "WORN OUT, replace" (once); new battery 5,050 mAh -> back over 90% -> reset
{
const BW='app-bwtab', MAN='https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Carmen';
const bb=(x)=>beat(Object.assign({device_id:BW,battery:60,charging:true,page_url:MAN,batt_design_mah:5100,batt_health:'good',batt_cycles:212},x||{}));
await bb({name:'Batt Kiosk'}); await bb();
// one reading per 30 minutes is taken: rr() clears the 30-minute clock (as if 30 minutes passed)
const rr=async(x)=>{ await q(`update kiosk_app_devices set batt_cap_at=null where device_id=$1`,[BW]); return bb(x); };
const D=async()=>(await q(`select * from kiosk_app_devices where device_id=$1`,[BW]))[0];
const sentN=async(s)=>(await q(`select msg from sent where msg like $1`,['%'+s+'%'])).length;
await q(`delete from sent`);
let d=await D(); ok(d.batt_design_mah===5100 && d.batt_health==='good' && d.batt_cycles===212,'battery: design 5100 mAh, health good, 212 cycles saved');
await rr({batt_full_mah:'abc'}); await rr({batt_full_mah:900}); await rr({batt_full_mah:9000});
d=await D(); ok(d.batt_cap_n===0,'battery: odd readings (text, under 30% or over 130% of new) ignored');
await rr({batt_full_mah:3800}); await bb({batt_full_mah:3800});
ok((await D()).batt_cap_n===1,'two readings within 30 minutes: only one counted');
for (let i=0;i<28;i++) await rr({batt_full_mah:3800});
d=await D(); ok(d.batt_cap_n===29 && Number(d.batt_cap_mah)===3800 && await sentN('battery')===0,'29 readings: not judged yet');
let L=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===BW);
ok(L.batt_wear_pct===null && L.batt_cap_mah===null,'Tablets page: no battery-life figure before 30 readings');
await rr({batt_full_mah:3800});
ok(await sentN('Batt Kiosk - battery is wearing: a full charge holds about 75% of a new battery (3800 of 5100 mAh). Plan a battery replacement.')===1,'30th reading: 75% -> "battery is wearing" Telegram');
L=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===BW);
ok(L.batt_wear_pct===75 && L.batt_cap_mah===3800 && L.batt_cycles===212,'Tablets page: battery life 75%, 3800 mAh, 212 cycles');
await rr({batt_full_mah:3800});
ok(await sentN('battery is wearing')===1,'wearing alert sent once');
for (let i=0;i<20;i++) await rr({batt_full_mah:3000});   // 3800*0.95^20 + 3000*(1-0.95^20) = about 3287 = 64%
d=await D(); ok(Math.round(Number(d.batt_cap_mah)/51)<65 && await sentN('BATTERY WORN OUT')===1,'under 65% -> "WORN OUT, replace" once ('+Math.round(Number(d.batt_cap_mah))+' mAh)');
await rr({batt_full_mah:3000});
ok(await sentN('BATTERY WORN OUT')===1,'worn-out alert not repeated');
await q(`update kiosk_app_devices set batt_cap_mah=4400 where device_id=$1`,[BW]); await rr({batt_full_mah:4400});
ok((await D()).batt_wear_alerted===null,'new battery reading 86% (service-centre battery): alerts reset');
await bb({batt_health:'dead'});
ok(await sentN('Batt Kiosk - Android reports the battery as DEAD')===1,'Android says DEAD: Telegram');
await bb({batt_health:'dead'}); ok(await sentN('reports the battery as')===1,'dead alert once');
await bb({batt_health:'good'}); await bb({batt_health:'dead'}); await bb({batt_health:'good'}); await bb({batt_health:'dead'});
ok(await sentN('reports the battery as')===1,'battery flipping dead / good: at most one Telegram a day');
await q(`update kiosk_app_devices set batt_bad_at=now()-interval '25 hours' where device_id=$1`,[BW]); await bb({batt_health:'over_voltage'});
ok(await sentN('OVER VOLTAGE. Check the charger and cable first')===1,'over voltage: check the charger (next day)');
await bb({batt_health:'good'}); ok((await D()).batt_bad_alerted===false,'health good again: reset');
// a single odd FIRST reading does not decide: plain average for the first 30 (1600 + 29 x 4700 = about 4597 = 90%)
await q(`update kiosk_app_devices set batt_cap_mah=null, batt_cap_n=0, batt_wear_alerted=null where device_id=$1`,[BW]); await q(`delete from sent`);
await rr({batt_full_mah:1600}); for (let i=0;i<29;i++) await rr({batt_full_mah:4700});
ok(await sentN('battery is wearing')===0 && Math.round(Number((await D()).batt_cap_mah))===4597,'one low first reading: no false "wearing" (average 4597 mAh = 90%)');
await bb({batt_health:'<script>'}); ok((await D()).batt_health==='good','unknown health text ignored');
await q(`delete from kiosk_app_devices where device_id=$1`,[BW]); await q(`delete from sent`);
}

// ---- holiday sleep + power log (owner 2026-11-19) ----
{
const HS='app-hstab', MAN='https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Carmen';
const hb=(x)=>beat(Object.assign({device_id:HS,battery:80,charging:false,page_url:MAN},x||{}));
let r0=await hb({name:'Holiday Kiosk'}); await hb();
const D=async()=>(await q(`select * from kiosk_app_devices where device_id=$1`,[HS]))[0];
const sentN=async(s)=>(await q(`select msg from sent where msg like $1`,['%'+s+'%'])).length;
await q(`delete from sent`);
// power log: the tablet's notes (taken even offline) become periods
const T=Date.now(), m=60000;
await hb({power_events:[{kind:'off',at:T-300*m,batt:92},{kind:'on',at:T-240*m,batt:85},{kind:'off',at:T-120*m,batt:88},{kind:'shutdown',at:T-30*m,batt:2}]});
let PL=(await q(`select * from kiosk_app_power_log where device_id=$1 order by off_at`,[HS]));
ok(PL.length===2 && PL[0].on_at && PL[0].batt_off===92 && PL[0].batt_on===85 && !PL[1].on_at && PL[1].died_at,'power log: cut 1 h (back), cut still going and the tablet DIED (battery empty)');
await hb({power_events:[{kind:'off',at:T-300*m,batt:92},{kind:'on',at:T-240*m,batt:85}]});
ok((await q(`select count(*)::int n from kiosk_app_power_log where device_id=$1`,[HS]))[0].n===2,'resent notes are not taken twice');
await hb({power_events:[{kind:'boot',at:T-10*m},{kind:'on',at:T-5*m,batt:3}]});
PL=(await q(`select * from kiosk_app_power_log where device_id=$1 order by off_at`,[HS]));
ok(PL[1].booted_at && PL[1].on_at && PL[1].batt_on===3,'power back: the tablet started again, period closed');
// a cut whose "power back" was never seen (app not running), then a new cut: the first is closed as "back unknown"
await hb({power_events:[{kind:'off',at:T-4*m,batt:90}]}); await hb({power_events:[{kind:'off',at:T-2*m,batt:89}]});
ok((await q(`select count(*)::int n from kiosk_app_power_log where device_id=$1 and back_unknown`,[HS]))[0].n===1
   && (await q(`select count(*)::int n from kiosk_app_power_log where device_id=$1 and on_at is null and not back_unknown`,[HS]))[0].n===1,'missed "power back": closed as unknown, the new cut opens');
await q(`delete from kiosk_app_power_log where device_id=$1 and off_at > now() - interval '5 minutes'`,[HS]);
await hb({power_events:[{kind:'off',at:'abc'},{kind:'zap',at:T},{kind:'off',at:T+86400000}]});
ok((await q(`select count(*)::int n from kiosk_app_power_log where device_id=$1`,[HS]))[0].n===2,'odd power notes ignored');
await beat({device_id:HS,token:'wrong',battery:80,page_url:MAN,power_events:[{kind:'off',at:T-1*m}]});
ok((await q(`select count(*)::int n from kiosk_app_power_log where device_id=$1`,[HS]))[0].n===2,'power notes with a wrong secret ignored');
let L=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===HS);
ok(L.power && L.power.rows.length===2 && L.power.cuts_7d===2 && Math.round(L.power.off_min_7d)===175 && L.unplugged_since!==undefined,'Tablets page: 2 cuts this week, 2 h 55 min without power (60 + 115)');
// holiday plan
const ss=async(f,u,pc)=>(await q(`select public.kiosk_app_sleep_set($1,$2,$3,$4) r`,[pc||'123456',HS,f,u]))[0].r;
ok((await ss('2026-12-24 18:00','2026-12-28 07:00','000000')).error==='wrong passcode','holiday plan: wrong passcode refused');
ok((await ss('24/12/2026','x')).error && (await ss('2020-01-01 18:00','2020-01-02 07:00')).error,'holiday plan: bad / past dates refused');
const fut=(await q(`select to_char((now() at time zone 'Asia/Manila') + interval '2 days','YYYY-MM-DD') a, to_char((now() at time zone 'Asia/Manila') + interval '6 days','YYYY-MM-DD') b, to_char((now() at time zone 'Asia/Manila') + interval '40 days','YYYY-MM-DD') c`))[0];
ok((await ss(fut.b+' 07:00', fut.a+' 18:00')).error==='wake-up must be after the start' && (await ss(fut.a+' 18:00', fut.c+' 07:00')).error==='at most 31 days','holiday plan: end before start / over 31 days refused');
ok((await ss(fut.a+' 18:00', fut.b+' 07:00')).ok===true,'holiday plan saved');
let R=await hb();
ok(R.sleep_from && R.sleep_until && /T10:00:00Z$/.test(R.sleep_from) && /T23:00:00Z$/.test(R.sleep_until) && R.power_windows==='','tablet gets the plan (6 PM / 7 AM Manila) and its generator hours with every report');
await q(`update kiosk_app_devices set power_windows='08:00-11:30,13:00-16:30,18:00-21:00+24:00' where device_id=$1`,[HS]);
R=await hb(); ok(R.power_windows==='08:00-11:30,13:00-16:30,18:00-21:00+24:00','generator hours reach the tablet');
ok(!(await beat({device_id:HS,token:'wrong',battery:80,page_url:MAN})).sleep_from,'plan not given to a wrong secret');
// deep sleep: Telegram at once, no OFFLINE while sleeping, missed 12-hour report alert
await q(`delete from sent`);
await hb({event:'deep sleep (holiday) until Dec 28 7:00 AM, battery 81%', deep_sleep:{reason:'holiday',until:new Date(Date.now()+80*3600e3).toISOString().replace(/\.\d+Z$/,'Z')}});
ok(await sentN('Holiday Kiosk - DEEP SLEEP (holiday) until Dec 28 7:00 AM, battery 81%. Screen and Wi-Fi off')===1,'going to deep sleep: Telegram at once');
L=(await q(`select public.kiosk_app_list('123456') r`))[0].r.find(x=>x.device_id===HS);
ok(L.deep_sleep_until && L.deep_sleep_reason==='holiday' && L.asleep===true,'Tablets page: in deep sleep');
await q(`update kiosk_app_devices set last_seen=now()-interval '3 hours', screen_on=true, sched_on='', sched_off='' where device_id=$1`,[HS]);
await q(`delete from sent`); await q(`select public.kiosk_app_tick()`);
ok(await sentN('Holiday Kiosk is OFFLINE')===0,'deep sleep: silence is not OFFLINE');
await q(`update kiosk_app_devices set last_seen=now()-interval '14 hours' where device_id=$1`,[HS]);
await q(`select public.kiosk_app_tick()`); await q(`select public.kiosk_app_tick()`);
ok(await sentN('Holiday Kiosk is in deep sleep but MISSED its 12-hour report')===1,'missed 12-hour report: alert once');
await hb({event:'woke from deep sleep (wake time), battery 64%'});
ok(await sentN('Holiday Kiosk - woke from deep sleep (wake time), battery 64%. Ready for punches.')===1 && !(await D()).deep_sleep_until,'woke: Telegram at once, sleep state cleared');
await hb({event:'woke from deep sleep (tablet restarted), battery 50%'});
ok(await sentN('woke from deep sleep (tablet restarted)')===1,'restart during sleep: woke message');
await hb({event:'deep sleep (party) until Dec 28 7:00 AM'});
ok(await sentN('party')===0,'unknown sleep text never reaches Telegram');
ok((await ss('','')).ok===true && !(await D()).sleep_from,'holiday plan cancelled');
R=await hb(); ok(R.sleep_from==='' && R.sleep_until==='','tablet told: no plan');
await q(`delete from kiosk_app_power_log where device_id=$1`,[HS]); await q(`delete from kiosk_app_devices where device_id=$1`,[HS]); await q(`delete from sent`);
}

// ---- SIM removed / changed (owner 2026-11-19, anti-tamper) ----
{
const SI='app-simtab', MAN='https://seafordprojects-bit.github.io/rsr-engineering/kiosk/?site=Carmen';
const sb=(x)=>beat(Object.assign({device_id:SI,battery:80,charging:true,page_url:MAN},x||{}));
await sb({name:'Sim Kiosk',sim_state:'ready',sim_operator:'DITO',sim_sub:3}); await sb({sim_state:'ready',sim_operator:'DITO',sim_sub:3});
const sentN=async(s)=>(await q(`select msg from sent where msg like $1`,['%'+s+'%'])).length;
const clr=async()=>q(`update kiosk_app_devices set sim_alert_at=null where device_id=$1`,[SI]);
const ago=async(sec)=>q(`update kiosk_app_devices set sim_absent_since=now()-($2||' seconds')::interval where device_id=$1`,[SI,String(sec)]);
await q(`delete from sent`);
await sb({sim_state:'unknown'}); await sb({sim_state:'ready',sim_operator:'DITO',sim_sub:3});
ok(await sentN('Sim Kiosk')===0,'SIM unknown while starting: no alert');
await sb({sim_state:'absent',sim_operator:'Smart Network'});
ok(await sentN('SIM REMOVED')===0,'SIM out for a moment: no alert yet (radio reset?)');
ok((await q(`select sim_operator from kiosk_app_devices where device_id=$1`,[SI]))[0].sim_operator==='DITO','name from a SIM that is not ready is not taken');
await sb({sim_state:'ready',sim_operator:'DITO',sim_sub:3});
ok(await sentN('Sim Kiosk')===0,'short ABSENT then back: nothing told');
await sb({sim_state:'absent'}); await ago(70); await sb({sim_state:'absent'});
ok(await sentN('Sim Kiosk - SIM REMOVED (DITO, since')===1,'SIM out over a minute: Telegram');
await sb({sim_state:'absent'}); ok(await sentN('SIM REMOVED')===1,'still out: no repeat');
// a different SIM put in within the 2-minute pause: told at the next report after the pause
await sb({sim_state:'ready',sim_operator:'Smart',sim_sub:4});
ok(await sentN('SIM is back')===0,'back within 2 minutes: waits for the pause');
await clr(); await sb({sim_state:'ready',sim_operator:'Smart',sim_sub:4});
ok(await sentN('Sim Kiosk - SIM is back in (Smart). It is a DIFFERENT SIM: was DITO, now Smart.')===1,'after the pause: back + DIFFERENT SIM told (not lost)');
await clr(); await sb({sim_state:'ready',sim_operator:'Smart',sim_sub:5});
ok(await sentN('Sim Kiosk - SIM CHANGED (another SIM of the same network)')===1,'same network, new SIM number: swap told');
await clr(); await sb({sim_state:'ready',sim_operator:'SMART',sim_sub:5});
ok(await sentN('SIM CHANGED')===1,'same SIM, name in capitals: no false alarm');
await beat({device_id:SI,token:'wrong',battery:80,page_url:MAN,sim_state:'absent'});
ok((await q(`select sim_state from kiosk_app_devices where device_id=$1`,[SI]))[0].sim_state==='ready','wrong secret: nothing changes');
// yard modem SIM
const ts=s=>new Date(Date.now()-s*1000).toISOString().replace(/\.\d+Z$/,'Z');
await sb({modem:{at:ts(240),host:'192.168.1.1',total_bytes:1000,sim:'ok'}});
ok(await sentN('modem says its SIM')===0,'modem SIM ok first time: no alert');
await sb({modem:{at:ts(180),host:'192.168.1.1',total_bytes:1100,sim:'missing'}});
ok(await sentN('Sim Kiosk - the yard WiFi modem says its SIM is MISSING')===1,'modem SIM pulled out: Telegram');
await sb({modem:{at:ts(120),host:'192.168.1.1',total_bytes:1200,sim:'ok'}});
ok(await sentN('modem SIM is back')===0,'back within 2 minutes: waits');
await q(`update kiosk_app_modem set sim_alert_at=null where device_id=$1`,[SI]);
await sb({modem:{at:ts(60),host:'192.168.1.1',total_bytes:1300,sim:'ok'}});
ok(await sentN('Sim Kiosk - the yard WiFi modem SIM is back and working')===1,'modem SIM back: told after the pause');
await sb({modem:{at:ts(0),host:'192.168.1.1',total_bytes:1400,sim:'bogus'}});
ok((await q(`select sim from kiosk_app_modem where device_id=$1`,[SI]))[0].sim==='ok','odd modem SIM text ignored');
await q(`delete from kiosk_app_modem where device_id=$1`,[SI]); await q(`delete from kiosk_app_modem_reads where device_id=$1`,[SI]);
await q(`delete from kiosk_app_devices where device_id=$1`,[SI]); await q(`delete from sent`);
}

// anon cannot read tables
// the owner's go-live check (supabase/paste/build7-public-check.sql): every table "public can read = false"
{ const chk=(await c.query(PUBLIC_CHECK)).rows; ok(chk.length===12 && chk.every(r=>r.public_can_read===false && r.signed_in_can_read===false),'go-live check: public / signed-in can read = false on all 12 tables'); }
await c.query(`grant usage on schema public to anon`);
await c.query(`set role anon`); let denied=false; try{ await c.query(`select * from kiosk_app_devices`);}catch(e){denied=true;}
ok(denied,'anon cannot read table directly'); let tickDenied=false; try{ await c.query(`select public.kiosk_app_tick()`);}catch(e){tickDenied=true;} ok(tickDenied,'anon cannot run tick');
let stOk=true; try{ await c.query(`select public.kiosk_app_status()`);}catch(e){stOk=false;} ok(stOk,'anon can read status');
let shotDenied=false; try{ await c.query(`select * from kiosk_app_shots`);}catch(e){shotDenied=true;} ok(shotDenied,'anon cannot read screenshots directly');
let beatOk=true; try{ await c.query(`select public.kiosk_app_beat('{"device_id":"app-t1"}')`);}catch(e){beatOk=false; console.log(e.message)} ok(beatOk,'anon can beat');
// build-6 data exposure: the public key reads none of the new tables or helper functions
for (const t of ['kiosk_app_conn','kiosk_app_data_days','kiosk_app_sms','kiosk_app_loads','kiosk_app_load_shots']) {
  let d=false; try{ await c.query(`select * from ${t}`);}catch(e){d=true;} ok(d,'public key cannot read '+t);
}
for (const f of [`kiosk_app_sim_info('x')`,`kiosk_app_down_min('x', now())`,`kiosk_app_sms_kind('x')`,`kiosk_app_parse_load('x', current_date)`]) {
  let d=false; try{ await c.query(`select public.${f}`);}catch(e){d=true;} ok(d,'public key cannot run '+f.split('(')[0]);
}
{ const r=(await c.query(`select public.kiosk_app_load_shot_get('000000','x') r`)).rows[0].r; ok(r.error==='wrong passcode','public key + wrong passcode: no load screenshot'); }
// build-7 data exposure: the public key reads no modem table or helper; the office RPC needs the passcode
for (const t of ['kiosk_app_modem','kiosk_app_modem_reads','kiosk_app_power_log']) { let d=false; try{ await c.query(`select * from ${t}`);}catch(e){d=true;} ok(d,'public key cannot read '+t); }
for (const f of [`kiosk_app_modem_put('x','{}')`,`kiosk_app_modem_info('x')`,`kiosk_app_modem_msg('x','weekly')`,`kiosk_app_modem_parts('x', current_date)`,`kiosk_app_modem_cum_at('x', now())`,`kiosk_app_power_put('x','[]')`,`kiosk_app_power_info('x')`]) {
  let d=false; try{ await c.query(`select public.${f}`);}catch(e){d=true;} ok(d,'public key cannot run '+f.split('(')[0]);
}
{ const r=(await c.query(`select public.kiosk_app_modem_set('000000','x','{"add_gb":"16"}') r`)).rows[0].r; ok(r.error==='wrong passcode','public key + wrong passcode: no yard load change'); }
{ const r=(await c.query(`select public.kiosk_app_sleep_set('000000','x','','') r`)).rows[0].r; ok(r.error==='wrong passcode','public key + wrong passcode: no holiday plan change'); }
await c.query(`reset role`);
// rollback
await c.query(fs.readFileSync('./kiosk-app-rollback.sql','utf8'));
ok((await q(`select to_regclass('public.kiosk_app_shots') t`))[0].t===null,'rollback removes screenshots');
ok((await q(`select to_regclass('public.kiosk_app_devices') t`))[0].t===null && (await q(`select count(*)::int n from cron.job`))[0].n===0,'rollback clean');
await c.end(); await db.stop();
console.log(fails? `${fails} FAILED` : 'ALL PASS'); process.exit(fails?1:0);
