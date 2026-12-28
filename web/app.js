/* ScopeGen GUI: oscilloscope + function generator front end for the ESP32.
 * Talks to the device over a WebSocket at /ws. Opened outside the device
 * (file://, or with ?demo), it runs against a built-in simulated device. */
'use strict';

/* =================================================================== utils */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const CH_COLORS = ['#f5c542', '#3dd6f5', '#f2629e'];
const MATH_COLOR = '#8be28b';
const SCOPE_PINS = ['GPIO36', 'GPIO39', 'GPIO34'];
const DIV_X = 10, DIV_Y = 8;

function seq125(lo, hi) {
  const out = [];
  for (let e = -7; e <= 3; e++)
    for (const m of [1, 2, 5]) {
      const v = +(m * 10 ** e).toPrecision(3);
      if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v);
    }
  return out;
}
const TDIVS = seq125(10e-6, 10);
const VDIVS = seq125(0.005, 50);

const PREFIX = [[1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n']];
function si(v, unit = '', digits = 4) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  if (v === 0) return '0 ' + unit;
  const a = Math.abs(v);
  for (const [f, p] of PREFIX)
    if (a >= f * 0.99995 || f === 1e-9) return `${+(v / f).toPrecision(digits)} ${p}${unit}`;
}
function parseSI(str) {
  const m = String(str).trim().replace(',', '.').match(/^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)\s*([nuµmkKM]?)/);
  if (!m) return NaN;
  const mul = { n: 1e-9, u: 1e-6, 'µ': 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6 }[m[2]] || 1;
  return parseFloat(m[1]) * mul;
}
const nearestIdx = (list, v) => list.reduce((bi, x, i) => Math.abs(Math.log(x / v)) < Math.abs(Math.log(list[bi] / v)) ? i : bi, 0);

/* =================================================================== state */

const S = {
  scope: { en: 7, tdiv: 5e-4, tsrc: 0, tedge: 0, tmode: 0, tlvl: 1.65, tpos: 0.5, run: 1 },
  gen: [
    { on: 1, wave: 0, freq: 1000, amp: 2, off: 1.65, duty: 50, phase: 0, sweep: 0, slog: 0, f2: 10000, stime: 1 },
    { on: 0, wave: 2, freq: 500, amp: 2, off: 1.65, duty: 50, phase: 0, sweep: 0, slog: 0, f2: 5000, stime: 1 },
  ],
  pulse: { on: 0, freq: 1000, duty: 50, actual: 0 },
  info: { dds: 100000, adcmax: 600000, points: 1000 },
  // client-side only (persisted)
  ch: [0, 1, 2].map(i => ({ vdiv: 2, pos: [1.84, -0.83, -3.49][i], ac: false, probe: 1, r1: 18000, r2: 2000, zero: 0, inv: false })),
  ext: [0, 1].map(() => ({ on: false, r1: 10000, r2: 82000 })),   // amplifier after each DAC
  math: { op: 'off', a: 0, b: 1, vdiv: 1, pos: 0 },
  disp: { cursors: 'off', curCh: 0, fft: false, fftSrc: 0, fftWin: 'hann', xy: false, persist: false, avg: 1 },
  cur: { t1: 3, t2: 7, v1: 1.5, v2: -1.5 },
  arb: [null, null],
  lastMode: 0,
};

/* External circuits. The board only knows pin voltages; these convert them.
   probe 0 = custom divider: input -R1- pin -R2- ground, where `zero` is the pin
   voltage at 0 V in (not 0 when the divider is biased to accept negative input). */
const ratio = ch => ch.probe ? ch.probe : 1 + ch.r1 / ch.r2;
const zeroV = ch => ch.probe ? 0 : ch.zero;
const toInput = (ch, v) => (v - zeroV(ch)) * ratio(ch);
const toPin = (ch, v) => v / ratio(ch) + zeroV(ch);
const extGain = i => S.ext[i].on ? 1 + S.ext[i].r2 / S.ext[i].r1 : 1;     // non-inverting amplifier

const LOCAL_KEYS = ['ch', 'ext', 'math', 'disp', 'cur'];
function saveLocal() {
  const o = {};
  for (const k of LOCAL_KEYS) o[k] = S[k];
  o.arb = S.arb.map(a => a && Array.from(a));
  try { localStorage.setItem('scopegen', JSON.stringify(o)); } catch (e) { /* private mode */ }
}
function loadLocal() {
  try {
    const o = JSON.parse(localStorage.getItem('scopegen') || '{}');
    for (const k of LOCAL_KEYS) if (o[k]) S[k] = Array.isArray(S[k]) ? S[k].map((d, i) => ({ ...d, ...o[k][i] })) : { ...S[k], ...o[k] };
    if (o.arb) S.arb = o.arb.map(a => a && Uint8Array.from(a));
  } catch (e) { /* ignore */ }
  for (let i = 0; i < 2; i++) if (!S.arb[i]) S.arb[i] = ARB_PRESETS.halfsine();
}

/* ============================================================== transport */

const DEMO = location.protocol === 'file:' || new URLSearchParams(location.search).has('demo');
let sock = null;
let lastFrameAt = 0;

function connect() {
  setConn('wait', DEMO ? 'Starting demo…' : 'Connecting…');
  sock = DEMO ? new VirtualDevice() : new WebSocket(`ws://${location.host}/ws`);
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => setConn(DEMO ? 'demo' : 'ok', DEMO ? 'Demo (simulated device)' : `Connected · ${location.host}`);
  sock.onmessage = e => typeof e.data === 'string' ? onStatus(JSON.parse(e.data)) : onFrame(e.data);
  sock.onclose = () => { setConn('bad', 'Disconnected, retrying…'); setTimeout(connect, 1500); };
  sock.onerror = () => {};
}
function setConn(cls, text) {
  const el = $('#conn');
  el.className = 'conn ' + cls;
  $('span', el).textContent = text;
}

const pending = new Map();
let flushTimer = 0;
function send(tag, text) {
  pending.set(tag, text);
  if (!flushTimer) flushTimer = setTimeout(flush, 40);   // coalesce slider drags
}
function flush() {
  flushTimer = 0;
  if (!sock || sock.readyState !== 1) return;
  for (const t of pending.values()) sock.send(t);
  pending.clear();
}
const kv = o => Object.entries(o).map(([k, v]) => `${k}=${typeof v === 'boolean' ? +v : v}`).join(' ');
function sendScope() { send('scope', 'scope ' + kv(S.scope)); resetAcq(); }
function sendGen(i) { send('gen' + i, `gen ch=${i} ` + kv(S.gen[i])); }
function sendPulse() { send('pulse', 'pulse ' + kv({ on: S.pulse.on, freq: S.pulse.freq, duty: S.pulse.duty })); }
function sendArb(i) {
  if (!sock || sock.readyState !== 1) return;
  const b = new Uint8Array(258);
  b[0] = 65; b[1] = i; b.set(S.arb[i], 2);
  sock.send(b.buffer);
}

function onStatus(m) {
  if (m.t !== 'status') return;
  const first = !S.synced;
  S.synced = true;
  Object.assign(S.scope, m.scope);
  if (S.scope.tmode !== 2) S.lastMode = S.scope.tmode;
  m.gen.forEach((g, i) => Object.assign(S.gen[i], g));
  Object.assign(S.pulse, m.pulse);
  S.info = { dds: m.dds, adcmax: m.adcmax, points: m.points };
  if (first) S.arb.forEach((_, i) => sendArb(i));
  syncAll();
}

/* ============================================================== acquisition */

const acq = {
  frame: null,        // { n, dt, trig, frac, data:[Float32Array|null], roll, triggered }
  roll: null,         // rolling buffers
  avg: null, avgCount: 0,
  state: '—',
};
function resetAcq() { acq.avg = null; acq.avgCount = 0; acq.roll = null; clearPersist(); }

function onFrame(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0));
  const mask = dv.getUint8(1), flags = dv.getUint8(2), n = dv.getUint16(4, true);
  const trig = dv.getInt16(6, true), dt = dv.getFloat32(8, true);
  const data = [null, null, null];
  let off = 16;
  for (let c = 0; c < 3; c++) {
    if (!(mask & (1 << c))) continue;
    const raw = new Uint16Array(buf, off, n), a = new Float32Array(n);
    for (let k = 0; k < n; k++) a[k] = raw[k] / 1000;
    data[c] = a;
    off += n * 2;
  }
  lastFrameAt = performance.now();

  if (magic === 'R') {
    const len = Math.max(2, Math.round(DIV_X * S.scope.tdiv / dt));
    if (!acq.roll || acq.roll.len !== len || acq.roll.mask !== mask) {
      acq.roll = { len, mask, count: 0, data: data.map(d => d && new Float32Array(len).fill(NaN)) };
    }
    const r = acq.roll;
    for (let c = 0; c < 3; c++) {
      if (!data[c]) continue;
      const b = r.data[c];
      if (n >= len) b.set(data[c].subarray(n - len));
      else { b.copyWithin(0, n); b.set(data[c], len - n); }
    }
    r.count = Math.min(len, r.count + n);
    acq.frame = { n: len, dt, trig: -1, frac: 0, data: r.data, roll: true, valid: r.count };
    acq.state = 'roll';
  } else {
    let frame = { n, dt, trig, frac: 0, data, roll: false, triggered: !!(flags & 1) };
    if (trig > 0 && data[S.scope.tsrc]) {          // sub-sample trigger interpolation
      const d = data[S.scope.tsrc], a = d[trig - 1], b = d[trig];
      if (b !== a) frame.frac = clamp((S.scope.tlvl - a) / (b - a), 0, 1) - 1;
    }
    frame = average(frame);
    acq.frame = frame;
    acq.state = frame.triggered ? 'trig' : 'auto';
    if (flags & 2) { S.scope.run = 0; syncScope(); acq.state = 'stop'; }
  }
  dirty.trace = true;
}

