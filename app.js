{
const O = OBD, $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => '&#'+c.charCodeAt(0)+';');
const sg = (x,d=0) => { const r = x.toFixed(d); return (+r > 0 ? '+' : +r < 0 ? '−' : '') + Math.abs(+r).toFixed(d); };
const dur = s => { s = Math.max(0,Math.round(s)); return (s >= 3600 ? Math.floor(s/3600)+':' : '') + String(Math.floor(s/60)%60).padStart(s >= 3600 ? 2 : 1,'0') + ':' + String(s%60).padStart(2,'0'); };
const store = { get(k,d) { try { return JSON.parse(localStorage.getItem('scan.'+k)) ?? d; } catch { return d; } }, set(k,v) { try { localStorage.setItem('scan.'+k, JSON.stringify(v)); } catch {} } };
const cfg = Object.assign({look:'auto',autorec:true,sound:true,maps:['v8','v10']}, store.get('cfg',{})); const lim = Object.assign({}, O.LIMITS, cfg.lim);
const save = () => { cfg.lim = lim; store.set('cfg',cfg); };
const VER = '1.3';
let tab = 'live', reader = null, demo = false, connected = false, stateKind = '', stateText = 'Not connected', lastAt = 0, begunAt = 0, told = false;
let now = {}, at = {}, trend = [], hist = new GRAPH.Hist(660), marks = {fuel:'',ac:'',map:cfg.lastMap||''}, live = new O.TrimMap(), alarms = new O.Alarms(lim), ac = null, codesRes = null;
const logs = []; const log = s => { if (/^no answer/.test(s) && (document.visibilityState === 'hidden' || Date.now()-shownAt < 6000)) s = 'paused while the page was off screen'; logs.push(new Date().toTimeString().slice(0,8)+' '+s); if (logs.length > 400) logs.shift(); if (rec) rec.note(s); };

// ---------- saving: every second goes to the browser's database, so a crash loses at most that second ----------
let dbp;
const db = () => dbp || (dbp = new Promise((yes,no) => { const r = indexedDB.open('lancer-scanner',1); r.onupgradeneeded = () => { r.result.createObjectStore('drives',{keyPath:'id'}); r.result.createObjectStore('parts',{autoIncrement:true}).createIndex('drive','drive'); }; r.onsuccess = () => yes(r.result); r.onerror = () => { dbp = null; no(r.error); }; }));
async function tx(stores, mode, f) { const d = await db(); return new Promise((yes,no) => { const t = d.transaction(stores,mode,{durability:'relaxed'}); let out; t.oncomplete = () => yes(out && 'result' in out ? out.result : out); t.onerror = t.onabort = () => no(t.error || new Error('Saving failed')); out = f(t); }); }
const allDrives = () => tx(['drives'],'readonly', t => t.objectStore('drives').getAll()).then(a => a.sort((x,y) => y.start-x.start));
const parts = id => tx(['parts'],'readonly', t => t.objectStore('parts').index('drive').getAll(id));
const csvOf = async id => { const p = await parts(id); return O.HEAD+'\n'+p.map(x => x.text).join(''); };

const CARRY = 1800000; let hiddenAt = 0, shownAt = 0, away = null, unfinished = null; allDrives().then(a => { if (a[0] && !a[0].done && !rec) unfinished = a[0]; }).catch(() => {});
let rec = null, recWant = false, lastSaved = null;
class Recorder {
  constructor(old) { const d = new Date(); this.meta = old ? {...old} : {id:(demo?'demo_':'drive_')+O.stamp(d), start:+d, last:+d, rows:0, gaps:0, lost:0, demo, done:false}; this.buf = ''; this.lastRow = old ? old.last : 0; this.fail = null; this.q = Promise.resolve();
    this.note((old ? 'page opened again, same drive. ' : '')+'scanner '+VER+' '+(demo?'pretend car ':'')+navigator.userAgent); this.t = setInterval(() => this.flush(), 1000); }
  line(v,n) { const t = Date.now(); this.buf += O.row(this.meta.start,t,v,n,marks)+'\n'; this.meta.last = t; }
  data(v) { const t = Date.now(); if (this.lastRow && t-this.lastRow > 5000) { this.meta.gaps++; this.meta.lost += (t-this.lastRow)/1000; this.line({},'gap of '+Math.round((t-this.lastRow)/1000)+' s'); } this.lastRow = t; this.meta.rows++; this.line(v); }
  note(n) { this.line({},n); }
  flush() { const text = this.buf; if (!text && !this.meta.done) return this.q; this.buf = ''; const m = {...this.meta};
    return this.q = this.q.then(() => tx(['drives','parts'],'readwrite', t => { t.objectStore('drives').put(m); if (text) t.objectStore('parts').add({drive:m.id,text}); }))
      .then(() => { this.fail = null; }, e => { this.buf = text + this.buf; this.fail = e.name === 'QuotaExceededError' ? 'This device is out of space. Nothing new is being saved' : 'Saving failed. Nothing new is being saved'; }); }
  async end(why) { this.note('recording ended: '+why); clearInterval(this.t); this.meta.done = true; await this.flush(); }
}
let fresh = false, force = false;      // Record tapped by hand: start even with the engine off
function startRec() { if (rec) return; recWant = true; force = false; lastSaved = null; const old = unfinished && unfinished.demo === demo && Date.now()-unfinished.last < CARRY ? unfinished : null; unfinished = null; rec = new Recorder(old); live = new O.TrimMap(); try { navigator.storage?.persist?.(); } catch {} awake(); draw(); }
async function stopRec(why) { const r = rec; if (!r) return; rec = null; await r.end(why); lastSaved = {id:r.meta.id, why, fail:r.fail, rows:r.meta.rows}; draw(); if (tab === 'drives') show('drives'); }

// ---------- keep the screen on ----------
let lock = null, held = '', askedAt = 0;
async function awake() {
  if (!connected) return; held = ''; askedAt = Date.now();
  try { if (navigator.wakeLock && document.visibilityState === 'visible') { if (!lock || lock.released) lock = await navigator.wakeLock.request('screen'); held = 'yes'; } } catch {}
  try { if (navigator.bluetooth?.setScreenDimEnabled) { await navigator.bluetooth.setScreenDimEnabled(false); held = held || 'bluefy'; } } catch {}       // Bluefy's own switch: false = don't dim or lock
}
function back() { shownAt = Date.now(); if (!hiddenAt || !connected) return; const gone = shownAt-hiddenAt; hiddenAt = 0; if (gone < 5000) return; const from = lastAt, r = reader;
  // a link that slept often looks alive but answers nothing: give it 2.5 s, then start a fresh one
  setTimeout(() => { if (reader === r && lastAt === from && r.link && stateKind === 'live') { log('link asleep, connecting again'); r.wake(); } }, 2500);
  if (rec) away = {until:shownAt+20000, secs:(shownAt-from)/1000}; }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') hiddenAt = Date.now(); else back(); if (rec) { if (document.visibilityState === 'hidden') { rec.note('app left the screen'); rec.flush(); } else rec.note('app back on the screen'); } if (document.visibilityState === 'visible') awake(); });
addEventListener('pagehide', () => rec && rec.flush());

