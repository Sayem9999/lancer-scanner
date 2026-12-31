// Stacked lines on one time axis. Holds the readings, and draws only when asked, so it never slows the adapter.
(function (root) {
'use strict';
const LANES = { total:['Total trim','%',1,-20,20], stft:['Short trim','%',1,-20,20], ltft:['Long trim','%',1,-20,20], rpm:['Engine rpm','',0,500,2500], map_kpa:['Manifold','kPa',0,20,100], load:['Load','%',0,0,100], speed:['Speed','km/h',0,0,60], throttle:['Throttle','%',0,0,50], o2s1_v:['O2 sensor','V',2,0,1], o2s2_v:['Rear O2','V',2,0,1], timing:['Timing','°',0,-10,50], coolant_c:['Coolant','°C',0,60,110], intake_c:['Intake air','°C',0,20,70], volts:['Charging','V',1,11,15], cmd_lambda:['Asked mix','',2,.8,1.2], maf_gs:['Air flow','g/s',1,0,30], o2s1_lambda:['Mix sensor','',2,.8,1.2], o2s1_lambda_b:['Mix sensor B','',2,.8,1.2] };
const GAP = 5;        // seconds without a reading: leave the line blank
class Hist {
  constructor(keep = Infinity) { this.keep = keep; this.s = {}; this.ev = []; this.t0 = null; this.t1 = null; this.m = {}; }
  add(t, v) {
    if (this.t0 === null) this.t0 = t; this.t1 = t;
    if ('ltft' in v) this.lt = v.ltft;
    if ('stft' in v && this.lt !== undefined) this.put('total', t, v.stft+this.lt);
    for (const k in v) if (LANES[k]) this.put(k, t, v[k]);
  }
  put(k, t, x) { const s = this.s[k] || (this.s[k] = {t:[],v:[]}); s.t.push(t); s.v.push(x);
    if (s.t.length % 500 === 0 && t-s.t[0] > this.keep*1.2) { const i = at(s.t, t-this.keep); s.t.splice(0,i); s.v.splice(0,i); this.t0 = Math.max(this.t0, t-this.keep); } }
  marks(t, m) { for (const k of ['fuel','ac','map']) if ((m[k]||'') !== (this.m[k]||'')) { this.m[k] = m[k]; if (m[k]) this.ev.push([t, k === 'ac' ? 'AC '+m[k] : k === 'map' ? 'Map '+m[k] : m[k] === 'gas' ? 'Gas' : 'Petrol']); } }
  value(k, t) { const s = this.s[k]; if (!s) return null; let i = at(s.t,t); if (i > 0 && (i >= s.t.length || t-s.t[i-1] < s.t[i]-t)) i--; return Math.abs(s.t[i]-t) <= GAP/2 ? s.v[i] : null; }
}
function at(a, x) { let l = 0, h = a.length; while (l < h) { const m = (l+h)>>1; a[m] < x ? l = m+1 : h = m; } return l; }        // first index at or after x
const fmt = (k, x) => { const d = LANES[k][2], sign = /total|ft$/.test(k) && +x.toFixed(d) > 0 ? '+' : ''; return sign + x.toFixed(d).replace('-','−').replace(/\B(?=(\d{3})+$)/,d ? '' : ','); };
// o: {keys, from, to, cur, label(t), ink, dim, line, fill, accent}
function draw(c, h, o) {
  const r = Math.min(2, root.devicePixelRatio||1), W = c.clientWidth, H = c.clientHeight; if (!W || !H) return;
  if (c.width !== Math.round(W*r) || c.height !== Math.round(H*r)) { c.width = Math.round(W*r); c.height = Math.round(H*r); }
  const g = c.getContext('2d'); g.setTransform(r,0,0,r,0,0); g.clearRect(0,0,W,H);
  const L = 38, top = 22, bot = 20, n = o.keys.length, lane = (H-top-bot)/n, X = t => L+(t-o.from)/(o.to-o.from)*(W-L-1);
  g.font = '13px sans-serif'; g.textBaseline = 'middle';
  // time
  g.fillStyle = o.dim; for (let i = 0; i <= 2; i++) { const t = o.from+(o.to-o.from)*i/2; g.textAlign = i === 0 ? 'left' : i === 1 ? 'center' : 'right'; g.fillText(o.label(t), i === 0 ? L : i === 1 ? (L+W)/2 : W-1, H-8); }
  const heads = []; o.keys.forEach((k, j) => {
    const y0 = top+lane*j, y1 = y0+lane, s = h.s[k], D = LANES[k]; let lo = D[3], hi = D[4], i0 = 0, i1 = 0;
    if (s) { i0 = Math.max(0,at(s.t,o.from)-1); i1 = Math.min(s.t.length,at(s.t,o.to)+1); for (let i = i0; i < i1; i++) { if (s.v[i] < lo) lo = s.v[i]; if (s.v[i] > hi) hi = s.v[i]; } }
    const step = D[2] === 2 ? .2 : D[4]-D[3] > 500 ? 500 : D[4]-D[3] > 5 ? 10 : 1; lo = Math.floor(lo/step+1e-6)*step; hi = Math.ceil(hi/step-1e-6)*step;
    const a = y0+24, b = y1-6, Y = v => b-(v-lo)/(hi-lo)*(b-a);
    g.strokeStyle = o.line; g.lineWidth = 1; g.beginPath(); g.moveTo(0,y1); g.lineTo(W,y1); g.stroke();
    g.fillStyle = o.fill; g.fillRect(L,a,W-L,b-a);
    if (lo < 0 && hi > 0) { g.strokeStyle = o.dim; g.beginPath(); g.moveTo(L,Y(0)); g.lineTo(W,Y(0)); g.stroke(); }
    g.fillStyle = o.dim; g.textAlign = 'right'; const f = x => fmt(k,x).replace('+','').replace(/\.0+$/,'').replace(/,(\d)00$/,'.$1k'); g.fillText(f(hi),L-4,a+6); g.fillText(f(lo),L-4,b-6);
    // the line: at most a low and a high per pixel, blank across gaps
    if (s && i1 > i0) { g.save(); g.beginPath(); g.rect(L,a-2,W-L,b-a+4); g.clip(); g.strokeStyle = o.ink; g.lineWidth = 2; g.lineJoin = 'round'; g.beginPath();
      let px = -1e9, mn = 0, mx = 0, last = 0, pt = -1e9, open = false; const flush = () => { if (open && mn !== mx) { g.lineTo(px,Y(mn)); g.lineTo(px,Y(mx)); g.lineTo(px,Y(last)); } };
      for (let i = i0; i < i1; i++) { const x = X(s.t[i]), v = s.v[i];
        if (s.t[i]-pt > GAP) { flush(); g.moveTo(x,Y(v)); g.lineTo(x+.5,Y(v)); px = x; mn = mx = last = v; open = true; }
        else if (x-px < 1) { if (v < mn) mn = v; if (v > mx) mx = v; last = v; }
        else { flush(); g.lineTo(x,Y(v)); px = x; mn = mx = last = v; }
        pt = s.t[i]; }
      flush(); g.stroke(); g.restore(); }
    // name and value
    const val = o.cur !== null ? h.value(k,o.cur) : s && s.t.length && o.to-s.t[s.t.length-1] < GAP ? s.v[s.v.length-1] : null;
    heads.push([D[0], val === null ? '–' : fmt(k,val)+(D[1] ? ' '+D[1] : ''), y0+12]);
  });
  // marks and the finger line
  let end = -1e9; g.textAlign = 'left'; for (const [t,l] of h.ev) { if (t < o.from || t > o.to) continue; const x = X(t); g.strokeStyle = o.accent; g.lineWidth = 1.5; g.setLineDash([5,4]); g.beginPath(); g.moveTo(x,top); g.lineTo(x,H-bot); g.stroke(); g.setLineDash([]);
    const w = g.measureText(l).width, tx = Math.min(x,W-w-1); if (tx > end+6) { g.fillStyle = o.accent; g.fillText(l,tx,9); end = tx+w; } }
  if (o.cur !== null && o.cur >= o.from && o.cur <= o.to) { const x = X(o.cur); g.strokeStyle = o.ink; g.lineWidth = 1.5; g.beginPath(); g.moveTo(x,top); g.lineTo(x,H-bot); g.stroke(); const l = o.label(o.cur), w = g.measureText(l).width+12, bx = Math.max(L,Math.min(W-w,x-w/2)); g.fillStyle = o.ink; g.fillRect(bx,H-bot,w,bot); g.fillStyle = o.back; g.textAlign = 'center'; g.fillText(l,bx+w/2,H-bot/2); }
  // names and values last, on a clean patch, so no line runs through them
  const put = (s, x, y, right) => { const w = g.measureText(s).width; g.fillStyle = o.back; g.fillRect(right ? x-w-3 : x,y-10,w+3,20); g.fillStyle = right ? o.ink : o.dim; g.textAlign = right ? 'right' : 'left'; g.fillText(s,x,y); };
  for (const [a,b,y] of heads) { g.font = '15px sans-serif'; put(a,0,y); g.font = 'bold 18px sans-serif'; put(b,W-1,y,true); }
}
const timeAt = (c, x, from, to) => from+Math.max(0,Math.min(1,(x-38)/(c.clientWidth-39)))*(to-from);
root.GRAPH = { LANES, Hist, draw, timeAt };
if (typeof module !== 'undefined') module.exports = root.GRAPH;
})(typeof self !== 'undefined' ? self : globalThis);