function average(f) {
  const N = S.disp.avg;
  if (N <= 1 || !f.triggered) return f;
  const a = acq.avg;
  if (!a || a.n !== f.n || a.dt !== f.dt) {
    acq.avg = { n: f.n, dt: f.dt, data: f.data.map(d => d && Float32Array.from(d)) };
    acq.avgCount = 1;
    return f;
  }
  acq.avgCount = Math.min(N, acq.avgCount + 1);
  const w = 1 / acq.avgCount;
  for (let c = 0; c < 3; c++) {
    if (!f.data[c] || !a.data[c]) continue;
    const s = a.data[c], d = f.data[c];
    for (let k = 0; k < f.n; k++) s[k] += (d[k] - s[k]) * w;
  }
  return { ...f, data: a.data.map(d => d && Float32Array.from(d)) };
}

/* displayed value (V, probe/AC/invert applied) for every channel of the frame */
function displayed(frame) {
  if (!frame) return [null, null, null, null];
  const out = frame.data.map((d, c) => {
    if (!d || !(S.scope.en & (1 << c))) return null;
    const ch = S.ch[c], a = new Float32Array(d.length);
    let mean = 0, cnt = 0;
    for (let k = 0; k < d.length; k++) {
      a[k] = toInput(ch, d[k]);
      if (!isNaN(a[k])) { mean += a[k]; cnt++; }
    }
    mean = cnt ? mean / cnt : 0;
    ch._mean = mean;
    const sub = ch.ac ? mean : 0, sg = ch.inv ? -1 : 1;
    for (let k = 0; k < a.length; k++) a[k] = sg * (a[k] - sub);
    return a;
  });
  const m = S.math;
  if (m.op !== 'off' && out[m.a] && out[m.b]) {
    const A = out[m.a], B = out[m.b], r = new Float32Array(A.length);
    for (let k = 0; k < A.length; k++)
      r[k] = m.op === '+' ? A[k] + B[k] : m.op === '-' ? A[k] - B[k] : A[k] * B[k];
    out[3] = r;
  } else out[3] = null;
  return out;
}

/* ============================================================== measurement */

function measure(d, dt, valid) {
  if (!d) return null;
  const start = valid ? d.length - valid : 0;
  let mx = -Infinity, mn = Infinity, sum = 0, sq = 0, n = 0;
  for (let k = start; k < d.length; k++) {
    const v = d[k];
    if (isNaN(v)) continue;
    if (v > mx) mx = v;
    if (v < mn) mn = v;
    sum += v; sq += v * v; n++;
  }
  if (!n) return null;
  const pp = mx - mn, mid = (mx + mn) / 2, hy = pp * 0.1;
  const r = { max: mx, min: mn, pp, mean: sum / n, rms: Math.sqrt(sq / n), freq: NaN, period: NaN, duty: NaN, mid };
  if (pp < 0.02) return r;
  let armed = false, first = -1, last = -1, edges = 0, high = 0, span = 0;
  for (let k = start + 1; k < d.length; k++) {
    const v = d[k];
    if (v < mid - hy) armed = true;
    else if (armed && v >= mid && d[k - 1] < mid) {
      const t = k - 1 + (mid - d[k - 1]) / (v - d[k - 1]);
      if (first < 0) first = t; else edges++;
      last = t; armed = false;
    }
  }
  if (edges >= 1) {
    r.period = (last - first) / edges * dt;
    r.freq = 1 / r.period;
    for (let k = Math.ceil(first); k < last; k++) { span++; if (d[k] >= mid) high++; }
    r.duty = span ? high / span * 100 : NaN;
  }
  return r;
}

/* ================================================================== drawing */

const cv = { grid: $('#cvGrid'), trace: $('#cvTrace'), over: $('#cvOver'), fft: $('#cvFft') };
const ctx = Object.fromEntries(Object.entries(cv).map(([k, c]) => [k, c.getContext('2d')]));
const dirty = { grid: true, trace: true, over: true, fft: true };
let W = 0, H = 0, DPR = 1;

function resize() {
  DPR = window.devicePixelRatio || 1;
  const r = cv.grid.getBoundingClientRect();
  W = Math.round(r.width * DPR); H = Math.round(r.height * DPR);
  for (const k of ['grid', 'trace', 'over']) { cv[k].width = W; cv[k].height = H; }
  const f = cv.fft.getBoundingClientRect();
  cv.fft.width = Math.round(f.width * DPR); cv.fft.height = Math.round(f.height * DPR);
  dirty.grid = dirty.trace = dirty.over = dirty.fft = true;
}

function drawGrid(g, w, h, nx, ny) {
  g.clearRect(0, 0, w, h);
  const dx = w / nx, dy = h / ny;
  g.lineWidth = 1;
  g.strokeStyle = 'rgba(140,160,190,0.09)';
  g.beginPath();
  for (let i = 1; i < nx; i++) { const x = Math.round(i * dx) + 0.5; g.moveTo(x, 0); g.lineTo(x, h); }
  for (let j = 1; j < ny; j++) { const y = Math.round(j * dy) + 0.5; g.moveTo(0, y); g.lineTo(w, y); }
  g.stroke();
  g.strokeStyle = 'rgba(150,170,200,0.22)';
  g.beginPath();
  const cx = Math.round(w / 2) + 0.5, cy = Math.round(h / 2) + 0.5;
  g.moveTo(cx, 0); g.lineTo(cx, h); g.moveTo(0, cy); g.lineTo(w, cy);
  const t = 4 * DPR;
  for (let i = 1; i < nx * 5; i++) { const x = Math.round(i * dx / 5) + 0.5; g.moveTo(x, cy - t); g.lineTo(x, cy + t); }
  for (let j = 1; j < ny * 5; j++) { const y = Math.round(j * dy / 5) + 0.5; g.moveTo(cx - t, y); g.lineTo(cx + t, y); }
  g.stroke();
}

/* time axis mapping for the current frame */
function xMap(f) {
  const dx = W / DIV_X, step = f.dt / S.scope.tdiv * dx;
  let x0;
  if (f.roll) x0 = W - (f.n - 1) * step;
  else if (f.trig >= 0) x0 = W * S.scope.tpos - (f.trig + f.frac) * step;
  else x0 = W * S.scope.tpos - Math.round(f.n * S.scope.tpos) * step;
  return { x0, step };
}
const yOf = (v, vdiv, pos) => H / 2 - (v / vdiv + pos) * (H / DIV_Y);
const chScale = c => c === 3 ? { vdiv: S.math.vdiv, pos: S.math.pos || 0 } : S.ch[c];
const colorOf = c => c === 3 ? MATH_COLOR : CH_COLORS[c];

function clearPersist() { ctx.trace.clearRect(0, 0, W, H); dirty.trace = true; }