// ---------- Bluetooth ----------
const u16 = x => '0000'+x+'-0000-1000-8000-00805f9b34fb';
const KNOWN = ['fff0','ffe0','18f0'].map(u16).concat(['e7810a71-73ae-499d-8c15-faa9aef0c3f2','49535343-fe7d-4ae5-8fa9-9fafd205e455','6e400001-b5a3-f393-e0a9-e50e24dcca9e'], ['ffe5','ff00','ff10','ff12','ffb0','ffc0','ffd0','ae00','ae30','ae3a','abf0','fee7','dfb0'].map(u16));
const NAMES = ['OBD','obd','BTLE','ELM','V-LINK','V-Link','IOS-V','VLINK','Vgate','VGATE','VEEPEAK','Veepeak','VIECAR','Viecar','KONNWEI','LELink','Carista','CARISTA','iCar','ICAR','Android-V','SCAN'];
let device = null;
async function bleLink(wait = 15000) {
  const L = {write:null, onText(){}, onClose(){}, close(){ try { device.gatt.disconnect(); } catch {} }};
  let gone = false; const drop = () => { gone = true; L.onClose('The adapter dropped'); }; device.addEventListener('gattserverdisconnected', drop, {once:true});
  const clean = L.close; L.close = () => { device.removeEventListener('gattserverdisconnected', drop); clean(); };
  try {
    const server = await Promise.race([device.gatt.connect(), O.sleep(wait).then(() => { throw new Error("The adapter doesn't answer"); })]);
    let svcs; try { svcs = await server.getPrimaryServices(); } catch (e) { if (e.name !== 'NotFoundError') throw e; svcs = []; }
    svcs.sort((a,b) => { const i = s => { const k = KNOWN.indexOf(s.uuid); return k < 0 ? 99 : k; }; return i(a)-i(b); });
    const seen = [], dec = new TextDecoder();
    for (const s of svcs) {
      let cs; try { cs = await s.getCharacteristics(); } catch { continue; }
      cs.forEach(c => { const p = c.properties, l = s.uuid.slice(0,8)+' / '+c.uuid.slice(0,8)+' '+['read','write','writeWithoutResponse','notify','indicate'].filter(k => p[k]).join(' '); seen.push(l); log('found '+l); });
      for (const rx of cs.filter(c => c.properties.notify || c.properties.indicate)) {
        const got = e => L.onText(dec.decode(e.target.value));
        try { await rx.startNotifications(); } catch { continue; } rx.addEventListener('characteristicvaluechanged', got);
        for (const x of cs.filter(c => c.properties.write || c.properties.writeWithoutResponse).sort((a,b) => (a === rx)-(b === rx))) {
          L.write = async t => { const b = new TextEncoder().encode(t); for (let i = 0; i < b.length; i += 20) { const c = b.slice(i,i+20); if (x.properties.write && x.writeValueWithResponse) await x.writeValueWithResponse(c); else if (!x.properties.write && x.writeValueWithoutResponse) await x.writeValueWithoutResponse(c); else await x.writeValue(c); } };
          const e = new O.Elm(L, log);
          for (let k = 0; k < 2; k++) { let r = null; try { r = await e.ask('ATI',2000); } catch { break; } if (r) { log('using '+rx.uuid+' / '+x.uuid); return L; } }
          if (gone) throw new Error('The adapter dropped');
        }
        rx.removeEventListener('characteristicvaluechanged', got); try { await rx.stopNotifications(); } catch {}
      }
    }
    const er = new Error(seen.length ? "This adapter connects, but none of its channels answers like an OBD adapter" : "This adapter connects, but it uses a channel this app doesn't know yet"); er.fatal = true; er.found = seen; throw er;
  } catch (e) { L.close(); if (!e.fatal && await btOff()) throw new Error('Bluetooth is off. Turn it on'); if (e.name === 'NetworkError') throw new Error("Can't reach the adapter"); throw e; }
}
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
async function connect(all) {
  sound();
  if (!navigator.bluetooth?.requestDevice) { $('#how').textContent = window.top !== window.self ? "This demo page can't reach Bluetooth. Try the pretend car here. The real app needs its own web address." : ios ? "This browser can't reach Bluetooth. Open this same page in Bluefy, the free iPhone browser, and tap Connect there." : "This browser can't reach Bluetooth. Open this page in Chrome on Android, with Bluetooth on."; $('#how').className = 'lean'; return; }
  try { device = await navigator.bluetooth.requestDevice(all ? {acceptAllDevices:true,optionalServices:KNOWN} : {filters:[...NAMES.map(n => ({namePrefix:n})), ...KNOWN.slice(0,4).map(s => ({services:[s]}))], optionalServices:KNOWN}); }
  catch (e) { if (e.name !== 'NotFoundError') { $('#how').textContent = 'Bluetooth said no: '+e.message; $('#how').className = 'lean'; } return; }
  store.set('adapter',{id:device.id,name:device.name||''}); log('you picked '+(device.name||'an adapter')); begin(() => bleLink(), false);
}
// Connect without a tap, where the browser lets a page find an adapter it was allowed to use before.
let seenAd = null, autoOff = false, trying = false;
async function autoConnect() { if (trying) return; trying = true; try { await tryAuto(); } finally { trying = false; } }
async function tryAuto() {
  const bt = navigator.bluetooth, known = store.get('adapter',null); if (connected || autoOff || !bt?.requestDevice) return;
  if (await btOff()) { startSay('off'); return; }
  if (!known) { startSay(''); return; }
  if (!bt.getDevices) { startSay('tap'); return; }
  let list = []; try { list = await bt.getDevices(); } catch (e) { log('getDevices: '+e.message); }
  const d = list.find(x => x.id === known.id) || list.find(x => known.name && x.name === known.name); log('known adapters: '+list.length+(d ? ', yours is there' : ''));
  if (connected) return; if (!d) { startSay('tap'); return; }
  device = d; let n = 0; const from = Date.now();
  begin(async () => { const wait = [5000,8000,15000][Math.min(n,2)]; if (n++) await hear(device); const l = await bleLink(wait); log('connected by itself after '+((Date.now()-from)/1000).toFixed(1)+' s'); return l; }, false);
}
// Some browsers can only reach a remembered adapter after hearing it once.
async function hear(d) { if (seenAd === d || !d.watchAdvertisements) return; const c = new AbortController(); try { await Promise.race([new Promise((yes,no) => { d.addEventListener('advertisementreceived', () => { seenAd = d; yes(); }, {once:true}); d.watchAdvertisements({signal:c.signal}).catch(no); }), O.sleep(3000)]); } catch (e) { log('watch: '+e.message); } c.abort(); }
async function btOff() { try { return (await navigator.bluetooth.getAvailability()) === false; } catch { return false; } }
function startSay(k) { const n = store.get('adapter',null)?.name || 'your adapter', h = $('#how');
  $('#start h1').textContent = k === 'off' ? 'Bluetooth is off' : k === 'tap' ? 'Tap to connect' : 'Connect to your car'; h.className = '';
  h.textContent = k === 'off' ? "Turn Bluetooth on, or allow it for this browser in the phone's settings. The app then carries on." : k === 'tap' ? `This browser wants one tap each time before it connects. Pick ${n} from the list.` : 'Plug in the OBD adapter, turn the ignition on, and close Car Scanner first. Only one app can use the adapter at a time.'; $('#start').classList.toggle('big1', k === 'tap'); }
