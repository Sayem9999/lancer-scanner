// Adapter talk, number decoding, recording format, trim map and the pretend car. No page code here, so Node can test it.
// Read-only: the adapter only ever gets the set-up commands in SETUP and "show data" / "show codes" requests (see allowed()).
(function (root) {
'use strict';
const w = b => b[0] * 256 + b[1];
// Same names, order and formulas as the Windows logger, so one analysis fits both.
const PIDS = [
  [0x0C,'rpm',2,b=>w(b)/4],[0x06,'stft',1,b=>b[0]*100/128-100],[0x07,'ltft',1,b=>b[0]*100/128-100],
  [0x0B,'map_kpa',1,b=>b[0]],[0x04,'load',1,b=>b[0]*100/255],[0x0D,'speed',1,b=>b[0]],
  [0x05,'coolant_c',1,b=>b[0]-40],[0x0F,'intake_c',1,b=>b[0]-40],[0x11,'throttle',1,b=>b[0]*100/255],
  [0x0E,'timing',1,b=>b[0]/2-64],[0x03,'fuel_status',2,b=>b[0]],[0x10,'maf_gs',2,b=>w(b)/100],
  [0x14,'o2s1_v',2,b=>b[0]/200],[0x15,'o2s2_v',2,b=>b[0]/200],[0x24,'o2s1_lambda',4,b=>w(b)/32768],
  [0x34,'o2s1_lambda_b',4,b=>w(b)/32768],[0x42,'volts',2,b=>w(b)/1000],[0x44,'cmd_lambda',2,b=>w(b)/32768],
].map(([id,name,len,f]) => ({id,name,len,f}));
const FAST = [0x0C,0x06,0x07,0x0B,0x04,0x0D];
const byId = new Map(PIDS.map(p => [p.id,p])), NAMES = PIDS.map(p => p.name);
const hx = n => n.toString(16).toUpperCase().padStart(2,'0');
const sleep = ms => new Promise(r => setTimeout(r,ms));

const SETUP = new Set(['ATZ','ATI','ATE0','ATL0','ATS0','ATH0','ATAT1','ATSP0','ATDPN','ATSH7E0','ATCRA7E8','ATSH7E1','ATCRA7E9']);
const allowed = c => SETUP.has(c) || /^01([0-9A-F]{2}){1,6}$/.test(c) || c === '03' || c === '07' || c === '0A';

function messages(text) {
  const out = []; let multi = null, len = 0, next = 0;
  for (const raw of text.split(/[\r\n]+/)) {
    const l = raw.replace(/ /g,'').toUpperCase();
    if (/^[0-9A-F]{3}$/.test(l)) { len = parseInt(l,16); multi = ''; next = 0; }
    else if (multi !== null && /^[0-9A-F]:([0-9A-F]{2})+$/.test(l)) {
      if (parseInt(l[0],16) !== (next++ & 15)) { multi = null; continue; }      // a line went missing: drop the lot
      multi += l.slice(2);
      if (multi.length >= len*2) { out.push(bytes(multi.slice(0,len*2))); multi = null; }
    } else if (/^([0-9A-F]{2})+$/.test(l)) out.push(bytes(l));
  }
  return out;
}
const bytes = s => s.match(/../g).map(x => parseInt(x,16));
function parse(text, asked) {
  const res = {};
  for (const m of messages(text)) {
    if (m[0] !== 0x41) continue;
    for (let i = 1; i < m.length;) {
      const p = byId.get(m[i]);
      if (!p || !asked.includes(m[i]) || i+1+p.len > m.length) break;
      if (!(p.name in res)) res[p.name] = p.f(m.slice(i+1,i+1+p.len));
      i += 1+p.len;
    }
  }
  return res;
}
// Fault codes. On CAN cars byte 2 is a count; older cars just list pairs. null = that computer didn't answer.
function codes(text, mode, can) {
  const ms = messages(text).filter(m => m[0] === 0x40+mode);
  if (!ms.length) return null;
  const out = new Set();
  for (const m of ms) for (let i = can ? 2 : 1; i+1 < m.length; i += 2) {
    if (!m[i] && !m[i+1]) continue;
    out.add('PCBU'[m[i]>>6] + ((m[i]>>4)&3) + (m[i]&15).toString(16).toUpperCase() + hx(m[i+1]));
  }
  return [...out];
}

// One question at a time over any link that has write(text), onText and onClose.
class Elm {
  constructor(link, log) { this.link = link; this.log = log; this.buf = ''; this.wait = null; this.late = false; this.dead = null;
    link.onText = s => { this.buf += s; if (this.buf.includes('>')) { const t = this.buf.replace(/[>\0]/g,''); this.buf = ''; this.late = false; const f = this.wait; this.wait = null; f && f(t); } };
    link.onClose = why => { this.dead = why || 'The adapter dropped'; const f = this.wait; this.wait = null; f && f(null); }; }
  answer(ms) { return new Promise(r => { const t = setTimeout(() => { this.wait = null; r(null); }, ms); this.wait = x => { clearTimeout(t); r(x); }; }); }
  async ask(cmd, ms = 3000) {
    if (!allowed(cmd)) throw new Error('blocked: ' + cmd);
    if (this.dead) throw new Error(this.dead);
    if (this.late) await this.answer(2000);                 // let a slow answer finish, so it isn't taken for the next one
    if (this.dead) throw new Error(this.dead);
    this.buf = ''; const got = this.answer(ms);
    await Promise.race([this.link.write(cmd + '\r'), sleep(ms).then(() => {})]);
    const r = await got;
    if (this.dead) throw new Error(this.dead);
    if (r === null) { this.late = true; this.log('no answer to ' + cmd); }
    return r;
  }
}

// Keeps a car session alive: set-up, reading loop, and reconnecting for as long as it's wanted.
class Reader {
  constructor({open, onData, onState, log}) { Object.assign(this, {open, onData, onState, log: log || (()=>{})}); this.stop = false; this.jobs = []; this.rate = 0; }
  state(kind, text) { this.kind = kind; this.onState(kind, text); }
  wake() { if (this.elm && !this.elm.dead) this.link.onClose('The adapter went quiet'); }
  end() { this.stop = true; try { this.link && this.link.close(); } catch {} }
  async run() {
    let tries = 0;
    while (!this.stop) {
      try {
        this.state(tries ? 'lost' : 'busy', tries ? 'Adapter lost. Reconnecting' : 'Connecting to the adapter');
        this.link = await this.open(); this.silent = 0;
        await this.session(() => { tries = 0; });
      } catch (x) {
        const e = x && x.message ? x : new Error(typeof x === 'string' && x ? x : 'The adapter dropped');     // Bluefy can throw nothing at all
        if (this.stop) break;
        this.log('dropped: ' + e.message);
        if (e.fatal) { this.state('fatal', e.message); this.jobs.splice(0).forEach(j => j.no(e)); break; }
        this.state('lost', e.message + '. Reconnecting');
      } finally { try { this.link && this.link.close(); } catch {} this.link = null; this.jobs.splice(0).forEach(j => j.no(new Error('The adapter dropped'))); }
      if (this.stop) break;
      tries++; await sleep(Math.min(1000*tries, 5000));
    }
  }
  async ask(c, ms) {
    const r = await this.elm.ask(c, ms);
    if (r === null) { if (++this.silent >= 3) throw new Error('The adapter stopped answering'); return ''; }
    this.silent = 0; return r;
  }
  async session(ok) {
    this.elm = new Elm(this.link, this.log);
    this.state('busy','Setting up the adapter');
    await this.ask('ATZ',5000); await sleep(this.link.quick ? 0 : 300);
    for (const a of ['ATE0','ATL0','ATS0','ATH0','ATAT1','ATSP0']) await this.ask(a);
    this.state('busy','Waiting for the car');
    while (!this.stop && !messages(await this.ask('0100',12000)).some(m => m.length >= 6 && m[0] === 0x41 && m[1] === 0)) {
      this.state('noign',"Adapter found, but the car isn't answering. Turn the ignition on"); await sleep(1500);
    }
    if (this.stop) return;
    const proto = (await this.ask('ATDPN')).trim().slice(-1); this.can = '6789'.includes(proto); this.std = '68'.includes(proto);
    this.log('protocol ' + proto);
    if (this.std) { await this.ask('ATSH7E0'); await this.ask('ATCRA7E8'); }      // engine computer only
    const have = new Set();
    for (const bank of [0,0x20,0x40]) {
      if (bank && !have.has(bank)) break;
      let m; for (let i = 0; i < 4 && !m; i++) m = messages(await this.ask('01'+hx(bank))).find(x => x.length >= 6 && x[0] === 0x41 && x[1] === bank);
      if (m) for (let b = 0; b < 32; b++) if (m[2+(b>>3)] & (0x80>>(b%8))) have.add(bank+b+1);
    }
    if (!have.size) throw new Error("The car didn't say what it can report");
    this.log('supported ' + [...have].map(hx).join(' '));
    const fg = await this.groups(FAST.filter(p => have.has(p)));
    const sg = await this.groups(PIDS.map(p => p.id).filter(p => have.has(p) && !FAST.includes(p)));
    this.log('questions: '+fg.length+' fast, '+sg.length+' slow');
    let si = 0, empty = 0, slowAt = 0, n = 0, t0 = Date.now();
    while (!this.stop) {
      if (this.jobs.length) { const j = this.jobs.shift(); try { j.yes(await this.readCodes()); } catch (e) { j.no(e); throw e; } }
      let got = 0;
      for (const g of fg) got += await this.take(g);
      if (sg.length && Date.now() >= slowAt) { await this.take(sg[si++ % sg.length]); slowAt = Date.now()+400; }
      if (got) { empty = 0; n++; ok(); if (this.kind !== 'live') this.state('live','Reading the engine'); }
      else { await sleep(200); if (++empty >= 5) throw new Error('The car stopped answering'); }
      const s = (Date.now()-t0)/1000; if (s >= 3) { this.rate = n/s; n = 0; t0 = Date.now(); }
    }
  }
  // Several readings per question keeps them on the same instant; used only where this adapter gets it right.
  async groups(ids) {
    const res = [];
    for (let i = 0; i < ids.length; i += 6) {
      const g = ids.slice(i,i+6);
      let good = false; for (let k = 0; k < 3 && !good && g.length > 1 && this.can; k++) good = Object.keys(parse(await this.ask('01'+g.map(hx).join('')), g)).length === g.length;
      if (good) res.push(g);
      else res.push(...g.map(x => [x]));
    }
    return res;
  }
  async take(g) { const v = parse(await this.ask('01'+g.map(hx).join(''),4000), g), n = Object.keys(v).length; if (n) this.onData(v); return n; }
  codes() { return new Promise((yes,no) => this.kind === 'live' ? this.jobs.push({yes,no}) : no(new Error('Connect to the car first'))); }
  async readCodes() {
    const one = async () => ({ stored: codes(await this.ask('03',5000),3,this.can), pending: codes(await this.ask('07',5000),7,this.can), permanent: codes(await this.ask('0A',5000),10,this.can) });
    if (!this.std) return [{ who:'Car', ...(await one()) }];
    const res = [{ who:'Engine', ...(await one()) }];
    await this.ask('ATSH7E1'); await this.ask('ATCRA7E9');
    try { res.push({ who:'Gearbox', ...(await one()) }); }
    finally { if (!this.elm.dead) { await this.ask('ATSH7E0'); await this.ask('ATCRA7E8'); } }
    return res;
  }
}

// ---- drive file ----
const HEAD = 't,clock,' + NAMES.join(',') + ',fuel,ac,map,note';
const clean = s => String(s||'').replace(/[,\r\n"]+/g,' ').trim();
const num = d => String(+d.toFixed(3));
const p2 = (n,l=2) => String(n).padStart(l,'0');
const clock = d => p2(d.getHours())+':'+p2(d.getMinutes())+':'+p2(d.getSeconds())+'.'+p2(d.getMilliseconds(),3);
const stamp = d => ''+d.getFullYear()+p2(d.getMonth()+1)+p2(d.getDate())+'_'+p2(d.getHours())+p2(d.getMinutes())+p2(d.getSeconds());
const row = (start, now, v, note='', m={}) => num((now-start)/1000)+','+clock(new Date(now))+','+NAMES.map(n => n in v ? num(v[n]) : '').join(',')+','+[m.fuel,m.ac,m.map,note].map(clean).join(',');
// Calls f(seconds, numbers, marks, note) for each saved reading.
function eachRow(csv, f) {
  const L = csv.split('\n'), h = L[0].split(','), E = h.length-4;
  for (let i = 1; i < L.length; i++) { const c = L[i].split(','); if (c.length !== h.length) continue; const v = {}; for (let k = 2; k < E; k++) if (c[k] !== '') v[h[k]] = +c[k]; f(+c[0], v, {fuel:c[E],ac:c[E+1],map:c[E+2]}, c[E+3]); }
}

// ---- trim map: total trim by engine speed and manifold pressure ----
const RPM = [500,1000,1500,2000,2500,3000,3500,4000,4500], KPA = [25,35,45,55,65,75,85,95];
class TrimMap {
  constructor() { this.cells = {}; this.v = {}; this.at = {}; this.thr = []; this.used = 0; this.skipped = 0; }
  static cell(v) { if (!(v.rpm >= 400) || v.map_kpa === undefined) return null;
    return Math.min(RPM.length-1, Math.max(0, Math.round(v.rpm/500)-1)) + ',' + Math.min(KPA.length-1, Math.max(0, Math.floor((v.map_kpa-20)/10))); }
  add(t, v) {
    for (const k in v) { this.v[k] = v[k]; this.at[k] = t; }
    if ('throttle' in v) { this.thr.push([t,v.throttle]); while (this.thr.length > 2 && t-this.thr[1][0] > 3) this.thr.shift(); }
    if (!('stft' in v)) return;
    const s = this.v, fresh = k => k in s && t-this.at[k] < 3, k = TrimMap.cell(s);
    const th = this.thr.map(x => x[1]), steady = !th.length || Math.max(...th)-Math.min(...th) <= 4;
    // Only a warm engine, correcting its own mix, with a steady foot. Anything else would mislead.
    if (!k || !fresh('ltft') || !fresh('rpm') || !fresh('map_kpa') || !(s.coolant_c >= 80) || ('fuel_status' in s && s.fuel_status !== 2) || !steady) { this.skipped++; return; }
    const c = this.cells[k] || (this.cells[k] = {n:0,st:0,lt:0}); c.n++; c.st += s.stft; c.lt += s.ltft; this.used++;
  }
}
const mean = a => a.reduce((x,y) => x+y,0)/a.length, sd = a => { const m = mean(a); return Math.sqrt(mean(a.map(x => (x-m)**2))); };
// B minus A, cell by cell, only where both have enough readings. The overall figure weighs cells alike in both, so different routes don't fake a change.
function compare(a, b, min = 15) {
  const cells = {}; let sum = 0, wt = 0;
  for (const k in a.cells) { const x = a.cells[k], y = b.cells[k]; if (!y || x.n < min || y.n < min) continue;
    const ta = (x.st+x.lt)/x.n, tb = (y.st+y.lt)/y.n, q = Math.min(x.n,y.n); cells[k] = {n:q, a:ta, b:tb, d:tb-ta}; sum += (tb-ta)*q; wt += q; }
  return { cells, shared: Object.keys(cells).length, d: wt ? sum/wt : null };
}

// Warnings that need a problem to last, so one trim spike never sets them off.
const LIMITS = { lean:20, leanS:30, hot:105, volts:13 };
class Alarms {
  constructor(lim) { this.lim = lim; this.tr = []; this.since = {}; this.on = {}; }
  add(t, v, s) {            // v = just read, s = latest of everything
    const L = this.lim, hold = (k, bad, secs) => { if (!bad) { delete this.since[k]; this.on[k] = false; } else { if (!(k in this.since)) this.since[k] = t; if (t-this.since[k] >= secs) this.on[k] = true; } };
    if (this.last !== undefined && t-this.last > 5) { this.tr = []; this.since = {}; }
    this.last = t;
    if ('stft' in v && s.ltft !== undefined) {
      if (s.coolant_c >= 80 && (s.fuel_status === undefined || s.fuel_status === 2)) this.tr.push([t, s.stft+s.ltft]);
      while (this.tr.length && t-this.tr[0][0] > L.leanS) this.tr.shift();
      const full = this.tr.length >= 10 && t-this.tr[0][0] >= L.leanS*.9; this.leanAvg = full ? mean(this.tr.map(x => x[1])) : null;
      this.on.lean = full && this.leanAvg > (this.on.lean ? L.lean-2 : L.lean);
    }
    if ('coolant_c' in v) hold('hot', v.coolant_c >= L.hot, 4);
    if ('volts' in v || 'rpm' in v) hold('volts', s.volts !== undefined && s.rpm > 500 && s.volts < L.volts, 20);
    return this.on;
  }
}

// 3 minutes AC on, 3 minutes off. The clock only runs while readings arrive; the first 20 s of each half are left out to settle.
class AcTest {
  constructor(secs = 180, settle = 20) { this.secs = secs; this.settle = settle; this.phase = 'on'; this.el = 0; this.gap = 0; this.d = {on:{tr:[],rpm:[],spd:[]}, off:{tr:[],rpm:[],spd:[]}}; }
  next() { if (this.phase === 'switch') { this.phase = 'off'; this.el = 0; this.last = undefined; } }
  add(t, v, s) {
    if (this.phase !== 'on' && this.phase !== 'off') return;
    const dt = this.last === undefined ? 0 : t-this.last; this.last = t; if (dt > 5) this.gap += dt; else this.el += dt;
    if (this.el >= this.settle && 'stft' in v) { const d = this.d[this.phase]; if (s.rpm !== undefined) d.rpm.push(s.rpm); if (s.speed !== undefined) d.spd.push(s.speed);
      if (s.ltft !== undefined && s.coolant_c >= 80 && (s.fuel_status === undefined || s.fuel_status === 2)) d.tr.push(s.stft+s.ltft); }
    if (this.el >= this.secs) this.phase = this.phase === 'on' ? 'switch' : 'done';
  }
  result() {
    const {on, off} = this.d, why = [];
    if (on.tr.length < 30 || off.tr.length < 30) return { ok:false, why:['Too few usable readings. The engine has to be warm and correcting its own mix.'] };
    const r = { on:mean(on.tr), off:mean(off.tr), spdOn:on.spd.length ? mean(on.spd) : 0, spdOff:off.spd.length ? mean(off.spd) : 0, rpmOn:mean(on.rpm), rpmOff:mean(off.rpm) }; r.d = r.on-r.off;
    const parked = r.spdOn < 3 && r.spdOff < 3;
    if (!parked && Math.abs(r.spdOn-r.spdOff) > 5) why.push(`Average speed changed from ${Math.round(r.spdOn)} to ${Math.round(r.spdOff)} km/h.`);
    if (!parked && Math.max(sd(on.spd),sd(off.spd)) > 6) why.push('Speed went up and down too much.');
    if (Math.abs(r.rpmOn-r.rpmOff) > 200) why.push(`Average rpm changed from ${Math.round(r.rpmOn)} to ${Math.round(r.rpmOff)}.`);
    if (Math.max(sd(on.rpm),sd(off.rpm)) > 250) why.push('Rpm went up and down too much.');
    if (this.gap > 15) why.push('Readings were lost for ' + Math.round(this.gap) + ' s.');
    return Object.assign(r, { ok:!why.length, why, parked });
  }
}

// What the mix looks like, in words. tot = short + long trim, averaged over a few seconds.
function verdict(v, tot) {
  if (v.rpm === 0) return ['wait','Engine is off'];
  if (tot === null || v.coolant_c === undefined) return ['wait','Waiting for readings'];
  if (v.coolant_c < 80) return ['wait','Engine still warming up'];
  if (v.fuel_status !== undefined && v.fuel_status !== 2) return ['wait','Engine not correcting right now'];
  return tot > 20 ? ['lean2','Very lean'] : tot > 10 ? ['lean','Lean'] : tot > 5 ? ['lean1','A little lean'] : tot >= -5 ? ['ok','Good'] : tot >= -10 ? ['rich1','A little rich'] : ['rich','Rich'];
}

// ---- pretend adapter and car ----
class SimLink {
  constructor(o = {}) { this.o = Object.assign({ms:45,speed:1,nodata:0,slow:0,multi:true}, o); this.quick = true; this.t0 = o.t0 || Date.now(); this.hdr = '7E0'; this.sent = []; this.open = true; }
  car() {
    const o = this.o, t = (Date.now()-this.t0)/1000*o.speed + (o.offset||0), c = t % 120, n = (a,f) => a*Math.sin(t*f)+a*.6*Math.sin(t*f*2.7+1);
    // idle, pull away, town, hill, open road, slow down
    const K = [[0,760,34,0,13],[10,770,35,0,13],[16,2300,82,18,34],[24,1500,48,34,18],[45,1700,56,42,20],[52,2300,78,55,32],[62,2050,68,64,26],[88,2250,58,72,22],[96,1400,28,45,12],[108,900,30,8,13],[120,760,34,0,13]];
    let i = 0; while (K[i+1][0] < c) i++; const a = K[i], b = K[i+1], f = (c-a[0])/(b[0]-a[0]), m = k => a[k]+(b[k]-a[k])*f;
    const rpm = m(1)+n(18,1.9), map = m(2)+n(1.2,1.3), moving = m(3) > 3;
    const lean = rpm < 1000 ? 5 : rpm < 1250 ? 8 : rpm < 2200 && map < 75 ? 13 : map > 75 ? 6 : 8, lt = moving ? 5.5 : 4;
    if (o.engine === false) return { 0x0C:0, 0x06:0, 0x07:5.5, 0x0B:102, 0x04:0, 0x0D:0, 0x05:60, 0x0F:36, 0x11:13, 0x0E:5, 0x03:1, 0x14:.45, 0x15:.45, 0x42:12.6 };
    return { 0x0C:rpm, 0x06:lean-lt+n(1.8,2.3), 0x07:lt, 0x0B:map, 0x04:map*.82, 0x0D:m(3), 0x05:o.cold ? Math.min(86,30+t*.3) : 87+n(1.2,.05), 0x0F:36, 0x11:m(4)+n(.4,1), 0x0E:14+map*.12, 0x03:2, 0x14:.45+.35*Math.sign(Math.sin(t*4)), 0x15:.6, 0x42:14.0+n(.05,.5) };
  }
  enc(p, v) {
    const B = x => hx(Math.max(0,Math.min(255,Math.round(x)))), W = x => { x = Math.round(x); return hx(x>>8)+hx(x&255); };
    switch (p) { case 0x0C: return W(v*4); case 6: case 7: return B((v+100)*1.28); case 4: case 0x11: return B(v*2.55); case 5: case 0x0F: return B(v+40);
      case 0x0E: return B((v+64)*2); case 3: return '0200'; case 0x14: case 0x15: return B(v*200)+'FF'; case 0x42: return W(v*1000); default: return B(v); }
  }
  reply(c) {
    if (c === 'ATZ' || c === 'ATI') return 'ELM327 v1.5'; if (c === 'ATDPN') return 'A6';
    if (c.startsWith('ATSH')) this.hdr = c.slice(4); if (c.startsWith('AT')) return 'OK';
    if (this.o.ignition === false) return 'SEARCHING...\rUNABLE TO CONNECT';
    if (Math.random() < this.o.nodata) return 'NO DATA';
    const gear = this.hdr === '7E1';
    if (c === '03') return gear ? '4300' : '43010171'; if (c === '07') return gear ? '4700' : '47010171'; if (c === '0A') return 'NO DATA';
    const car = this.car(), ids = c.slice(2).match(/../g).map(x => parseInt(x,16));
    if (ids[0] % 0x20 === 0) { const k = Object.keys(car).map(Number); if (k.some(x => x > 0x20)) k.push(0x20,0x40); const b = [0,0,0,0]; for (const x of k) { const i = x-ids[0]-1; if (i >= 0 && i < 32) b[i>>3] |= 0x80>>(i%8); } return '41'+hx(ids[0])+b.map(hx).join(''); }
    if (ids.length > 1 && !this.o.multi) return '?';
    const s = '41'+ids.filter(p => p in car).map(p => hx(p)+this.enc(p,car[p])).join('');
    if (s.length <= 14) return s;
    const L = [(s.length/2).toString(16).toUpperCase().padStart(3,'0'), '0:'+s.slice(0,12)]; for (let i = 12, n = 1; i < s.length; i += 14, n++) L.push((n&15).toString(16)+':'+s.slice(i,i+14).padEnd(14,'0'));
    return L.join('\r');
  }
  async write(s) {
    if (!this.open) throw new Error('closed'); const c = s.trim(); this.sent.push(c); if (this.o.mute) return;
    const r = this.reply(c)+'\r\r>', ms = Math.random() < this.o.slow ? 4600 : this.o.ms;
    setTimeout(() => { for (let i = 0; i < r.length && this.open; i += 20) this.onText(r.slice(i,i+20)); }, ms);     // 20-byte pieces, like real Bluetooth
  }
  drop() { if (this.open) { this.open = false; this.onClose('The adapter dropped'); } }
  close() { this.open = false; }
}
root.OBD = { PIDS, NAMES, HEAD, RPM, KPA, allowed, messages, parse, codes, Elm, Reader, TrimMap, SimLink, verdict, compare, Alarms, LIMITS, AcTest, row, eachRow, stamp, sleep };
if (typeof module !== 'undefined') module.exports = root.OBD;
})(typeof self !== 'undefined' ? self : globalThis);