function drawTrace() {
  const g = ctx.trace;
  if (S.disp.persist) {
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = 'rgba(0,0,0,0.1)';
    g.fillRect(0, 0, W, H);
    g.globalCompositeOperation = 'source-over';
  } else g.clearRect(0, 0, W, H);

  const f = acq.frame;
  if (!f) return;
  const d = displayed(f);
  acq.disp = d;
  g.lineJoin = 'round';

  if (S.disp.xy) {
    if (!d[0] || !d[1]) return;
    const a = S.ch[0], b = S.ch[1], dx = W / DIV_X, dy = H / DIV_Y;
    g.strokeStyle = 'rgba(139,226,139,0.9)'; g.lineWidth = 1.4 * DPR;
    g.beginPath();
    for (let k = 0; k < f.n; k++) {
      const x = W / 2 + (d[0][k] / a.vdiv + a.pos) * dx;
      const y = H / 2 - (d[1][k] / b.vdiv + b.pos) * dy;
      k ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.stroke();
    return;
  }

  const { x0, step } = xMap(f);
  for (const c of [3, 2, 1, 0]) {
    const arr = d[c];
    if (!arr) continue;
    const { vdiv, pos } = chScale(c);
    const path = new Path2D();
    let pen = false;
    const kmin = Math.max(0, Math.floor(-x0 / step) - 1), kmax = Math.min(f.n - 1, Math.ceil((W - x0) / step) + 1);
    for (let k = kmin; k <= kmax; k++) {
      const v = arr[k];
      if (isNaN(v)) { pen = false; continue; }
      const x = x0 + k * step, y = yOf(v, vdiv, pos);
      pen ? path.lineTo(x, y) : path.moveTo(x, y);
      pen = true;
    }
    const col = colorOf(c);
    g.strokeStyle = col + '30'; g.lineWidth = 4 * DPR; g.stroke(path);
    g.strokeStyle = col; g.lineWidth = 1.5 * DPR; g.stroke(path);
    if (step > 6 * DPR) {                                   // show samples when sparse
      g.fillStyle = col;
      for (let k = kmin; k <= kmax; k++) if (!isNaN(arr[k])) g.fillRect(x0 + k * step - 1.5 * DPR, yOf(arr[k], vdiv, pos) - 1.5 * DPR, 3 * DPR, 3 * DPR);
    }
  }
}

function marker(g, x, y, dir, color, label) {
  const s = 7 * DPR;
  g.fillStyle = color;
  g.beginPath();
  if (dir === 'right') { g.moveTo(x, y - s); g.lineTo(x + s * 1.6, y - s); g.lineTo(x + s * 2.4, y); g.lineTo(x + s * 1.6, y + s); g.lineTo(x, y + s); }
  else if (dir === 'left') { g.moveTo(x, y - s); g.lineTo(x - s * 1.6, y - s); g.lineTo(x - s * 2.4, y); g.lineTo(x - s * 1.6, y + s); g.lineTo(x, y + s); }
  else { g.moveTo(x - s, y); g.lineTo(x + s, y); g.lineTo(x, y + s * 1.3); }
  g.closePath(); g.fill();
  if (label) {
    g.fillStyle = '#0a0c0f'; g.font = `600 ${10 * DPR}px system-ui`; g.textBaseline = 'middle'; g.textAlign = 'center';
    g.fillText(label, dir === 'right' ? x + s * 1.05 : x - s * 1.05, y + 0.5);
  }
}

function overlay() {
  const g = ctx.over;
  g.clearRect(0, 0, W, H);
  if (S.disp.xy) return;
  const sc = S.scope;

  // channel ground markers
  for (let c = 0; c < 4; c++) {
    if (c < 3 && !(sc.en & (1 << c))) continue;
    if (c === 3 && (S.math.op === 'off' || !acq.disp || !acq.disp[3])) continue;
    const { pos } = chScale(c);
    const y = clamp(yOf(0, 1, pos), 8 * DPR, H - 8 * DPR);
    marker(g, 0, y, 'right', colorOf(c), c === 3 ? 'M' : String(c + 1));
  }
  // trigger level & position
  if (!(sc.tmode === 0 && sc.tdiv >= 0.1)) {
    const c = sc.tsrc, ch = S.ch[c];
    const lv = toInput(ch, sc.tlvl) - (ch.ac ? ch._mean || 0 : 0);
    const y = clamp(yOf(ch.inv ? -lv : lv, ch.vdiv, ch.pos), 8 * DPR, H - 8 * DPR);
    marker(g, W, y, 'left', CH_COLORS[c], 'T');
    g.setLineDash([3 * DPR, 5 * DPR]); g.strokeStyle = CH_COLORS[c] + '55'; g.lineWidth = DPR;
    if (drag && drag.kind === 'tlvl') { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    g.setLineDash([]);
    marker(g, W * sc.tpos, 0, 'down', '#dbe1ea');
  }
  // cursors
  const cur = S.disp.cursors;
  if (cur !== 'off') {
    g.strokeStyle = 'rgba(219,225,234,0.65)'; g.lineWidth = DPR; g.setLineDash([6 * DPR, 4 * DPR]);
    g.beginPath();
    if (cur === 'time') for (const t of [S.cur.t1, S.cur.t2]) { const x = t / DIV_X * W; g.moveTo(x, 0); g.lineTo(x, H); }
    else for (const v of [S.cur.v1, S.cur.v2]) { const y = H / 2 - v * H / DIV_Y; g.moveTo(0, y); g.lineTo(W, y); }
    g.stroke(); g.setLineDash([]);
    g.fillStyle = 'rgba(219,225,234,0.85)'; g.font = `${10 * DPR}px system-ui`; g.textBaseline = 'top'; g.textAlign = 'left';
    if (cur === 'time') { g.fillText('A', S.cur.t1 / DIV_X * W + 4 * DPR, 26 * DPR); g.fillText('B', S.cur.t2 / DIV_X * W + 4 * DPR, 26 * DPR); }
    else { g.fillText('A', 40 * DPR, H / 2 - S.cur.v1 * H / DIV_Y + 3 * DPR); g.fillText('B', 40 * DPR, H / 2 - S.cur.v2 * H / DIV_Y + 3 * DPR); }
  }
}

/* -------------------------------------------------------------------- FFT */

function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}
function windowFn(type, k, n) {
  const x = 2 * Math.PI * k / (n - 1);
  if (type === 'rect') return 1;
  if (type === 'flat') return 0.21557895 - 0.41663158 * Math.cos(x) + 0.277263158 * Math.cos(2 * x) - 0.083578947 * Math.cos(3 * x) + 0.006947368 * Math.cos(4 * x);
  return 0.5 - 0.5 * Math.cos(x);
}

function drawFft() {
  const c = cv.fft, g = ctx.fft, w = c.width, h = c.height;
  drawGrid(g, w, h, 10, 4);
  const f = acq.frame, d = acq.disp && acq.disp[S.disp.fftSrc];
  if (!f || !d) { $('#hudFft').textContent = 'FFT: source channel off'; return; }
  const valid = f.roll ? f.valid : f.n;
  const src = d.subarray(f.n - valid);
  let N = 1;
  while (N < src.length) N <<= 1;
  N = Math.max(N * 2, 256);
  const re = new Float64Array(N), im = new Float64Array(N);
  let wsum = 0;
  for (let k = 0; k < src.length; k++) { const wk = windowFn(S.disp.fftWin, k, src.length); re[k] = (isNaN(src[k]) ? 0 : src[k]) * wk; wsum += wk; }
  fftRadix2(re, im);
  const bins = N / 2, fs = 1 / f.dt, DB_TOP = 10, DB_SPAN = 100;
  const db = new Float32Array(bins);
  const kmin = Math.ceil(4 * N / src.length);          // skip the DC main lobe
  let pk = kmin;
  for (let k = 0; k < bins; k++) {
    const amp = 2 * Math.hypot(re[k], im[k]) / wsum / (k ? Math.SQRT2 : 2);  // Vrms
    db[k] = 20 * Math.log10(amp + 1e-9);
    if (k > kmin && db[k] > db[pk]) pk = k;
  }
  const yOfDb = v => (DB_TOP - v) / DB_SPAN * h;
  const grad = g.createLinearGradient(0, 0, 0, h);
  const col = colorOf(S.disp.fftSrc);
  grad.addColorStop(0, col + '55'); grad.addColorStop(1, col + '00');
  g.beginPath(); g.moveTo(0, h);
  for (let k = 0; k < bins; k++) g.lineTo(k / (bins - 1) * w, yOfDb(db[k]));
  g.lineTo(w, h); g.closePath(); g.fillStyle = grad; g.fill();
  g.beginPath();
  for (let k = 0; k < bins; k++) { const x = k / (bins - 1) * w, y = yOfDb(db[k]); k ? g.lineTo(x, y) : g.moveTo(x, y); }
  g.strokeStyle = col; g.lineWidth = 1.2 * DPR; g.stroke();
  const px = pk / (bins - 1) * w, py = yOfDb(db[pk]);
  g.fillStyle = '#fff'; g.beginPath(); g.arc(px, py, 3 * DPR, 0, 7); g.fill();
  $('#hudFft').innerHTML = `<span class="pill">FFT ${S.disp.fftSrc === 3 ? 'Math' : 'CH' + (S.disp.fftSrc + 1)}</span>` +
    `<span>0 – ${si(fs / 2, 'Hz', 3)} · ${si(fs / 2 / 10, 'Hz', 3)}/div · 25 dB/div</span>` +
    `<span style="color:#dbe1ea">peak ${si(pk * fs / N, 'Hz', 4)} @ ${db[pk].toFixed(1)} dBV</span>`;
}

/* -------------------------------------------------------------------- HUD */

function setHTML(sel, html) {
  const el = $(sel);
  if (el._h !== html) { el._h = html; el.innerHTML = html; }
}

function hud() {
  const sc = S.scope, f = acq.frame;
  const st = $('#hudState');
  let txt, cls;
  if (!sc.run) { txt = 'STOP'; cls = 'stop'; }
  else if (sc.tmode === 0 && sc.tdiv >= 0.1) { txt = 'ROLL'; cls = 'auto'; }
  else if (performance.now() - lastFrameAt > 400 + sc.tdiv * 25000) { txt = sc.tmode === 2 ? 'ARMED' : 'WAIT'; cls = 'wait'; }
  else if (acq.state === 'trig') { txt = "TRIG'D"; cls = 'trig'; }
  else { txt = 'AUTO'; cls = 'auto'; }
  st.textContent = txt; st.className = 'pill ' + cls;
  setHTML('#hudTrig', `<span style="color:${CH_COLORS[sc.tsrc]}">CH${sc.tsrc + 1}</span> ${sc.tedge ? '↘' : '↗'} ${si(toInput(S.ch[sc.tsrc], sc.tlvl), 'V', 3)}`);
  const fs = f ? 1 / f.dt : NaN;
  setHTML('#hudTime', `${si(sc.tdiv, 's', 3)}/div · ${si(fs, 'S/s', 3)}` + (S.disp.avg > 1 ? ` · avg ${acq.avgCount}/${S.disp.avg}` : ''));
  $('#rateInfo').textContent = f ? `${si(fs, 'S/s', 3)} per channel · ${f.n} pts` : '';

  const parts = [];
  for (let c = 0; c < 3; c++) if (sc.en & (1 << c)) {
    const ch = S.ch[c];
    parts.push(`<span style="color:${CH_COLORS[c]}">${c + 1}</span> ${si(ch.vdiv, 'V', 3)}${ch.ac ? ' AC' : ''}${ratio(ch) !== 1 ? ' ×' + +ratio(ch).toPrecision(3) : ''}`);
  }
  if (S.math.op !== 'off') parts.push(`<span style="color:${MATH_COLOR}">M</span> ${si(S.math.vdiv, S.math.op === '*' ? 'V²' : 'V', 3)}`);
  setHTML('#hudCh', parts.join(''));

  const cur = S.disp.cursors;
  if (cur === 'off' || !f || S.disp.xy) { setHTML('#hudCur', ''); return; }
  const c = S.disp.curCh, sca = chScale(c);
  if (cur === 'time') {
    const { x0, step } = xMap(f);
    const tA = (S.cur.t1 / DIV_X * W - x0) / step, tB = (S.cur.t2 / DIV_X * W - x0) / step;
    const ref = f.roll ? f.n - 1 : f.trig >= 0 ? f.trig + f.frac : Math.round(f.n * S.scope.tpos);
    const dtv = (tB - tA) * f.dt;
    const val = k => { const d = acq.disp && acq.disp[c]; const i = Math.round(k); return d && i >= 0 && i < d.length ? si(d[i], 'V', 3) : '—'; };
    setHTML('#hudCur', `<span>A ${si((tA - ref) * f.dt, 's')} · ${val(tA)}</span><span>B ${si((tB - ref) * f.dt, 's')} · ${val(tB)}</span>` +
      `<span>Δt ${si(dtv, 's')} · 1/Δt ${si(1 / Math.abs(dtv), 'Hz')}</span>`);
  } else {
    const vA = (S.cur.v1 - sca.pos) * sca.vdiv, vB = (S.cur.v2 - sca.pos) * sca.vdiv;
    setHTML('#hudCur', `<span style="color:${colorOf(c)}">${c === 3 ? 'Math' : 'CH' + (c + 1)}</span><span>A ${si(vA, 'V')}</span><span>B ${si(vB, 'V')}</span><span>ΔV ${si(vA - vB, 'V')}</span>`);
  }
}

function measPanel() {
  const f = acq.frame, d = acq.disp;
  const cols = [['Freq', 'freq', 'Hz'], ['Period', 'period', 's', 'x'], ['Pk-pk', 'pp', 'V'], ['Max', 'max', 'V', 'x'], ['Min', 'min', 'V', 'x'], ['Mean', 'mean', 'V'], ['RMS', 'rms', 'V'], ['Duty', 'duty', '%', 'x']];
  let html = '<div class="h"></div>' + cols.map(c => `<div class="h ${c[3] || ''}">${c[0]}</div>`).join('');
  const rows = [];
  for (let c = 0; c < 4; c++) {
    if (!d || !d[c]) continue;
    const m = measure(d[c], f.dt, f.roll ? f.valid : 0);
    if (!m) continue;
    const unit = c === 3 && S.math.op === '*' ? 'V²' : 'V';
    rows.push(`<div class="tag" style="color:${colorOf(c)}">${c === 3 ? 'Math' : 'CH' + (c + 1)}</div>` + cols.map(([, k, u, x]) => {
      const v = m[k];
      const t = k === 'duty' ? (isFinite(v) ? v.toFixed(1) + ' %' : '—') : si(v, u === 'V' ? unit : u, 4);
      return `<div class="v ${x || ''}">${t}</div>`;
    }).join(''));
  }
  $('#meas').innerHTML = html + (rows.length ? rows.join('') : '<div class="v" style="grid-column:1/-1;color:var(--faint)">No data</div>');
}

let lastMeas = 0;
function frameLoop(now) {
  if (dirty.grid) { drawGrid(ctx.grid, W, H, DIV_X, DIV_Y); dirty.grid = false; }
  if (dirty.trace) drawTrace();
  if (dirty.trace || dirty.over) { overlay(); dirty.over = false; }
  if (S.disp.fft && dirty.trace) drawFft();
  if (dirty.trace && now - lastMeas > 150) { measPanel(); lastMeas = now; }
  if (dirty.trace) dirty.trace = false;
  hud();
  requestAnimationFrame(frameLoop);
}

/* ============================================================ interaction */

let drag = null;
function pointer(e) {
  const r = cv.over.getBoundingClientRect();
  return { x: (e.clientX - r.left) * DPR, y: (e.clientY - r.top) * DPR };
}
function hitTest(p) {
  const sc = S.scope, tol = 10 * DPR;
  if (S.disp.xy) return null;
  if (S.disp.cursors === 'time') for (const k of ['t1', 't2']) if (Math.abs(p.x - S.cur[k] / DIV_X * W) < tol / 1.5) return { kind: 'cur', k };
  if (S.disp.cursors === 'volt') for (const k of ['v1', 'v2']) if (Math.abs(p.y - (H / 2 - S.cur[k] * H / DIV_Y)) < tol / 1.5) return { kind: 'cur', k };
  if (p.x < 22 * DPR) {
    let best = null, bd = 1e9;
    for (let c = 0; c < 4; c++) {
      if (c < 3 && !(sc.en & (1 << c))) continue;
      if (c === 3 && S.math.op === 'off') continue;
      const y = clamp(yOf(0, 1, chScale(c).pos), 8 * DPR, H - 8 * DPR), dd = Math.abs(p.y - y);
      if (dd < tol * 1.4 && dd < bd) { bd = dd; best = { kind: 'pos', c }; }
    }
    if (best) return best;
  }
  if (p.x > W - 24 * DPR) return { kind: 'tlvl' };
  if (p.y < 16 * DPR && Math.abs(p.x - W * sc.tpos) < tol * 1.5) return { kind: 'tpos' };
  return null;
}
function setupScreen() {
  const o = cv.over;
  o.addEventListener('pointerdown', e => {
    const h = hitTest(pointer(e));
    if (!h) return;
    drag = h;
    o.setPointerCapture(e.pointerId);
    o.className = 'grabbing';
  });
  o.addEventListener('pointermove', e => {
    const p = pointer(e);
    if (!drag) { o.className = hitTest(p) ? 'grab' : ''; return; }
    const dy = H / DIV_Y;
    if (drag.kind === 'pos') {
      const pos = clamp((H / 2 - p.y) / dy, -DIV_Y / 2, DIV_Y / 2);
      if (drag.c === 3) S.math.pos = pos; else S.ch[drag.c].pos = +pos.toFixed(2);
      syncChannels(); clearPersist();
    } else if (drag.kind === 'tlvl') {
      const c = S.scope.tsrc, ch = S.ch[c];
      let v = ((H / 2 - p.y) / dy - ch.pos) * ch.vdiv;
      if (ch.inv) v = -v;
      if (ch.ac) v += ch._mean || 0;
      S.scope.tlvl = +clamp(toPin(ch, v), 0, 3.3).toFixed(3);
      syncScope(); sendScope();
    } else if (drag.kind === 'tpos') {
      S.scope.tpos = +clamp(p.x / W, 0.05, 0.95).toFixed(3);
      syncScope(); sendScope();
    } else if (drag.kind === 'cur') {
      if (drag.k[0] === 't') S.cur[drag.k] = clamp(p.x / W * DIV_X, 0, DIV_X);
      else S.cur[drag.k] = clamp((H / 2 - p.y) / dy, -DIV_Y / 2, DIV_Y / 2);
    }
    dirty.over = dirty.trace = true;
  });
  const end = () => { if (drag) { drag = null; cv.over.className = ''; dirty.over = true; saveLocal(); } };
  o.addEventListener('pointerup', end);
  o.addEventListener('pointercancel', end);
  o.addEventListener('wheel', e => {
    e.preventDefault();
    const dir = e.deltaY > 0 ? 1 : -1;
    if (e.shiftKey) stepVdiv(S.disp.curCh < 3 ? S.disp.curCh : S.scope.tsrc, dir);
    else stepTdiv(dir);
  }, { passive: false });
}

function stepTdiv(dir) {
  const i = clamp(nearestIdx(TDIVS, S.scope.tdiv) + dir, 0, TDIVS.length - 1);
  S.scope.tdiv = TDIVS[i];
  syncScope(); sendScope();
}
function stepVdiv(c, dir) {
  const ch = S.ch[c];
  ch.vdiv = VDIVS[clamp(nearestIdx(VDIVS, ch.vdiv) + dir, 0, VDIVS.length - 1)];
  syncChannels(); clearPersist(); saveLocal();
}

/* ------------------------------------------------------------ UI builders */

function stepper(el, get, step, fmt) {
  el.innerHTML = '<button aria-label="decrease">‹</button><output></output><button aria-label="increase">›</button>';
  const [a, b] = $$('button', el);
  a.onclick = () => step(-1);
  b.onclick = () => step(1);
  el.addEventListener('wheel', e => { e.preventDefault(); step(e.deltaY > 0 ? -1 : 1); }, { passive: false });
  el._sync = () => { $('output', el).textContent = fmt(get()); };
  return el;
}
function seg(el, get, set) {
  for (const b of $$('button', el)) b.onclick = () => set(isNaN(+b.dataset.v) ? b.dataset.v : +b.dataset.v);
  el._sync = () => $$('button', el).forEach(b => b.classList.toggle('on', String(get()) === b.dataset.v));
  return el;
}
/* numeric field with SI parsing, arrow keys and wheel (while focused) */
function numField(input, { get, set, unit = '', min = -Infinity, max = Infinity, log = false, step = 0.1, digits = 5 }) {
  const show = () => { if (document.activeElement !== input) input.value = si(get(), unit, digits).trim(); };
  const commit = v => { if (!isFinite(v)) return show(); set(clamp(v, min, max)); show(); };
  const nudge = (dir, big) => {
    const v = get();
    commit(log ? v * Math.pow(big ? 2 : 1.05, dir) : +(v + dir * step * (big ? 10 : 1)).toFixed(6));
    input.value = si(get(), unit, digits).trim();
  };
  input.addEventListener('focus', () => input.select());
  input.addEventListener('blur', () => commit(parseSI(input.value)));
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { commit(parseSI(input.value)); input.value = si(get(), unit, digits).trim(); input.select(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); nudge(e.key === 'ArrowUp' ? 1 : -1, e.shiftKey); input.select(); }
    else if (e.key === 'Escape') { input.blur(); }
  });
  input.addEventListener('wheel', e => {
    if (document.activeElement !== input) return;
    e.preventDefault(); nudge(e.deltaY < 0 ? 1 : -1, e.shiftKey);
  }, { passive: false });
  input._sync = show;
  return input;
}
function fillSelect(sel, opts) { sel.innerHTML = opts.map(([v, t]) => `<option value="${v}">${t}</option>`).join(''); }