try { navigator.bluetooth?.addEventListener?.('availabilitychanged', () => setTimeout(autoConnect,500)); } catch {}
const simOpt = {ms:45}, simT0 = Date.now(); let simNow = null, simDown = 0;
async function simLink() { await O.sleep(400); if (Date.now() < simDown) throw new Error("Can't reach the adapter"); return simNow = new O.SimLink({...simOpt, t0:simT0, offset:20}); }
function begin(open, isDemo) { reader?.end(); autoOff = false;
  demo = isDemo; connected = true; recWant = cfg.autorec; now = {}; at = {}; trend = []; hist = new GRAPH.Hist(660); gs.src = 'live'; gs.end = gs.cur = null; codesRes = null; alarms = new O.Alarms(lim); live = new O.TrimMap(); lastAt = 0; begunAt = Date.now(); told = false;
  reader = new O.Reader({open, onData, onState:(k,t) => { if (t !== stateText) log(t); stateKind = k; stateText = t; if (k === 'fatal') { stopRec('no usable adapter'); connected = false; } draw(); }, log});
  const r = reader; r.run().catch(e => log(e.message)); awake(); show('live');
}
async function disconnect() { autoOff = true; log('disconnected by you'); reader?.end(); reader = null; connected = false; ac = null; await stopRec('disconnected'); stateKind = ''; stateText = 'Not connected'; try { lock?.release(); lock = null; } catch {} try { navigator.bluetooth?.setScreenDimEnabled?.(true); } catch {} show('live'); }

// ---------- every reading ----------
function onData(v) {
  const ms = Date.now(), t = ms/1000; for (const k in v) { now[k] = v[k]; at[k] = ms; } lastAt = ms;
  if (!told && lastAt-begunAt > 0 && 'coolant_c' in now) { told = true; log('first values '+JSON.stringify(now)); }
  if (recWant && !rec && (force || now.rpm > 0)) startRec();
  if (rec) rec.data(v); live.add(t,v); hist.add(t,v); hist.marks(t,marks);
  if ('stft' in v && 'ltft' in now) { trend.push([ms, now.stft+now.ltft]); while (trend[0][0] < ms-60000) trend.shift(); }
  alarms.add(t,v,now); ring();
  if (ac) { const p = ac.phase; ac.add(t,v,now); if (ac.phase !== p) { beep(ac.phase === 'done' ? 3 : 2); if (ac.phase === 'done') { ac.res = ac.result(); if (rec) rec.note(ac.res.d === undefined ? 'AC test: not enough readings' : `AC test: on ${ac.res.on.toFixed(1)} off ${ac.res.off.toFixed(1)} difference ${ac.res.d.toFixed(1)} ${ac.res.ok?'fair':'not fair'}`); } if (tab === 'check') show('check'); } }
}
// ---------- sound ----------
let au = null, quietTill = 0, rang = {};
function sound() { try { au = au || new (window.AudioContext||window.webkitAudioContext)(); au.resume(); } catch {} }
function beep(n = 3) { if (!cfg.sound || !au) return; try { au.resume(); for (let i = 0; i < n; i++) { const o = au.createOscillator(), g = au.createGain(), t = au.currentTime+i*.28; o.type = 'square'; o.frequency.value = 880; g.gain.setValueAtTime(.25,t); g.gain.setValueAtTime(0,t+.16); o.connect(g).connect(au.destination); o.start(t); o.stop(t+.18); } } catch {} }
function ring() { const t = Date.now(); for (const k in alarms.on) { if (!alarms.on[k]) { delete rang[k]; continue; } if (!rang[k]) { log('warning: '+k); rang[k] = 0; } if (t > quietTill && t-rang[k] > 30000) { rang[k] = t; beep(); } } }

// ---------- drawing ----------
const avgTot = () => { const a = trend.filter(x => x[0] > Date.now()-3000); return a.length ? a.reduce((s,x) => s+x[1],0)/a.length : null; };
const TILES = [['rpm','Engine rpm','',0],['load','Load','%',0],['map_kpa','Manifold','kPa',0],['speed','Speed','km/h',0],['coolant_c','Coolant','°C',0],['volts','Charging','V',1],['throttle','Throttle','%',0],['intake_c','Intake air','°C',0],['o2s1_v','O2 sensor','V',2]];
const tile = (k,n,u,d) => `<div class="num" data-n="${k}"><span>${n}</span><b></b></div>`;
$('#trims').innerHTML = tile('stft','Short trim')+tile('ltft','Long trim'); $('#tiles').innerHTML = TILES.map(t => tile(...t)).join('');
let barKey = '', acCan = null;
function draw() {
  const ago = lastAt ? (Date.now()-lastAt)/1000 : 1e9, flowing = connected && stateKind === 'live' && ago < 5;
  document.documentElement.dataset.look = cfg.look === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day') : cfg.look;
  $('#dot').className = flowing ? 'live' : ['lost','fatal','noign'].includes(stateKind) || (stateKind === 'live') ? 'bad' : stateKind ? 'busy' : '';
  const small = rec ? (rec.fail || !flowing ? 'Not saving right now' : 'Recording '+dur((Date.now()-rec.meta.start)/1000)) : connected ? 'Not recording' : '';
  $('#state').innerHTML = esc(stateKind === 'live' && !flowing ? 'No readings from the car' : stateText.replace(/\. .*/,''))+(small ? '<small>'+small+'</small>' : '');
  $('#pc').hidden = !(connected && demo); const rb = $('#rec'); rb.hidden = !connected || stateKind === 'fatal'; rb.classList.toggle('on',!!rec); rb.lastChild.textContent = rec ? 'Stop' : 'Record';
  // messages across the top
  const b = [];
  if (rec?.fail) b.push(['',rec.fail+'.']);
  if (connected && !flowing && ['lost','noign','live'].includes(stateKind)) b.push(['',(rec ? 'Recording is paused. ' : '')+(stateKind === 'live' ? 'No readings from the car.' : stateText.replace(/\.$/,'')+'.')+(rec ? ' Everything up to '+dur((rec.meta.last-rec.meta.start)/1000)+' is saved.' : '')]);
  if (connected && !demo && !lastAt && ['busy','lost'].includes(stateKind) && Date.now()-begunAt > 7000) b.push(['wait','Still trying to reach '+(device?.name||'the adapter')+'.','again','Pick it again']);
  if (stateKind === 'fatal') b.push(['',stateText+'. Copy the adapter details in Settings and send them to Claude.','bye','OK']);
  if (flowing) { const quiet = Date.now() < quietTill;
    if (alarms.on.hot) b.push(['',`Coolant is at ${Math.round(now.coolant_c)} °C. Stop somewhere safe and let the engine cool.`,'hush',quiet?'Quiet':'Mute']);
    if (alarms.on.lean) b.push(['',`Lean for ${lim.leanS} seconds: ${sg(alarms.leanAvg||0)}% on average. Ease off the throttle.`,'hush',quiet?'Quiet':'Mute']);
    if (alarms.on.volts) b.push(['',`Charging voltage is low: ${now.volts.toFixed(1)} V.`,'hush',quiet?'Quiet':'Mute']); }
  if (away && rec && flowing) { if (Date.now() < away.until) b.push(['wait',`The page was off screen, so ${dur(away.secs)} is missing. Recording the same drive again.`]); else away = null; }
  if (flowing && now.rpm === 0) b.push(['wait', rec ? "The engine is off, so this recording can't show anything about the mix." : recWant ? 'The engine is off. Recording starts by itself when the engine does.' : 'The engine is off. Start it to see trims.']);
  if (fresh && !rec) b.push(['wait','A newer version of the app is ready.','reload','Reload']);
  if (lastSaved) b.push([lastSaved.fail?'':'good', lastSaved.fail ? 'The end of the drive could not be saved. '+lastSaved.fail+'.' : `Recording stopped (${lastSaved.why}). The drive is saved.`, 'send', 'Send file'],);
  const key = JSON.stringify(b); if (key !== barKey) { barKey = key; $('#bars').innerHTML = b.map(x => `<div class="${x[0]}"><span>${esc(x[1])}</span>${x[2] ? `<button data-b="${x[2]}">${x[3]}</button>` : ''}${x[2] === 'send' ? '<button data-b="shut" aria-label="Close">Close</button>' : ''}</div>`).join(''); }
  if (tab === 'live' && connected) drawLive(flowing); if (tab === 'map') mapTick(); if (tab === 'graph') drawGraph(); if (tab === 'check') { const can = stateKind === 'live' && now.rpm > 0; if (ac) acTick(); else if (can !== acCan) { acCan = can; showCheck(); } }
}
function drawLive() {
  const tot = avgTot(), [cls,say] = O.verdict(now,tot); $('#say').textContent = say; $('#say').className = cls;
  $('#tot').className = cls; $('#tot').innerHTML = tot === null || now.rpm === 0 ? '–' : sg(tot)+'<small>%</small>'; $('#tl').textContent = 'Total trim, last 3 s';
  const w = now.rpm === 0 ? 0 : Math.min(25,Math.abs(tot||0))*2, s = $('#scale b'); s.parentNode.className = cls; s.style.cssText = tot >= 0 ? `left:50%;width:${w}%` : `right:50%;width:${w}%`;
  for (const e of $$('[data-n]')) { const k = e.dataset.n, T = TILES.find(x => x[0] === k), old = Date.now()-(at[k]||0); const b = e.lastElementChild;
    b.innerHTML = !(k in now) || old > 20000 ? '–' : T ? now[k].toFixed(T[3]).replace(/\B(?=(\d{3})+$)/,',')+' <small>'+T[2]+'</small>' : sg(now[k],1)+' <small>%</small>';
    e.classList.toggle('old', old > 8000); e.classList.toggle('bad', (k === 'coolant_c' && !!alarms.on.hot) || (k === 'volts' && !!alarms.on.volts)); }
  const c = $('#trend'), r = devicePixelRatio||1, W = c.clientWidth, H = c.clientHeight; if (!W) return; if (c.width !== Math.round(W*r) || c.height !== Math.round(H*r)) { c.width = Math.round(W*r); c.height = Math.round(H*r); }
  const g = c.getContext('2d'), cs = getComputedStyle(document.documentElement), col = n => cs.getPropertyValue(n); g.setTransform(r,0,0,r,0,0); g.clearRect(0,0,W,H);
  const y = v => H/2-Math.max(-30,Math.min(30,v))/30*(H/2-4); g.font = '13px sans-serif'; g.fillStyle = col('--dim'); g.strokeStyle = col('--line'); g.lineWidth = 1;
  for (const v of [20,0,-20]) { g.beginPath(); g.moveTo(30,y(v)); g.lineTo(W,y(v)); g.stroke(); g.fillText(sg(v),0,y(v)+4); }
  g.strokeStyle = col('--ink'); g.lineWidth = 2; g.beginPath(); let p = 0; const T = Date.now(); for (const [t,v] of trend) { const x = W-(T-t)/60000*(W-32); if (x < 30) continue; p && t-p < 3000 ? g.lineTo(x,y(v)) : g.moveTo(x,y(v)); p = t; } g.stroke();
}
function drawMarks() {
  for (const p of $$('#marks [data-k]')) for (const b of p.querySelectorAll('button')) b.setAttribute('aria-pressed', marks[p.dataset.k] === b.dataset.v);
  $('#mapname').innerHTML = '<span>Map</span>'+cfg.maps.slice(-3).map(m => `<button data-m="${esc(m)}" aria-pressed="${marks.map === m}">${esc(m)}</button>`).join('')+'<button data-m="" aria-label="Add a map name">Add</button>';
}
function mark(k,v) { marks[k] = marks[k] === v ? '' : v; if (k === 'map') { cfg.lastMap = marks.map; save(); } if (rec) rec.note('mark '+k+' '+(marks[k]||'none')); drawMarks(); }