/* -------------------------------------------------------------- channels */

const chanEls = [];
function buildChannels() {
  const host = $('#chanCards');
  for (let c = 0; c < 3; c++) {
    const el = document.createElement('div');
    el.className = 'ccard';
    el.style.setProperty('--c', CH_COLORS[c]);
    el.innerHTML = `
      <div class="chead">
        <label class="switch"><input type="checkbox" class="en"><i></i></label>
        <b>CH${c + 1}</b><span class="pin">${SCOPE_PINS[c]}</span>
        <div class="stepper vd"></div>
      </div>
      <div class="crow">
        <div class="seg cp"><button data-v="DC">DC</button><button data-v="AC">AC</button></div>
        <select class="pr" title="Probe attenuation">${[1, 2, 5, 10, 100].map(p => `<option value="${p}">×${p}</option>`).join('')}<option value="0">R1/R2</option></select>
        <button class="btn mini inv" title="Invert">INV</button>
        <input type="range" class="ps" min="-4" max="4" step="0.05" title="Position (or drag the marker on screen)">
      </div>
      <div class="cdiv" hidden>
        <label class="field" title="From your signal to the pin"><span>R1</span><input class="num" data-k="r1"></label>
        <label class="field" title="From the pin to ground"><span>R2</span><input class="num" data-k="r2"></label>
        <label class="field" title="Pin voltage when the input is at 0 V"><span>Zero at</span><input class="num" data-k="zero"></label>
        <button class="btn mini setz" title="Ground the input first, then press">Set zero</button>
        <div class="hint"></div>
      </div>`;
    host.appendChild(el);
    const r = {
      el,
      en: $('.en', el),
      vd: stepper($('.vd', el), () => S.ch[c].vdiv, d => stepVdiv(c, d), v => si(v, 'V', 3) + '/div'),
      cp: seg($('.cp', el), () => S.ch[c].ac ? 'AC' : 'DC', v => { S.ch[c].ac = v === 'AC'; changed(); }),
      pr: $('.pr', el), inv: $('.inv', el), ps: $('.ps', el), div: $('.cdiv', el), fields: [],
    };
    const changed = () => { syncChannels(); clearPersist(); saveLocal(); dirty.over = true; };
    r.en.onchange = () => { S.scope.en ^= 1 << c; syncChannels(); sendScope(); };
    r.pr.onchange = () => { S.ch[c].probe = +r.pr.value; changed(); syncScope(); };
    const dspec = { r1: { unit: 'Ω', min: 0, max: 1e8, log: true }, r2: { unit: 'Ω', min: 1, max: 1e8, log: true }, zero: { unit: 'V', min: 0, max: 3.3, step: 0.005, digits: 4 } };
    for (const inp of $$('.cdiv input', el)) {
      const k = inp.dataset.k;
      r.fields.push(numField(inp, { ...dspec[k], get: () => S.ch[c][k], set: v => { S.ch[c][k] = v; changed(); syncScope(); } }));
    }
    $('.setz', el).onclick = () => {
      const f = acq.frame, m = f && f.data[c] && measure(f.data[c], f.dt, f.roll ? f.valid : 0);
      if (m) { S.ch[c].zero = +m.mean.toFixed(3); changed(); syncScope(); }
    };
    r.inv.onclick = () => { S.ch[c].inv = !S.ch[c].inv; changed(); };
    r.ps.oninput = () => { S.ch[c].pos = +r.ps.value; changed(); };
    r.ps.ondblclick = () => { S.ch[c].pos = 0; changed(); };
    chanEls.push(r);
  }
}
function syncChannels() {
  chanEls.forEach((r, c) => {
    const ch = S.ch[c], on = !!(S.scope.en & (1 << c));
    r.en.checked = on;
    r.el.classList.toggle('off', !on);
    r.vd._sync(); r.cp._sync();
    r.pr.value = ch.probe;
    r.div.hidden = !!ch.probe;
    r.fields.forEach(f => f._sync());
    $('.hint', r.div).textContent = `×${+ratio(ch).toPrecision(3)} · reads ${si(toInput(ch, 0), 'V', 3)} to ${si(toInput(ch, 3.1), 'V', 3)}`;
    r.inv.classList.toggle('on', ch.inv);
    r.ps.value = ch.pos;
  });
  $('#stMath')._sync && $('#stMath')._sync();
  dirty.trace = dirty.over = true;
}