// ---------- graph ----------
// end = right edge while paused (null = live). cur = the moment under the finger.
const gs = {src:'live', span:120, end:null, cur:null, hist:null}; const SPANS = [[30,'30 s'],[120,'2 min'],[600,'10 min']];
if (!Array.isArray(cfg.sig) || !cfg.sig.length) cfg.sig = ['total','rpm','map_kpa','speed'];
const gh = () => gs.src === 'live' ? hist : gs.hist;
async function showGraph() {
  const ds = await allDrives().catch(() => []); $('#gsrc').innerHTML = [['live','Live now'],...ds.map(d => [d.id,nameOf(d)])].map(x => `<option value="${esc(x[0])}" ${x[0] === gs.src ? 'selected' : ''}>${esc(x[1])}</option>`).join('');
  graphBar(); drawGraph(true);
}
function graphBar() {
  const h = gh(), saved = gs.src !== 'live'; $('#gspan').innerHTML = SPANS.concat(saved ? [[0,'All']] : []).map(([s,l]) => `<button data-span="${s}" aria-pressed="${gs.span === s}">${l}</button>`).join('');
  $('#gpause').hidden = saved; $('#gpause').textContent = gs.end === null ? 'Pause' : 'Go live'; $('#gpause').className = gs.end === null ? '' : 'main';
  const have = Object.keys(GRAPH.LANES).filter(k => (h && h.s[k]) || (!h || !h.t1) && ['total','stft','ltft','rpm','map_kpa','load','speed','throttle','o2s1_v'].includes(k) || cfg.sig.includes(k));
  $('#gsig').innerHTML = have.map(k => `<button data-sig="${k}" aria-pressed="${cfg.sig.includes(k)}">${GRAPH.LANES[k][0]}</button>`).join(''); gs.have = h ? Object.keys(h.s).length : 0;
}
async function openGraph(id) {
  gs.src = id; gs.cur = null; gs.end = null; gs.hist = null;
  if (id !== 'live') { if (rec && rec.meta.id === id) await rec.flush(); const h = new GRAPH.Hist(); O.eachRow(await csvOf(id), (t,v,m) => { h.marks(t,m); h.add(t,v); }); if (gs.src !== id) return; gs.hist = h; gs.span = 0; } else if (!gs.span) gs.span = 120;
  graphBar(); drawGraph(true);
}
function range() {
  const h = gh(); if (!h) return null; if (gs.src !== 'live') { const b = Math.max(h.t1||1,1), s = gs.span && gs.span < b ? gs.span : b, e = gs.end === null ? s : Math.max(s,Math.min(b,gs.end)); return [e-s,e,0,b,s]; }
  const n = Date.now()/1000, e = gs.end === null ? n : gs.end; return [e-gs.span,e,h.t0,h.t1,gs.span];
}
let gAt = 0, gCost = 0;
function drawGraph(force) {
  const h = gh(), R = range(), c = $('#gc'); if (!h || !R) return; if (gs.have !== Object.keys(h.s).length) graphBar();
  const frozen = gs.src !== 'live' || gs.end !== null; if (!force && (frozen || Date.now()-gAt < Math.max(240,gCost*12))) return; gAt = Date.now(); const p0 = performance.now();
  const box = $('main').clientHeight, wide = innerWidth >= 720, n = cfg.sig.length, H = Math.max(Math.min(box-(wide ? 90 : 120), n*190), n*(wide ? 74 : 88)+42); if (c.style.height !== H+'px') c.style.height = H+'px';
  const cs = getComputedStyle(document.documentElement), col = k => cs.getPropertyValue(k).trim(), saved = gs.src !== 'live', edge = R[1];
  const label = t => saved ? dur(t) : gs.end === null && Math.abs(t-edge) < .5 ? 'Now' : new Date(t*1000).toTimeString().slice(0,8);
  GRAPH.draw(c, h, {keys:cfg.sig, from:R[0], to:R[1], cur:gs.cur, label, ink:col('--ink'), dim:col('--dim'), line:col('--line'), fill:col('--fill'), accent:col('--rich'), back:col('--bg')});
  const sl = $('#gpos'), lo = R[2]+R[4], hi = saved ? R[3] : Math.max(R[3]||0,gs.end||0); sl.hidden = !frozen || !(hi > lo+.5); if (!sl.hidden && document.activeElement !== sl) sl.value = (R[1]-lo)/(hi-lo)*1000;
  $('#gsay').textContent = !h.t1 ? (connected ? 'Waiting for readings.' : 'Connect to the car to see it live, or pick a saved drive below.') : gs.cur !== null ? '' : 'Touch the graph to read the values at one moment.'; $('#gsay').hidden = !$('#gsay').textContent;
  gCost = performance.now()-p0;
}
{ const c = $('#gc'); let down = false; const move = e => { const R = range(); if (!R || !gh()?.t1) return; if (gs.src === 'live' && gs.end === null) { gs.end = R[1]; graphBar(); } const Q = range(); gs.cur = GRAPH.timeAt(c, e.clientX-c.getBoundingClientRect().left, Q[0], Q[1]); drawGraph(true); };
  c.addEventListener('pointerdown', e => { down = true; try { c.setPointerCapture(e.pointerId); } catch {} move(e); }); c.addEventListener('pointermove', e => { if (down) move(e); }); for (const x of ['pointerup','pointercancel']) c.addEventListener(x, () => down = false);
  $('#gpos').addEventListener('input', e => { const R = range(), lo = R[2]+R[4], hi = gs.src !== 'live' ? R[3] : Math.max(R[3],gs.end||0); gs.end = lo+(hi-lo)*e.target.value/1000; gs.cur = null; drawGraph(true); }); }
addEventListener('resize', () => tab === 'graph' && drawGraph(true));

// ---------- map and compare ----------
const sel = {src:'live',a:'',b:'',mode:'map',fa:'',fb:''}; let grid = null, cmp = null, cellSay = '';
const nameOf = d => new Date(d.start).toLocaleString('en',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hour12:false})+(d.demo ? ', pretend' : '')+', '+dur((d.last-d.start)/1000);
const FILT = [['','Whole drive'],['fuel=gas','On gas'],['fuel=petrol','On petrol'],['ac=on','AC on'],['ac=off','AC off']];
const filts = () => FILT.concat(cfg.maps.map(m => ['map='+m,'Map '+m]));
async function load(id, f = '') { const m = new O.TrimMap(), [k,...r] = f.split('='), val = r.join('='); if (rec && rec.meta.id === id) await rec.flush();
  O.eachRow(await csvOf(id), (t,v,mk) => { if (!f || mk[k] === val) m.add(t,v); }); return m; }
const tint = v => { const a = Math.min(1,Math.abs(v)/20)*.88+.07, n = document.documentElement.dataset.look === 'night'; return Math.abs(v) < 1 ? '' : `background:rgba(${v > 0 ? '192,47,0' : '11,79,179'},${a});color:${a > .8 || n ? '#fff' : 'inherit'}`; };
function table(cells, val, min) {
  return `<table class="grid"><thead><tr><th style="width:36px">kPa</th>${O.RPM.map((r,i) => `<th>${r/1000}k${i === O.RPM.length-1 ? '+' : ''}</th>`).join('')}</tr></thead><tbody>${O.KPA.map((k,j) => j).reverse().map(j => `<tr><th>${O.KPA[j]}</th>${O.RPM.map((_,i) => { const c = cells[i+','+j]; return c ? `<td data-c="${i},${j}" class="${c.n < min ? 'few' : ''}" style="${tint(val(c))}">${sg(val(c))}</td>` : `<td data-c="${i},${j}"></td>`; }).join('')}</tr>`).join('')}</tbody></table>`;
}
async function showMap() {
  const ds = await allDrives().catch(() => []), has = ds.length > 0, opt = (l,v) => l.map(x => `<option value="${esc(x[0])}" ${x[0] === v ? 'selected' : ''}>${esc(x[1])}</option>`).join('');
  const dl = ds.map(d => [d.id,nameOf(d)]); if (!sel.a && dl[0]) sel.a = dl[Math.min(1,dl.length-1)][0]; if (!sel.b && dl[0]) sel.b = dl[0][0];
  const head = `<div class="row" style="margin-bottom:12px"><button data-mode="map" aria-pressed="${sel.mode === 'map'}">One drive</button><button data-mode="cmp" aria-pressed="${sel.mode === 'cmp'}" ${has ? '' : 'disabled'}>Compare two</button></div>`;
  const axis = 'Columns are rpm in thousands. Rows are manifold pressure in kPa.';
  if (sel.mode === 'map') {
    $('#map').innerHTML = `<div class="wide"><div class="card"><div id="grid"></div></div><div class="card">${head}<div class="two" style="margin-bottom:12px"><label>Drive<select id="src">${opt([['live','Since you connected'],...dl],sel.src)}</select></label><label>Part<select id="fa" ${sel.src === 'live' ? 'disabled' : ''}>${opt(filts(),sel.fa)}</select></label></div><p id="cell"></p><p class="dim">Each number is the average total trim in percent. Plus means the car was adding fuel, so it was lean. Pale numbers have few readings. ${axis}</p><p class="dim">These are not the rows of the AEB map. AEB uses petrol injection time, which this adapter can't read.</p></div></div>`;
    grid = sel.src === 'live' ? live : await load(sel.src, sel.fa); mapPaint();
  } else {
    $('#map').innerHTML = `<div class="wide"><div class="card"><div id="grid"></div></div><div class="card">${head}<div class="two" style="margin-bottom:12px"><label>First<select id="ca">${opt(dl,sel.a)}</select></label><label>Part<select id="cfa">${opt(filts(),sel.fa)}</select></label><label>Second<select id="cb">${opt(dl,sel.b)}</select></label><label>Part<select id="cfb">${opt(filts(),sel.fb)}</select></label></div><div id="cres"></div><p id="cell"></p><p class="dim">Each number is the second minus the first. Minus means the second was less lean. Only spots with at least 15 readings in both are compared. ${axis}</p></div></div>`;
    const [a,b] = [await load(sel.a,sel.fa), await load(sel.b,sel.fb)]; cmp = O.compare(a,b); if (!$('#cres')) return; $('#grid').innerHTML = table(cmp.cells, c => c.d, 15);
    $('#cres').innerHTML = cmp.shared ? `<div class="big ${cmp.d > 1 ? 'lean' : cmp.d < -1 ? 'rich' : ''}">${sg(cmp.d,1)}%</div><p>${Math.abs(cmp.d) < 1 ? 'About the same trim' : cmp.d < 0 ? 'The second is less lean' : 'The second is leaner'} across ${cmp.shared} shared ${cmp.shared === 1 ? 'spot' : 'spots'}.</p>` : '<h2>Nothing to compare yet</h2><p>These two share no spot with enough steady, warm readings. Drive the same road, or pick other parts.</p>';
  }
}
function mapPaint() { if (!grid || !$('#grid') || sel.mode !== 'map') return; $('#grid').innerHTML = table(grid.cells, c => (c.st+c.lt)/c.n, 15); if (!cellSay) $('#cell').innerHTML = grid.used ? `<b>${grid.used.toLocaleString('en')}</b> steady, warm readings used. Tap a spot for details.` : '<b>No readings here yet.</b> It fills in once the engine is warm and the throttle is steady.'; }
let mapAt = 0; function mapTick() { if (sel.mode !== 'map' || sel.src !== 'live') return; if (Date.now()-mapAt > 1000) { mapAt = Date.now(); grid = live; mapPaint(); } const k = O.TrimMap.cell(now); $$('#grid td').forEach(t => t.classList.toggle('here', connected && t.dataset.c === k)); }

// ---------- checks: codes and AC test ----------
const DTC = {P0101:'Air flow sensor reading out of range',P0102:'Air flow sensor signal low',P0106:'Manifold pressure sensor out of range',P0113:'Intake air sensor signal high',P0116:'Coolant sensor out of range',P0117:'Coolant sensor signal low',P0118:'Coolant sensor signal high',P0122:'Throttle sensor signal low',P0123:'Throttle sensor signal high',P0125:'Coolant too cold for closed loop',P0128:'Coolant stays below thermostat temperature',P0130:'Front O2 sensor circuit',P0131:'Front O2 sensor voltage low',P0132:'Front O2 sensor voltage high',P0133:'Front O2 sensor slow',P0134:'Front O2 sensor inactive',P0135:'Front O2 sensor heater',P0136:'Rear O2 sensor circuit',P0141:'Rear O2 sensor heater',P0171:'Mix too lean',P0172:'Mix too rich',P0201:'Injector 1 circuit',P0202:'Injector 2 circuit',P0203:'Injector 3 circuit',P0204:'Injector 4 circuit',P0300:'Misfires in several cylinders',P0301:'Misfire, cylinder 1',P0302:'Misfire, cylinder 2',P0303:'Misfire, cylinder 3',P0304:'Misfire, cylinder 4',P0325:'Knock sensor circuit',P0335:'Crankshaft position sensor circuit',P0340:'Camshaft position sensor circuit',P0420:'Catalytic converter below its limit',P0442:'Small fuel vapour leak',P0443:'Purge valve circuit',P0500:'Vehicle speed sensor',P0505:'Idle control',P0506:'Idle too low',P0507:'Idle too high',P0562:'System voltage low',P0563:'System voltage high',P0700:'Gearbox computer has a fault',P0705:'Gear position switch',P0715:'Gearbox input speed sensor',P0720:'Gearbox output speed sensor',P0725:'Engine speed signal to the gearbox'};
const dname = c => DTC[c] || (/^P[13]|^[BCU][1-3]/.test(c) ? "Maker's own code. Look it up for Mitsubishi" : 'Standard code. Look it up by its number');
function codesHtml() {
  if (!codesRes) return ''; if (codesRes.err) return `<p class="lean">${esc(codesRes.err)}</p>`;
  return codesRes.map(m => { if (!m.stored && !m.pending) return `<p><b>${m.who}:</b> didn't answer.</p>`;
    const all = new Map(); for (const [k,l] of [['stored','Confirmed'],['pending','Seen, not confirmed yet'],['permanent','Permanent record']]) (m[k]||[]).forEach(c => { if (k !== 'pending' || !all.has(c)) all.set(c,[...(all.get(c)||[]),l]); });
    return `<p style="margin-bottom:4px"><b>${m.who}:</b> ${all.size ? all.size+(all.size === 1 ? ' code' : ' codes') : 'no codes'}</p>`+[...all].map(([c,l]) => `<p><span class="code">${c}</span><br>${esc(dname(c))}<br><span class="dim">${l.join(', ')}</span></p>`).join(''); }).join('');
}
function acHtml() {
  if (!ac) return `<p>Shows how much AC load changes the trim: 3 minutes with AC on, then 3 minutes off. Keep the same steady speed, or stay parked and idling.</p><button class="main" data-a="acgo" ${stateKind === 'live' && now.rpm > 0 ? '' : 'disabled'}>Start AC test</button>${stateKind !== 'live' ? '<p class="dim" style="margin-top:8px">Connect to the car first.</p>' : now.rpm > 0 ? '' : '<p class="dim" style="margin-top:8px">Start the engine first.</p>'}`;
  if (ac.phase === 'ready') return `<p><b>Turn the AC on</b>, settle at a steady speed, then tap the button.</p><div class="row"><button class="main" data-a="acon">AC is on</button><button data-a="acno">Cancel</button></div>`;
  if (ac.phase === 'switch') return `<p><b>Turn the AC off</b> and keep the same speed, then tap the button.</p><div class="row"><button class="main" data-a="acoff">AC is off</button><button data-a="acno">Cancel</button></div>`;
  if (ac.phase !== 'done') return `<p>AC ${ac.phase}. Hold the speed steady.</p><div class="big" id="acleft"></div><p id="acnow" class="dim"></p><button data-a="acno">Cancel</button>`;
  const r = ac.res; if (r.d === undefined) return `<h2>No result</h2><p>${r.why[0]}</p><button data-a="acno">Done</button>`;
  return `<div class="big">${sg(r.d,1)}%</div><p>${Math.abs(r.d) < 2 ? 'AC barely changes the trim.' : r.d > 0 ? 'The engine runs leaner with AC on.' : 'The engine runs less lean with AC on.'} On: ${sg(r.on,1)}%. Off: ${sg(r.off,1)}%.</p>${r.ok ? `<p>A fair comparison: ${r.parked ? 'parked' : Math.round(r.spdOn)+' and '+Math.round(r.spdOff)+' km/h'}, ${Math.round(r.rpmOn)} and ${Math.round(r.rpmOff)} rpm.</p>` : `<p class="lean"><b>Not a fair comparison.</b> ${r.why.map(esc).join(' ')} Run it again.</p>`}<button data-a="acno">Done</button>`;
}
function showCheck() { $('#check').innerHTML = `<div class="wide"><div class="card"><h2>AC test</h2>${acHtml()}</div><div class="card"><h2>Fault codes</h2><p>Reads the engine and gearbox codes. It never clears them.</p><button data-a="codes" ${stateKind === 'live' ? '' : 'disabled'}>Read codes</button><div style="margin-top:12px">${codesHtml()}</div></div></div>`; acTick(); }
function acTick() { const e = $('#acleft'); if (!e || !ac) return; e.textContent = dur(ac.secs-ac.el); $('#acnow').textContent = 'speed' in now ? `${Math.round(now.speed)} km/h, ${Math.round(now.rpm)} rpm. The clock waits if readings stop.` : ''; }