/* ---------------------------------------------------------- scope panel */

let ui = {};
function buildScopePanel() {
  ui.tdiv = stepper($('#stTdiv'), () => S.scope.tdiv, stepTdiv, v => si(v, 's', 3) + '/div');
  ui.mode = seg($('#segMode'), () => S.scope.tmode, v => {
    S.scope.tmode = v;
    if (v === 2) S.scope.run = 1; else S.lastMode = v;
    syncScope(); sendScope();
  });
  ui.src = seg($('#segSrc'), () => S.scope.tsrc, v => { S.scope.tsrc = v; syncScope(); sendScope(); });
  ui.edge = seg($('#segEdge'), () => S.scope.tedge, v => { S.scope.tedge = v; syncScope(); sendScope(); });
  $('#tpos').oninput = e => { S.scope.tpos = +e.target.value; syncScope(); sendScope(); };
  $('#tlvl').oninput = e => { S.scope.tlvl = +clamp(toPin(S.ch[S.scope.tsrc], +e.target.value), 0, 3.3).toFixed(4); syncScope(); sendScope(); };
  $('#btn50').onclick = () => {
    const m = acq.frame && acq.frame.data[S.scope.tsrc] && measure(acq.frame.data[S.scope.tsrc], acq.frame.dt);
    if (m) { S.scope.tlvl = +m.mid.toFixed(3); syncScope(); sendScope(); }
  };

  ui.cur = seg($('#segCur'), () => S.disp.cursors, v => { S.disp.cursors = v; syncDisplay(); });
  const chOpts = [[0, 'CH1'], [1, 'CH2'], [2, 'CH3']];
  fillSelect($('#curCh'), [...chOpts, [3, 'Math']]);
  fillSelect($('#mathA'), chOpts);
  fillSelect($('#mathB'), chOpts);
  fillSelect($('#fftSrc'), [...chOpts, [3, 'Math']]);
  $('#curCh').onchange = e => { S.disp.curCh = +e.target.value; syncDisplay(); };
  $('#mathA').onchange = e => { S.math.a = +e.target.value; syncDisplay(); };
  $('#mathB').onchange = e => { S.math.b = +e.target.value; syncDisplay(); };
  $('#mathOp').onchange = e => { S.math.op = e.target.value; syncDisplay(); };
  stepper($('#stMath'), () => S.math.vdiv, d => { S.math.vdiv = VDIVS[clamp(nearestIdx(VDIVS, S.math.vdiv) + d, 0, VDIVS.length - 1)]; syncDisplay(); }, v => si(v, S.math.op === '*' ? 'V²' : 'V', 3) + '/div');
  $('#fftOn').onchange = e => { S.disp.fft = e.target.checked; syncDisplay(); };
  $('#fftSrc').onchange = e => { S.disp.fftSrc = +e.target.value; syncDisplay(); };
  $('#fftWin').onchange = e => { S.disp.fftWin = e.target.value; syncDisplay(); };
  $('#avg').onchange = e => { S.disp.avg = +e.target.value; resetAcq(); syncDisplay(); };
  $('#xyOn').onchange = e => { S.disp.xy = e.target.checked; clearPersist(); syncDisplay(); };
  $('#persistOn').onchange = e => { S.disp.persist = e.target.checked; clearPersist(); syncDisplay(); };

  $('#btnRun').onclick = toggleRun;
  $('#btnSingle').onclick = single;
  $('#btnAuto').onclick = autoset;
  $('#btnSync').onclick = () => send('sync', 'sync');
  $('#btnHelp').onclick = () => $('#help').showModal();
  $('#btnPng').onclick = savePng;
  $('#btnCsv').onclick = saveCsv;
}
function toggleRun() {
  if (S.scope.run) S.scope.run = 0;
  else { S.scope.run = 1; if (S.scope.tmode === 2) S.scope.tmode = S.lastMode; }
  syncScope(); sendScope();
}
function single() { S.scope.tmode = 2; S.scope.run = 1; syncScope(); sendScope(); }

function syncScope() {
  const sc = S.scope;
  ui.tdiv._sync(); ui.mode._sync(); ui.src._sync(); ui.edge._sync();
  $('#tpos').value = sc.tpos;
  $('#tposOut').textContent = Math.round(sc.tpos * 100) + ' %';
  const src = S.ch[sc.tsrc], lv = $('#tlvl');
  lv.min = toInput(src, 0); lv.max = toInput(src, 3.3); lv.step = 0.005 * ratio(src); lv.value = toInput(src, sc.tlvl);
  lv.style.setProperty('--c', CH_COLORS[sc.tsrc]);
  $('#tlvlOut').textContent = si(toInput(src, sc.tlvl), 'V', 3);
  const run = $('#btnRun');
  run.textContent = sc.run ? 'Stop' : 'Run';
  run.className = 'btn run ' + (sc.run ? 'on' : 'off');
  $('#btnSingle').classList.toggle('armed', sc.tmode === 2 && !!sc.run);
  dirty.over = dirty.trace = true;
}
function syncDisplay() {
  const d = S.disp;
  ui.cur._sync();
  $('#curCh').value = d.curCh;
  $('#mathA').value = S.math.a; $('#mathB').value = S.math.b; $('#mathOp').value = S.math.op;
  $('#stMath')._sync();
  $('#fftOn').checked = d.fft; $('#fftSrc').value = d.fftSrc; $('#fftWin').value = d.fftWin;
  $('#avg').value = d.avg;
  $('#xyOn').checked = d.xy; $('#persistOn').checked = d.persist;
  const wasHidden = $('#fftWrap').hidden;
  $('#fftWrap').hidden = !d.fft;
  if (wasHidden && d.fft) resize();
  saveLocal();
  dirty.trace = dirty.over = true;
}

/* ============================================================= generator */

const WAVES = [
  ['Sine', 'M1 8 C4 -1.5 8 -1.5 12 8 S20 17.5 23 8'],
  ['Square', 'M1 12 H6 V4 H12 V12 H18 V4 H23'],
  ['Triangle', 'M1 12 L6.5 4 L12 12 L17.5 4 L23 12'],
  ['Ramp', 'M1 12 L11 4 V12 L21 4 V12'],
  ['Noise', 'M1 8 L3 5 L5 11 L7 3 L9 12 L11 6 L13 10 L15 4 L17 11 L19 6 L21 9 L23 7'],
  ['DC', 'M1 7 H23'],
  ['Arbitrary', 'M1 11 C4 2 6 14 9 8 S14 2 16 9 S21 13 23 4'],
];
const icon = d => `<svg viewBox="0 0 24 16"><path d="${d}"/></svg>`;