// ---------- drives ----------
let asking = '', openText = null;
async function showDrives() {
  let ds; try { ds = await allDrives(); } catch { $('#drives').innerHTML = "<h2>This browser won't let the app save drives</h2><p>Leave private browsing, then open the page again.</p>"; return; }
  $('#drives').innerHTML = ds.length ? ds.map(d => { const on = rec && rec.meta.id === d.id, m = on ? rec.meta : d; return `<div class="card"><h2>${esc(nameOf(m))}</h2><p class="dim" style="margin-bottom:8px">${m.rows.toLocaleString('en')} readings${m.gaps ? `, ${m.gaps} ${m.gaps === 1 ? 'gap' : 'gaps'} (${dur(m.lost)} missing)` : ', no gaps'}${on ? '. Recording now' : m.done ? '' : '. Cut off, but saved up to that point'}</p><div class="row"><button class="main" data-send="${esc(d.id)}">Send file</button><button data-graph="${esc(d.id)}">Graph</button><button data-see="${esc(d.id)}">Map</button>${on ? '' : asking === d.id ? `<button data-del="${esc(d.id)}" style="border-color:var(--warn);color:var(--warn)">Delete for good</button><button data-del="">Keep</button>` : `<button data-ask="${esc(d.id)}">Delete</button>`}</div>${openText === d.id ? `<p style="margin:10px 0 8px">No file? Copy the drive and paste it in the chat.</p><button data-copy="${esc(d.id)}">Copy drive</button>` : ''}</div>`; }).join('')+'<p class="dim">Drives live only in this browser. Clearing its data deletes them, so send the ones you want to keep.</p>' : '<h2>No drives yet</h2><p>A drive starts recording by itself once the engine runs. You can switch that off in Settings.</p>';
}
const ready = {};
async function send(id) {
  openText = id; if (tab !== 'drives') show('drives'); else showDrives();
  if (!ready[id] || (rec && rec.meta.id === id)) { if (rec && rec.meta.id === id) await rec.flush(); ready[id] = await csvOf(id); }
  const f = new File([ready[id]], id+'.csv', {type:'text/csv'});
  try { if (navigator.canShare?.({files:[f]})) { await navigator.share({files:[f],title:id}); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = id+'.csv'; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ---------- settings ----------
function showSet() {
  const seg = (k,o) => `<div class="row">${o.map(([v,l]) => `<button data-s="${k}" data-v='${JSON.stringify(v)}' aria-pressed="${cfg[k] === v}">${l}</button>`).join('')}</div>`;
  const f = (k,l,n) => `<label>${l}<input id="lim-${k}" inputmode="decimal" type="number" step="${n}" value="${lim[k]}"></label>`;
  $('#set').innerHTML = `<div class="wide"><div class="card"><h2>Warnings</h2><p>A warning needs the problem to last, so a single trim spike never sets it off.</p><div class="two">${f('lean','Lean above (total trim, %)',1)}${f('leanS','For this many seconds',5)}${f('hot','Coolant at or above (°C)',1)}${f('volts','Charging below (V)',.1)}</div><p class="dim" style="margin-top:10px">Repair guides call total trim near 20% a large correction, and charging below 13 V a fault to check. A normal charge is 13.5 to 14.5 V. The 105 °C coolant limit is an estimate, not a Mitsubishi figure.</p><div class="row"><button data-a="limreset">Back to the usual limits</button></div></div>
<div class="card"><h2>Sound</h2>${seg('sound',[[true,'On'],[false,'Off']])}<p style="margin-top:8px"><button data-a="test">Test the sound</button></p><p class="dim">On an iPhone, turn silent mode off. When the app connects by itself, tap the screen once so the sound can play.</p></div>
<div class="card"><h2>Recording</h2>${seg('autorec',[[true,'Starts by itself'],[false,'Only when I tap Record']])}<p class="dim" style="margin-top:8px">${!connected ? 'Keep this page open and on screen while you drive.' : held === 'yes' ? 'The screen is being kept on. Keep this page open while you drive.' : held === 'bluefy' ? 'Bluefy was asked to keep the screen on. If it still goes dark, set Auto-Lock to Never for the drive.' : "I can't be sure the screen stays on here. Set Auto-Lock to Never for the drive, and keep this page open."}</p></div>
<div class="card"><h2>Screen</h2>${seg('look',[['auto','Auto'],['day','Day'],['night','Night']])}</div>
<div class="card"><h2>Adapter</h2><div class="row">${connected ? '<button data-a="bye">Disconnect</button>' : ''}${store.get('adapter',null) ? '<button data-a="forget">Forget my adapter</button>' : ''}<button data-a="details">Copy adapter details</button></div><p class="dim" id="copied" style="margin-top:8px">${connected && reader?.rate ? reader.rate.toFixed(1)+' readings of trim, rpm and pressure a second.' : 'Useful if the adapter won\'t connect.'}</p><p class="dim">Version ${VER}</p></div></div>`;
}
async function copy(t, el) { let ok = false; try { await navigator.clipboard.writeText(t); ok = true; } catch { const a = document.createElement('textarea'); a.value = t; document.body.append(a); a.select(); try { ok = document.execCommand('copy'); } catch {} a.remove(); } if (el) el.textContent = ok ? 'Copied' : "Copying didn't work here"; }

// ---------- taps ----------
function show(t) { tab = t; const st = t === 'live' && !connected; for (const s of $$('main>section')) s.hidden = st ? s.id !== 'start' : s.id !== t; $$('nav button').forEach(b => b.dataset.tab === t ? b.setAttribute('aria-current','page') : b.removeAttribute('aria-current')); $('main').scrollTop = 0; cellSay = '';
  if (t === 'live') drawMarks(); if (t === 'graph') showGraph(); if (t === 'map') showMap(); if (t === 'check') showCheck(); if (t === 'drives') showDrives(); if (t === 'set') showSet(); draw(); }
document.addEventListener('click', async e => {
  const b = e.target.closest('button,td[data-c]'); if (!b) return; sound(); const d = b.dataset;
  if (d.tab) { asking = ''; openText = null; show(d.tab); }
  else if (b.id === 'go') connect(false); else if (b.id === 'goall') connect(true); else if (b.id === 'sim') begin(simLink, true);
  else if (b.id === 'rec') { if (rec) { recWant = false; stopRec('you tapped Stop'); } else { recWant = force = true; if (stateKind === 'live') startRec(); } }
  else if (d.b === 'reload') location.reload(); else if (d.b === 'again') connect(false); else if (d.b === 'hush') { quietTill = Date.now()+600000; draw(); } else if (d.b === 'shut') { lastSaved = null; draw(); } else if (d.b === 'send') { const id = lastSaved.id; lastSaved = null; send(id); draw(); } else if (d.b === 'bye' || d.a === 'bye') disconnect();
  else if (b.closest('[data-k]')) mark(b.closest('[data-k]').dataset.k, d.v);
  else if ('m' in d) { if (d.m) mark('map',d.m); else { $('#mapname').innerHTML = '<span>Map</span><input id="newmap" maxlength="12" placeholder="v11" aria-label="Map name"><button id="addmap" style="flex:none;padding:8px 16px">Save</button>'; $('#newmap').focus(); } }
  else if (b.id === 'addmap') { const n = $('#newmap').value.replace(/[,"\r\n=]/g,' ').trim(); if (n) { cfg.maps = cfg.maps.filter(x => x !== n).concat(n); marks.map = ''; mark('map',n); save(); } drawMarks(); }
  else if (d.span) { gs.span = +d.span; gs.cur = null; graphBar(); drawGraph(true); }
  else if (d.sig) { const on = cfg.sig.includes(d.sig); if (!on) cfg.sig = Object.keys(GRAPH.LANES).filter(k => k === d.sig || cfg.sig.includes(k)); else if (cfg.sig.length > 1) cfg.sig = cfg.sig.filter(k => k !== d.sig); save(); graphBar(); drawGraph(true); }
  else if (b.id === 'gpause') { gs.end = gs.end === null ? Date.now()/1000 : null; gs.cur = null; graphBar(); drawGraph(true); }
  else if (d.graph) { await openGraph(d.graph); show('graph'); }
  else if (d.mode) { sel.mode = d.mode; showMap(); }
  else if (d.c) { const [i,j] = d.c.split(',').map(Number), where = `${O.RPM[i].toLocaleString('en')} rpm, ${O.KPA[j]-5} to ${O.KPA[j]+5} kPa`; const c = (sel.mode === 'map' ? grid : cmp)?.cells[d.c]; cellSay = where; $('#cell').innerHTML = `<b>${where}:</b> `+(!c ? 'no readings.' : sel.mode === 'map' ? `${sg((c.st+c.lt)/c.n,1)}% total. Short ${sg(c.st/c.n,1)}, long ${sg(c.lt/c.n,1)}, from ${c.n} readings.` : `${sg(c.a,1)}% then ${sg(c.b,1)}%.`); }
  else if (d.a === 'codes') { b.disabled = true; b.textContent = 'Reading'; try { codesRes = await reader.codes(); if (rec) rec.note('codes '+codesRes.map(m => m.who+': '+[...new Set([...(m.stored||[]),...(m.pending||[])])].join(' ')).join('; ')); } catch (x) { codesRes = {err:x.message}; } if (tab === 'check') showCheck(); }
  else if (d.a === 'acgo') { ac = new O.AcTest(testSecs, Math.min(20,testSecs/4)); ac.phase = 'ready'; showCheck(); } else if (d.a === 'acon') { ac.phase = 'on'; if (marks.ac !== 'on') mark('ac','on'); showCheck(); } else if (d.a === 'acoff') { ac.next(); if (marks.ac !== 'off') mark('ac','off'); showCheck(); } else if (d.a === 'acno') { ac = null; showCheck(); }
  else if (d.send) send(d.send); else if (d.copy) copy(await csvOf(d.copy), b); else if (d.see) { sel.mode = 'map'; sel.src = d.see; sel.fa = ''; show('map'); } else if (d.ask) { asking = d.ask; showDrives(); }
  else if ('del' in d) { asking = ''; if (d.del) await tx(['drives','parts'],'readwrite', t => { t.objectStore('drives').delete(d.del); const q = t.objectStore('parts').index('drive').openCursor(d.del); q.onsuccess = () => { const c = q.result; if (c) { c.delete(); c.continue(); } }; }); if (gs.src === d.del) openGraph('live'); if (sel.src === d.del) sel.src = 'live'; if (sel.a === d.del) sel.a = ''; if (sel.b === d.del) sel.b = ''; showDrives(); }
  else if (d.s) { cfg[d.s] = JSON.parse(d.v); if (d.s === 'autorec') recWant = cfg.autorec; save(); showSet(); draw(); } else if (d.a === 'limreset') { Object.assign(lim,O.LIMITS); save(); showSet(); } else if (d.a === 'test') beep(); else if (d.a === 'forget') { store.set('adapter',null); try { device?.forget?.(); } catch {} await disconnect(); startSay(''); } else if (d.a === 'details') copy('Adapter: '+(device?.name||'none')+'\n'+navigator.userAgent+'\nVersion '+VER+'\n'+logs.join('\n')+'\nNow: '+stateText+(reader?.rate ? ', '+reader.rate.toFixed(1)+' rounds a second' : '')+(lastAt ? ', last reading '+((Date.now()-lastAt)/1000).toFixed(1)+' s ago\nLatest values: '+JSON.stringify(now) : ', no readings yet')+(rec ? '\nRecording: '+rec.meta.rows+' readings, '+rec.meta.gaps+' gaps' : ''), $('#copied'));
});
document.addEventListener('change', e => { const i = e.target.id, v = e.target.value; if (i.startsWith('lim-')) { const k = i.slice(4), r = {lean:[8,50],leanS:[10,300],hot:[90,130],volts:[11,14.5]}[k]; if (v !== '' && isFinite(v)) lim[k] = Math.min(r[1],Math.max(r[0],+v)); e.target.value = lim[k]; save(); }
  if (i === 'gsrc') openGraph(v);
  const m = {src:'src',fa:'fa',ca:'a',cb:'b',cfa:'fa',cfb:'fb'}[i]; if (m) { sel[m] = v; cellSay = ''; showMap(); } });
let testSecs = 180;
// A long silence ends the drive, so the file is whole. New readings after that start a new one.
setInterval(() => { if (rec && Date.now()-(rec.lastRow||rec.meta.start) > CARRY && document.visibilityState === 'visible' && Date.now()-shownAt > 20000) stopRec('no readings for 30 minutes'); draw(); if (connected && document.visibilityState === 'visible' && (!lock || lock.released) && Date.now()-askedAt > 15000) awake(); }, 250);
// hooks for tests, only ever for the pretend car
window.pretend = { get g() { return {cost:gCost, rate:reader?.rate, gs, n:Object.fromEntries(Object.entries(gh()?.s||{}).map(([k,s]) => [k,s.t.length]))}; }, opt:simOpt, sleep() { simNow.o.mute = true; }, drop(ms = 0) { simDown = Date.now()+ms; simNow?.drop(); }, set(o) { Object.assign(simOpt,o); if (simNow) Object.assign(simNow.o,o); }, secs(n) { testSecs = n; }, get rec() { return rec; } };
show('live'); autoConnect();
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoConnect(); });
setInterval(() => { if (!connected && document.visibilityState === 'visible' && $('#start h1').textContent === 'Bluetooth is off') autoConnect(); }, 4000);
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost') && window.top === window.self) { const had = navigator.serviceWorker.controller; navigator.serviceWorker.register('sw.js').catch(() => {}); if (had) navigator.serviceWorker.addEventListener('controllerchange', () => { fresh = true; draw(); }); }
}