const ARB_PRESETS = {
  halfsine: () => Uint8Array.from({ length: 256 }, (_, i) => Math.round(255 * Math.sin(Math.PI * i / 256))),
  sinc: () => Uint8Array.from({ length: 256 }, (_, i) => { const x = (i - 128) / 12; return Math.round(70 + 185 * (x ? Math.sin(x) / x : 1) * 0.95); }),
  decay: () => Uint8Array.from({ length: 256 }, (_, i) => Math.round(255 * Math.exp(-i / 40))),
  stairs: () => Uint8Array.from({ length: 256 }, (_, i) => Math.round(Math.floor(i / 32) * 255 / 7)),
  pulse: () => Uint8Array.from({ length: 256 }, (_, i) => {
    const t = i / 256, g = (m, s, a) => a * Math.exp(-((t - m) ** 2) / (2 * s * s));
    return Math.round(clamp(60 + g(0.18, 0.03, 25) - g(0.3, 0.008, 30) + g(0.33, 0.012, 190) - g(0.36, 0.01, 50) + g(0.6, 0.05, 45), 0, 255));
  }),
};

/* shape in [-1,1] for x in [0,1) - mirrors siggen.c */
function shape(g, x, arb) {
  const d = g.duty / 100;
  switch (g.wave) {
    case 0: return Math.sin(2 * Math.PI * x);
    case 1: return x < d ? 1 : -1;
    case 2: return d <= 0 ? 1 - 2 * x : d >= 1 ? -1 + 2 * x : x < d ? -1 + 2 * x / d : 1 - 2 * (x - d) / (1 - d);
    case 3: return -1 + 2 * x;
    case 4: return Math.random() * 2 - 1;
    case 5: return 0;
    case 6: return arb[Math.floor(x * 256) % 256] / 127.5 - 1;
  }
  return 0;
}
function genVolt(g, x, arb) {
  const p = x + (g.wave === 4 ? 0 : g.phase / 360);
  return clamp(g.off + g.amp / 2 * shape(g, p - Math.floor(p), arb), 0, 3.3);
}

const genEls = [];
function buildGenerator() {
  const host = $('#genCards');
  const pins = ['GPIO25 · DAC1', 'GPIO26 · DAC2'];
  const colors = ['#ffcf6b', '#7fe3f7'];
  for (let i = 0; i < 2; i++) {
    const el = document.createElement('div');
    el.className = 'gcard';
    el.style.setProperty('--c', colors[i]);
    el.innerHTML = `
      <div class="ghead">
        <label class="switch"><input type="checkbox" class="on"><i></i></label>
        <b>CH${i + 1}</b><span class="pin">${pins[i]}</span><span class="state"></span>
      </div>
      <canvas class="gprev"></canvas>
      <div class="waves">${WAVES.map(([n, d], k) => `<button data-v="${k}" title="${n}">${icon(d)}</button>`).join('')}</div>
      <div class="fields">
        <label class="field"><span>Frequency</span><input class="num" data-k="freq"></label>
        <label class="field"><span class="al">Amplitude</span><input class="num" data-k="amp"></label>
        <label class="field"><span class="ol">Offset</span><input class="num" data-k="off"></label>
        <label class="field duty"><span class="dl">Duty cycle</span><input class="num" data-k="duty"></label>
        <label class="field ph"><span>Phase</span><input class="num" data-k="phase"></label>
      </div>
      <div class="arb" hidden>
        <canvas class="arbpad"></canvas>
        <div class="arb-presets">${Object.keys(ARB_PRESETS).map(k => `<button class="btn mini" data-p="${k}">${k}</button>`).join('')}<span class="hint" style="margin-left:auto">draw on the pad</span></div>
      </div>
      <div class="sweep">
        <label class="switch"><input type="checkbox" class="sw"><i></i></label><span class="lbl">Sweep</span>
        <label class="field"><span>Stop frequency</span><input class="num" data-k="f2"></label>
        <label class="field"><span>Sweep time</span><input class="num" data-k="stime"></label>
        <div class="seg sl"><button data-v="0">Lin</button><button data-v="1">Log</button></div>
      </div>
      <div class="sweep ext">
        <label class="switch"><input type="checkbox" class="xt"><i></i></label><span class="lbl" title="Set this if the pin drives a non-inverting amplifier with gain 1 + R2/R1">Ext. amp</span>
        <label class="field" title="Feedback network: inverting input to ground"><span>R1</span><input class="num" data-x="r1"></label>
        <label class="field" title="Feedback network: output to inverting input"><span>R2</span><input class="num" data-x="r2"></label>
        <span class="hint xinfo"></span>
      </div>
      <div class="clip"></div>`;
    host.appendChild(el);

    const g = () => S.gen[i];
    const upd = () => { syncGen(i); sendGen(i); };
    const nyq = () => S.info.dds / 2;
    const r = { el, on: $('.on', el), prev: $('.gprev', el), pad: $('.arbpad', el), fields: {} };
    r.on.onchange = () => { g().on = +r.on.checked; upd(); };
    for (const b of $$('.waves button', el)) b.onclick = () => { g().wave = +b.dataset.v; upd(); };
    const spec = {
      freq: { unit: 'Hz', min: 0.01, max: 50000, log: true, digits: 7 },
      amp: { unit: 'Vpp', min: 0, max: 3.3, step: 0.05, digits: 3 },
      off: { unit: 'V', min: 0, max: 3.3, step: 0.05, digits: 3 },
      duty: { unit: '%', min: 0, max: 100, step: 1, digits: 3 },
      phase: { unit: '°', min: 0, max: 359.9, step: 5, digits: 4 },
      f2: { unit: 'Hz', min: 0.01, max: 50000, log: true, digits: 7 },
      stime: { unit: 's', min: 0.01, max: 1000, log: true, digits: 3 },
    };
    for (const inp of $$('input[data-x]', el)) {
      const k = inp.dataset.x;
      r.fields[k] = numField(inp, { unit: 'Ω', min: 1, max: 1e8, log: true, get: () => S.ext[i][k], set: v => { S.ext[i][k] = v; saveLocal(); syncGen(i); } });
    }
    $('.xt', el).onchange = e => { S.ext[i].on = e.target.checked; saveLocal(); syncGen(i); };
    for (const inp of $$('input[data-k]', el)) {
      const k = inp.dataset.k;
      if (k === 'amp') {                       // shown at the amplifier output, stored and sent as pin volts
        r.fields.amp = numField(inp, { ...spec.amp, max: Infinity, get: () => g().amp * extGain(i), set: v => { g().amp = +clamp(v / extGain(i), 0, 3.3).toFixed(4); upd(); } });
        continue;
      }
      r.fields[k] = numField(inp, { ...spec[k], max: k === 'freq' || k === 'f2' ? nyq() : spec[k].max, get: () => g()[k], set: v => { g()[k] = v; upd(); } });
    }
    $('.sw', el).onchange = e => { g().sweep = +e.target.checked; upd(); };
    r.sl = seg($('.sl', el), () => g().slog, v => { g().slog = v; upd(); });
    for (const b of $$('.arb-presets button', el)) b.onclick = () => { S.arb[i] = ARB_PRESETS[b.dataset.p](); arbChanged(i); };
    setupArbPad(i, r.pad);
    genEls.push(r);
  }

  // pulse card
  const el = document.createElement('div');
  el.className = 'gcard';
  el.style.setProperty('--c', '#c8a6ff');
  el.innerHTML = `
    <div class="ghead">
      <label class="switch"><input type="checkbox" class="on"><i></i></label>
      <b>Pulse</b><span class="pin">GPIO27 · LEDC</span><span class="state"></span>
    </div>
    <canvas class="gprev"></canvas>
    <div class="fields">
      <label class="field"><span>Frequency</span><input class="num" data-k="freq"></label>
      <label class="field"><span>Duty cycle</span><input class="num" data-k="duty"></label>
    </div>
    <div class="hint pinfo"></div>
    <div class="hint">Hardware PWM, 1 Hz to 10 MHz, 3.3 V logic. Duty resolution falls as frequency rises.</div>`;
  host.appendChild(el);
  const p = S.pulse;
  const r = { el, on: $('.on', el), prev: $('.gprev', el), fields: {} };
  r.on.onchange = () => { p.on = +r.on.checked; syncPulse(); sendPulse(); };
  r.fields.freq = numField($('[data-k=freq]', el), { unit: 'Hz', min: 1, max: 1e7, log: true, digits: 7, get: () => p.freq, set: v => { p.freq = v; syncPulse(); sendPulse(); } });
  r.fields.duty = numField($('[data-k=duty]', el), { unit: '%', min: 0, max: 100, step: 1, digits: 3, get: () => p.duty, set: v => { p.duty = v; syncPulse(); sendPulse(); } });
  genEls.push(r);
}

function arbChanged(i) { saveLocal(); sendArb(i); syncGen(i); }

function setupArbPad(i, pad) {
  let down = false, lastIdx = -1, lastVal = 0, timer = 0;
  const paint = e => {
    const r = pad.getBoundingClientRect();
    const idx = clamp(Math.floor((e.clientX - r.left) / r.width * 256), 0, 255);
    const val = Math.round(clamp(1 - (e.clientY - r.top) / r.height, 0, 1) * 255);
    const a = S.arb[i];
    if (lastIdx < 0) a[idx] = val;
    else {
      const n = Math.abs(idx - lastIdx) || 1;
      for (let s = 0; s <= n; s++) a[Math.round(lastIdx + (idx - lastIdx) * s / n)] = Math.round(lastVal + (val - lastVal) * s / n);
    }
    lastIdx = idx; lastVal = val;
    drawArbPad(i);
    drawGenPreview(i);
    clearTimeout(timer);
    timer = setTimeout(() => sendArb(i), 60);
  };
  pad.addEventListener('pointerdown', e => { down = true; lastIdx = -1; pad.setPointerCapture(e.pointerId); paint(e); });
  pad.addEventListener('pointermove', e => down && paint(e));
  const end = () => { if (down) { down = false; arbChanged(i); } };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
}

function fitCanvas(c) {
  const r = c.getBoundingClientRect(), d = window.devicePixelRatio || 1;
  if (c.width !== Math.round(r.width * d) || c.height !== Math.round(r.height * d)) { c.width = Math.round(r.width * d); c.height = Math.round(r.height * d); }
  return { g: c.getContext('2d'), w: c.width, h: c.height, d };
}
function drawArbPad(i) {
  const { g, w, h, d } = fitCanvas(genEls[i].pad);
  g.clearRect(0, 0, w, h);
  g.strokeStyle = 'rgba(140,160,190,0.1)'; g.lineWidth = 1;
  g.beginPath();
  for (let k = 1; k < 8; k++) { const x = Math.round(k * w / 8) + 0.5; g.moveTo(x, 0); g.lineTo(x, h); }
  for (let k = 1; k < 4; k++) { const y = Math.round(k * h / 4) + 0.5; g.moveTo(0, y); g.lineTo(w, y); }
  g.stroke();
  const a = S.arb[i], col = getComputedStyle(genEls[i].el).getPropertyValue('--c');
  g.beginPath();
  for (let k = 0; k < 256; k++) { const x = (k + 0.5) / 256 * w, y = (1 - a[k] / 255) * (h - 4 * d) + 2 * d; k ? g.lineTo(x, y) : g.moveTo(x, y); }
  g.strokeStyle = col; g.lineWidth = 1.6 * d; g.stroke();
}

function drawPreview(canvas, color, on, fn, periods = 2) {
  const { g, w, h, d } = fitCanvas(canvas);
  g.clearRect(0, 0, w, h);
  const pad = 6 * d, yv = v => h - pad - v / 3.3 * (h - 2 * pad);
  g.strokeStyle = 'rgba(140,160,190,0.12)'; g.setLineDash([2 * d, 4 * d]); g.lineWidth = d;
  g.beginPath();
  for (const v of [0, 1.65, 3.3]) { g.moveTo(0, yv(v)); g.lineTo(w, yv(v)); }
  g.stroke(); g.setLineDash([]);
  g.fillStyle = 'rgba(127,138,153,0.6)'; g.font = `${9 * d}px ui-monospace, monospace`; g.textBaseline = 'middle';
  g.fillText('3.3', 3 * d, yv(3.3) + 6 * d); g.fillText('0', 3 * d, yv(0) - 6 * d);
  g.beginPath();
  const N = Math.round(w / d);
  for (let k = 0; k <= N; k++) { const x = k / N, y = yv(fn(x * periods % 1, x)); k ? g.lineTo(x * w, y) : g.moveTo(x * w, y); }
  g.strokeStyle = on ? color : 'rgba(127,138,153,0.45)'; g.lineWidth = 1.6 * d;
  if (on) { g.shadowColor = color; g.shadowBlur = 6 * d; }
  g.stroke(); g.shadowBlur = 0;
}
function drawGenPreview(i) {
  const r = genEls[i], col = getComputedStyle(r.el).getPropertyValue('--c');
  if (i < 2) {
    const gs = S.gen[i];
    const seed = []; for (let k = 0; k < 600; k++) seed.push(Math.random());   // stable noise per draw
    drawPreview(r.prev, col, gs.on, (x, xa) => gs.wave === 4 ? clamp(gs.off + gs.amp / 2 * (seed[Math.floor(xa * 599)] * 2 - 1), 0, 3.3) : genVolt(gs, x, S.arb[i]));
  } else {
    const p = S.pulse;
    drawPreview(r.prev, col, p.on, x => (x < p.duty / 100 ? 3.3 : 0), 3);
  }
}

function syncGen(i) {
  const r = genEls[i], g = S.gen[i];
  r.on.checked = !!g.on;
  r.el.classList.toggle('live', !!g.on);
  $('.state', r.el).textContent = g.on ? 'OUTPUT ON' : 'OFF';
  $$('.waves button', r.el).forEach(b => b.classList.toggle('on', +b.dataset.v === g.wave));
  for (const f of Object.values(r.fields)) f._sync();
  const noFreq = g.wave === 4 || g.wave === 5;
  r.fields.freq.closest('.field').classList.toggle('dim', noFreq);
  r.fields.amp.closest('.field').classList.toggle('dim', g.wave === 5);
  r.fields.phase.closest('.field').classList.toggle('dim', noFreq);
  const dutyF = r.fields.duty.closest('.field');
  dutyF.classList.toggle('dim', !(g.wave === 1 || g.wave === 2));
  $('.dl', dutyF).textContent = g.wave === 2 ? 'Symmetry' : 'Duty cycle';
  const x = S.ext[i], pin = ['GPIO25', 'GPIO26'][i];
  $('.xt', r.el).checked = x.on;
  $('.ext', r.el).classList.toggle('off', !x.on);
  $('.xinfo', r.el).textContent = x.on ? `×${+extGain(i).toPrecision(3)} · ${pin} makes ${si(g.amp, 'Vpp', 3)}` : '';
  $('.al', r.el).textContent = x.on ? 'Amp output' : 'Amplitude';
  $('.ol', r.el).textContent = x.on ? 'Pin offset' : 'Offset';
  $('.sw', r.el).checked = !!g.sweep;
  $('.sweep', r.el).classList.toggle('off', !g.sweep);
  $('.sweep', r.el).hidden = noFreq;
  r.sl._sync();
  $('.arb', r.el).hidden = g.wave !== 6;
  if (g.wave === 6) drawArbPad(i);
  const lo = g.off - (g.wave === 5 ? 0 : g.amp / 2), hi = g.off + (g.wave === 5 ? 0 : g.amp / 2);
  const warn = [];
  if (lo < -0.001 || hi > 3.301) warn.push('Output clipped to the 0–3.3 V DAC range');
  const fmax = Math.max(g.freq, g.sweep ? g.f2 : 0);
  if (!noFreq && fmax > S.info.dds / 10) warn.push(`Only ${(S.info.dds / fmax).toFixed(1)} samples per period: expect steps and aliasing`);
  $('.clip', r.el).textContent = warn.join(' · ');
  r.fields.amp.classList.toggle('warn', warn.length > 0 && (lo < 0 || hi > 3.3));
  r.fields.off.classList.toggle('warn', warn.length > 0 && (lo < 0 || hi > 3.3));
  drawGenPreview(i);
}
function syncPulse() {
  const r = genEls[2], p = S.pulse;
  r.on.checked = !!p.on;
  r.el.classList.toggle('live', !!p.on);
  $('.state', r.el).textContent = p.on ? 'OUTPUT ON' : 'OFF';
  r.fields.freq._sync(); r.fields.duty._sync();
  const bits = Math.min(20, Math.floor(Math.log2(80e6 / p.freq)));
  $('.pinfo', r.el).textContent = p.on && p.actual
    ? `Actual ${si(p.actual, 'Hz', 6)} · period ${si(1 / p.actual, 's')} · high ${si(p.duty / 100 / p.actual, 's')} · ${bits}-bit duty`
    : `Period ${si(1 / p.freq, 's')} · ${bits}-bit duty`;
  drawGenPreview(2);
}

function syncAll() {
  syncScope(); syncChannels(); syncDisplay();
  syncGen(0); syncGen(1); syncPulse();
  $('#genInfo').textContent = `DDS ${si(S.info.dds, 'S/s', 3)} · 8-bit · 0–3.3 V`;
}

/* ================================================================ autoset */

const waitFrames = n => new Promise(res => {
  let seen = 0;
  const t0 = performance.now();
  const iv = setInterval(() => {
    if (lastFrameAt > t0) { seen++; }
    if (seen >= n || performance.now() - t0 > 1500) { clearInterval(iv); res(); }
  }, 60);
});

async function autoset() {
  const btn = $('#btnAuto');
  btn.disabled = true;
  try {
    Object.assign(S.scope, { tmode: 0, run: 1, tdiv: 1e-3, tpos: 0.5 });
    if (!S.scope.en) S.scope.en = 1;
    syncScope(); sendScope();
    await waitFrames(3);
    let m = autoMeasure();
    const best = m.filter(Boolean).sort((a, b) => b.pp - a.pp)[0];
    if (best && !(best.freq > 150)) {          // slow signal: look again over a longer window
      S.scope.tdiv = 2e-2; syncScope(); sendScope();
      await waitFrames(2);
      const m2 = autoMeasure();
      if (m2.some(x => x && x.freq > 0)) m = m2;
    }
    const chans = [0, 1, 2].filter(c => m[c]);
    if (!chans.length) return;
    const src = chans.reduce((a, c) => (m[c].pp > m[a].pp ? c : a), chans[0]);
    const f = m[src].freq;
    if (f > 0) S.scope.tdiv = TDIVS.find(t => t * DIV_X >= 2.5 / f) || TDIVS[TDIVS.length - 1];
    S.scope.tsrc = src;
    S.scope.tlvl = +toPin(S.ch[src], m[src].mid).toFixed(3);
    const band = DIV_Y / chans.length;                  // stack channels in bands
    chans.forEach((c, k) => {
      const ch = S.ch[c], mm = m[c];
      ch.ac = false; ch.inv = false;
      ch.vdiv = VDIVS.find(v => v * band * 0.8 >= Math.max(mm.pp, 0.05)) || VDIVS[VDIVS.length - 1];
      const centre = DIV_Y / 2 - band * (k + 0.5);
      ch.pos = +(centre - mm.mid / ch.vdiv).toFixed(2);
    });
    saveLocal(); syncChannels(); syncScope(); sendScope();
  } finally { btn.disabled = false; }
}
function autoMeasure() {
  const f = acq.frame;
  return [0, 1, 2].map(c => f && f.data[c] && (S.scope.en & (1 << c)) ? measure(f.data[c].map(v => toInput(S.ch[c], v)), f.dt, f.roll ? f.valid : 0) : null);
}

/* ================================================================ export */

function savePng() {
  const out = document.createElement('canvas');
  out.width = W; out.height = H + (S.disp.fft ? cv.fft.height : 0);
  const g = out.getContext('2d');
  g.fillStyle = '#0b0e12'; g.fillRect(0, 0, out.width, out.height);
  for (const c of [cv.grid, cv.trace, cv.over]) g.drawImage(c, 0, 0);
  if (S.disp.fft) g.drawImage(cv.fft, 0, H);
  g.fillStyle = '#a9b3c2'; g.font = `${12 * DPR}px ui-monospace, monospace`; g.textBaseline = 'bottom';
  g.fillText(`${si(S.scope.tdiv, 's', 3)}/div  ` + [0, 1, 2].filter(c => S.scope.en & (1 << c)).map(c => `CH${c + 1} ${si(S.ch[c].vdiv, 'V', 3)}/div`).join('  '), 10 * DPR, H - 8 * DPR);
  download(out.toDataURL('image/png'), 'png');
}
function saveCsv() {
  const f = acq.frame, d = acq.disp;
  if (!f || !d) return;
  const cols = [0, 1, 2, 3].filter(c => d[c]);
  const ref = f.roll ? f.n - 1 : f.trig >= 0 ? f.trig : 0;
  let s = 'time_s,' + cols.map(c => c === 3 ? 'math' : `ch${c + 1}_V`).join(',') + '\n';
  for (let k = 0; k < f.n; k++) {
    if (cols.every(c => isNaN(d[c][k]))) continue;
    s += ((k - ref) * f.dt).toExponential(6) + ',' + cols.map(c => d[c][k].toFixed(4)).join(',') + '\n';
  }
  download(URL.createObjectURL(new Blob([s], { type: 'text/csv' })), 'csv');
}
function download(url, ext) {
  const a = document.createElement('a');
  a.href = url;
  a.download = `scopegen-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${ext}`;
  a.click();
}

/* ================================================================ keyboard */

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); toggleRun(); }
  else if (k === 's') single();
  else if (k === 'a') autoset();
  else if (k === 'arrowleft') stepTdiv(-1);
  else if (k === 'arrowright') stepTdiv(1);
  else if ('123'.includes(k)) { S.scope.en ^= 1 << (+k - 1); syncChannels(); sendScope(); }
  else if (k === 'c') { S.disp.cursors = { off: 'time', time: 'volt', volt: 'off' }[S.disp.cursors]; syncDisplay(); }
  else if (k === 'f') { S.disp.fft = !S.disp.fft; syncDisplay(); }
  else if (k === 'x') { S.disp.xy = !S.disp.xy; clearPersist(); syncDisplay(); }
  else if (k === 'p') { S.disp.persist = !S.disp.persist; clearPersist(); syncDisplay(); }
  else if (k === '?') $('#help').showModal();
});

/* ============================================================ demo device */

/* Simulates the firmware: same commands, same binary frames. Generator
   outputs are looped back: CH1 <- DAC1, CH2 <- DAC2, CH3 <- pulse. */
class VirtualDevice {
  constructor() {
    this.readyState = 0;
    this.st = {
      scope: { ...S.scope },
      gen: S.gen.map(g => ({ ...g })),
      pulse: { ...S.pulse },
    };
    this.st.gen[1].on = 1;
    this.st.pulse.on = 1; this.st.pulse.freq = 2000; this.st.pulse.duty = 30;
    this.arb = [ARB_PRESETS.halfsine(), ARB_PRESETS.halfsine()];
    this.seq = 0; this.last = 0; this.rollT = 0; this.simT = 0;
    setTimeout(() => {
      this.readyState = 1;
      this.onopen && this.onopen();
      this.status();
      this.iv = setInterval(() => this.tick(), 16);
    }, 200);
  }
  close() { clearInterval(this.iv); }
  status() {
    this.st.pulse.actual = this.st.pulse.on ? 80e6 / Math.round(80e6 / this.st.pulse.freq) : 0;
    this.emit(JSON.stringify({ t: 'status', dds: 100000, adcmax: 600000, points: 1000, ...this.st }));
  }
  emit(data) { setTimeout(() => this.onmessage && this.onmessage({ data }), 0); }
  send(msg) {
    if (typeof msg !== 'string') { const b = new Uint8Array(msg); if (b[0] === 65) this.arb[b[1]] = b.slice(2); return; }
    const [cmd, ...args] = msg.split(' ');
    const o = Object.fromEntries(args.map(a => a.split('=')).map(([k, v]) => [k, +v]));
    if (cmd === 'scope') Object.assign(this.st.scope, o);
    else if (cmd === 'gen') { const { ch, ...rest } = o; Object.assign(this.st.gen[ch], rest); }
    else if (cmd === 'pulse') { Object.assign(this.st.pulse, o); this.status(); }
    else if (cmd === 'status') this.status();
    this.last = 0;
  }
  rates() {
    const c = this.st.scope, samp = (c.en | (1 << c.tsrc)) & 7;
    const nch = [0, 1, 2].filter(i => samp & (1 << i)).length;
    const want = 1000 / (10 * c.tdiv), total = want * nch;
    let agg, decim = 1;
    if (total >= 600000) agg = 600000;
    else if (total < 20000) { decim = Math.ceil(20000 / total); agg = total * decim; }
    else agg = total;
    const fs = agg / nch / decim;
    const n = clamp(Math.round(10 * c.tdiv * fs), 8, 1000);
    return { fs, dt: 1 / fs, n, pre: Math.round(n * clamp(c.tpos, 0, 1)) };
  }
  pin(c, t) {
    let v;
    if (c < 2) {
      const g = this.st.gen[c];
      if (!g.on) v = 0;
      else {
        const tq = Math.floor(t * 1e5) / 1e5;                    // 100 kS/s DDS hold
        let cyc = tq * g.freq;
        if (g.sweep) {                                           // integrated sweep phase
          const T = g.stime, tau = tq % T, k = g.f2 / g.freq;
          cyc = g.slog && Math.abs(Math.log(k)) > 1e-6
            ? g.freq * T / Math.log(k) * (Math.pow(k, tau / T) - 1)
            : g.freq * tau + (g.f2 - g.freq) * tau * tau / (2 * T);
        }
        v = Math.round(genVolt(g, cyc % 1, this.arb[c]) / 3.3 * 255) / 255 * 3.3;
      }
    } else {
      const p = this.st.pulse;
      v = p.on && ((t * p.freq) % 1) < p.duty / 100 ? 3.3 : 0;
    }
    v += (Math.random() + Math.random() + Math.random() - 1.5) * 0.008;
    return clamp(v, 0, 3.1);
  }
  frame(magic, n, dt, t0, trig, flags) {
    const mask = this.st.scope.en & 7, nch = [0, 1, 2].filter(i => mask & (1 << i)).length;
    const buf = new ArrayBuffer(16 + nch * n * 2), dv = new DataView(buf);
    dv.setUint8(0, magic.charCodeAt(0)); dv.setUint8(1, mask); dv.setUint8(2, flags);
    dv.setUint16(4, n, true); dv.setInt16(6, trig, true); dv.setFloat32(8, dt, true); dv.setUint32(12, this.seq++, true);
    let off = 16;
    for (let c = 0; c < 3; c++) {
      if (!(mask & (1 << c))) continue;
      const a = new Uint16Array(buf, off, n);
      for (let k = 0; k < n; k++) a[k] = Math.round(this.pin(c, t0 + k * dt) * 1000);
      off += n * 2;
    }
    this.emit(buf);
  }
  tick() {
    const c = this.st.scope, now = performance.now() / 1000;
    if (!c.run) return;
    const { dt, n, pre } = this.rates();
    if (c.tmode === 0 && c.tdiv >= 0.1) {                    // roll
      if (!this.rollT) this.rollT = now;
      if (now - this.rollT < 0.05) return;
      const cnt = Math.min(1000, Math.floor((now - this.rollT) / dt));
      if (cnt < 1) return;
      this.frame('R', cnt, dt, this.simT, -1, 0);
      this.simT += cnt * dt; this.rollT += cnt * dt;
      return;
    }
    this.rollT = 0;
    if (now - this.last < Math.max(0.033, n * dt)) return;
    this.last = now;
    this.simT += n * dt * (1 + Math.random() * 3) + Math.random() * 1e-3;
    const lvl = c.tlvl, M = n * 4, src = c.tsrc;
    let armed = false, hit = -1;
    for (let k = 0; k < M; k++) {
      const v = this.pin(src, this.simT + k * dt);
      if (c.tedge === 0 ? v < lvl - 0.03 : v > lvl + 0.03) armed = true;
      else if (armed && (c.tedge === 0 ? v >= lvl : v <= lvl)) { if (k >= pre) { hit = k; break; } armed = false; }
    }
    if (hit >= 0) {
      const single = c.tmode === 2;
      this.frame('F', n, dt, this.simT + (hit - pre) * dt, pre, 1 | (single ? 2 : 0));
      if (single) { c.run = 0; }
    } else if (c.tmode === 0) {
      this.frame('F', n, dt, this.simT, -1, 0);
    }
  }
}

/* ================================================================== boot */

loadLocal();
buildChannels();
buildScopePanel();
buildGenerator();
setupScreen();
resize();
syncAll();
new ResizeObserver(() => { resize(); syncGen(0); syncGen(1); syncPulse(); }).observe($('.bench'));
window.addEventListener('resize', resize);
requestAnimationFrame(frameLoop);
connect();
