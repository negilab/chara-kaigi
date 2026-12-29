// 録画範囲（1920×1080）を canvas に描く。画面に見せるものと録画するものは同じ絵（操作の手がかりは見せる側だけ）。
import { A, ICONS, inkOn } from './common.js';

export const W = 1920, H = 1080;
// キャラの絵の大きさ（大中小）。CHAR_SCALE を掛けた幅が、並び・空き場所さがし・触れた判定のすべてに使われる
export const CHAR_SCALE = 0.7;
export const SIZE_W = { L: 960 * CHAR_SCALE, M: 700 * CHAR_SCALE, S: 480 * CHAR_SCALE };
export const SIZE_LABEL = { L: '大', M: '中', S: '小' };
export const SPEAK_SCALE = 1.2;   // 話している人を大きくする倍率
const GROW = SPEAK_SCALE;
const VIS = 0.46;            // 絵の幅のうち、キャラが写っている幅
const SAFE_L = 100, SAFE_R = 1820;
const AC = '#86a8ff';
const FONT = '"M PLUS Rounded 1c", "Yu Gothic UI", "Meiryo", sans-serif';

// ---------- アイコン（SVG の形を canvas 用に） ----------
const pathCache = new Map();
function iconPath(name) {
  if (pathCache.has(name)) return pathCache.get(name);
  const p = new Path2D();
  const src = ICONS[name];
  const attr = (s, k) => { const m = s.match(new RegExp(`\\b${k}="([^"]*)"`)); return m ? parseFloat(m[1]) : 0; };
  (src.match(/<(path|rect|circle)[^>]*>/g) || []).forEach((tag) => {
    if (tag.startsWith('<path')) p.addPath(new Path2D(tag.match(/\bd="([^"]*)"/)[1]));
    else if (tag.startsWith('<rect')) {
      const q = new Path2D();
      q.roundRect(attr(tag, 'x'), attr(tag, 'y'), attr(tag, 'width'), attr(tag, 'height'), attr(tag, 'rx'));
      p.addPath(q);
    } else {
      const q = new Path2D();
      q.arc(attr(tag, 'cx'), attr(tag, 'cy'), attr(tag, 'r'), 0, Math.PI * 2);
      p.addPath(q);
    }
  });
  pathCache.set(name, p);
  return p;
}
function drawIcon(g, name, x, y, size, color, lw = 1.6) {
  g.save();
  g.translate(x, y);
  g.scale(size / 24, size / 24);
  g.strokeStyle = color;
  g.lineWidth = lw;
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.stroke(iconPath(name));
  g.restore();
}

// ---------- 背景（一度だけ描いておく） ----------
// 端末の描画の働きが落ちて戻ると、描いておいた中身が消えるので、その時は次のコマで描き直す
let bgCanvas = null;
function background() {
  if (bgCanvas) return bgCanvas;
  const c = bgCanvas = document.createElement('canvas');
  c.width = W; c.height = H;
  ['contextlost', 'contextrestored'].forEach((ev) => c.addEventListener(ev, () => { if (bgCanvas === c) bgCanvas = null; }));
  const g = c.getContext('2d');
  const lin = g.createLinearGradient(0, 0, 0, H);
  lin.addColorStop(0, '#1a2240'); lin.addColorStop(0.55, '#131a30'); lin.addColorStop(1, '#0f1426');
  g.fillStyle = lin; g.fillRect(0, 0, W, H);
  // 楕円の淡い光（CSS の radial-gradient と同じ置き方。後ろから順に）
  [[1400, 600, 0.5, 1.2, 'rgba(134,168,255,.16)'], [800, 600, 0.88, 0.3, 'rgba(190,160,255,.14)'], [900, 520, 0.18, 0.12, 'rgba(134,168,255,.20)']]
    .forEach(([rx, ry, px, py, col]) => {
      g.save();
      g.setTransform(rx, 0, 0, ry, px * W, py * H);
      const rg = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      rg.addColorStop(0, col); rg.addColorStop(0.7, 'rgba(134,168,255,0)');
      g.fillStyle = rg;
      g.fillRect(-px * W / rx, -py * H / ry, W / rx, H / ry);
      g.restore();
    });
  g.fillStyle = 'rgba(255,255,255,.035)';
  for (let y = 14; y < H; y += 28) for (let x = 14; x < W; x += 28) { g.beginPath(); g.arc(x, y, 1, 0, Math.PI * 2); g.fill(); }
  return c;
}

// ---------- 自由な置き場所 ----------
// pos: id → { x, y }（舞台 1920×1080 に対する割合。x は絵の真ん中、y は絵の下の端）
export const POS_X = [0.02, 0.98], POS_Y = [0.35, 1.3];
export function cleanPos(p) {
  if (!p || typeof p !== 'object') return null;
  const x = Number(p.x), y = Number(p.y);
  if (!isFinite(x) || !isFinite(y)) return null;
  return { x: Math.min(POS_X[1], Math.max(POS_X[0], x)), y: Math.min(POS_Y[1], Math.max(POS_Y[0], y)) };
}
// 下へ隠せるのは、絵の高さのこの割合まで（口元から上が、いつも舞台に見えるように）
const HIDE = 0.12;
export function lowest(w) { return -HIDE * w * 0.5625; }   // w: 絵の幅。返り値: いちばん下の置き場所（下からの位置）
// 置き場所の決まっていない人を、空いているところへ（決まった手順なので、だれの画面でも同じ場所になる）
export function freeSpot(placed, w) {
  let best = 960, bestD = -Infinity;
  // 写っている幅が舞台の内側に収まる範囲で探す
  for (let x = SAFE_L + w * VIS / 2; x <= SAFE_R - w * VIS / 2; x += 40) {
    let d = Infinity;
    placed.forEach((q) => { d = Math.min(d, Math.abs(x - q.x) - (q.w + w) * VIS / 2); });
    if (!placed.length) d = -Math.abs(x - 960);
    if (d > bestD + 0.5) { bestD = d; best = x; }
  }
  return best;
}

// ---------- 並び ----------
// people: 並び順の [{ id, size }]。返り値: id → { x（中心）, w（絵の幅）, bottom（下からの位置） }
// pos があるとき（だれかが自由に動かしたあと）は pos の場所に置く。pos の無い人は空いているところへ（画面共有のあいだも同じ）
export function computeLayout(people, pos) {
  const out = new Map();
  const n = people.length;
  if (!n) return out;
  if (pos && Object.keys(pos).length) {
    const placed = [];
    people.forEach((p) => {
      const q = cleanPos(pos[p.id]);
      if (!q) return;
      const w = SIZE_W[p.size] || SIZE_W.L, L = { x: q.x * W, w, bottom: Math.max(lowest(w), H - q.y * H) };
      out.set(p.id, L); placed.push(L);
    });
    people.forEach((p) => {
      if (out.has(p.id)) return;
      const w = SIZE_W[p.size] || SIZE_W.L;
      const L = { x: freeSpot(placed, w), w, bottom: 0, auto: true };
      out.set(p.id, L); placed.push(L);
    });
    return out;
  }
  let ws = people.map((p) => SIZE_W[p.size] || SIZE_W.L);
  const avail = SAFE_R - SAFE_L;
  let xs = [];
  for (let iter = 0; iter < 3; iter++) {
    const vis = ws.map((w) => w * VIS);
    const sum = vis.reduce((a, b) => a + b, 0);
    const avg = sum / n;
    const gap = n > 1 ? Math.max(-0.12 * avg, Math.min(140, (avail - sum) / (n - 1))) : 0;
    // 右端のキャラのマイクオフの印が、右の余白にはみ出さないように
    const lastW = ws[n - 1];
    const markOver = Math.max(0, (0.16 * lastW + 40) - lastW * VIS / 2);
    const total = sum + gap * (n - 1) + markOver;
    if (total > avail + 1 && iter < 2) { const k = avail / total; ws = ws.map((w) => w * k); continue; }
    let cur = 960 - total / 2;
    xs = vis.map((v) => { const x = cur + v / 2; cur += v + gap; return x; });
    break;
  }
  people.forEach((p, i) => out.set(p.id, { x: xs[i], w: ws[i], bottom: 0 }));
  return out;
}

// お題の枠の場所と字の大きさ。ふだんは舞台の真ん中で 30px。番組名に当たる長さなら右へずらし、
// それでも右の余白まで入りきらなければ、字を小さくして収める（画面の「書き換える場所」も、この値を使う）
export function topicBox(g, show, topic) {
  g.save();
  g.font = `800 30px ${FONT}`;
  g.letterSpacing = '1.8px';
  const left = 100 + 46 + 14 + g.measureText(show).width + 28;   // 番組名の右端＋すきま
  g.letterSpacing = '0px';
  const tw = g.measureText(`お題：${topic}`).width;
  g.restore();
  const right = W - 100, k = Math.min(1, (right - left - 68) / tw);
  const w = tw * k + 68;
  return { x: Math.min(right - w, Math.max(left, 960 - w / 2)), y: 92, w, h: 60, px: 30 * k };
}

// ---------- 描く ----------
export function createStage() {
  const anim = new Map(); // id → なめらかに動かす値
  const pool = new Map(); // 1人ずつの下書き用 canvas
  let lastNow = 0;
  let badges = [];

  function off(key, w, h) {
    let c = pool.get(key);
    if (!c) { c = document.createElement('canvas'); pool.set(key, c); }
    const cw = Math.ceil(w), ch = Math.ceil(h);
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    return c;
  }

  // 毎コマ1回: 並びの目標に向けて動かす
  function update(model, now) {
    const dt = lastNow ? Math.min(100, now - lastNow) : 16;
    lastNow = now;
    if (model.danmaku) model.danmaku.update(now);
    const lay = computeLayout(model.people, model.pos);
    const k = 1 - Math.exp(-dt / 120);
    const kt = 1 - Math.exp(-dt / 90);
    const seen = new Set();
    const live = model.live || {};
    const kl = 1 - Math.exp(-dt / 60);   // ほかの人がドラッグしている絵は、届いた場所へ少し速めに寄せる（20〜30回/秒の知らせのあいだを埋める）
    model.people.forEach((p) => {
      let L = lay.get(p.id);
      seen.add(p.id);
      // ドラッグ中（だれかが動かしている途中）は、その場所を目標に
      const lv = live[p.id];
      if (lv) L = Object.assign({}, L, { x: lv.x * W, bottom: Math.max(lowest(L.w), H - lv.y * H) });
      let a = anim.get(p.id);
      if (!a) { a = { x: L.x, w: L.w, bottom: L.bottom, talk: 0, hop: 0, grow: 0, lift: 0 }; anim.set(p.id, a); }
      if (lv && lv.local) { a.x = L.x; a.bottom = L.bottom; }   // 自分で動かしている絵は、指（マウス）にぴったり
      else {
        const kk = lv ? kl : k;   // 置き場所・大きさ・画面共有の並びは、なめらかに動かす
        a.x += (L.x - a.x) * kk; a.bottom += (L.bottom - a.bottom) * kk;
      }
      a.w += (L.w - a.w) * k;
      // つかんでいるあいだは、少し持ち上げて見せる
      a.lift = (a.lift || 0) + (((lv && lv.on) ? 1 : 0) - (a.lift || 0)) * (1 - Math.exp(-dt / 90));
      a.talk += ((p.talking ? 1 : 0) - a.talk) * kt;
      // 話す人を大きく: いま話している人を、足もとを動かさずに少しずつ大きく（戻すときはゆっくり）
      const growT = p.talking && p.id === model.speakerId ? 1 : 0;
      a.grow += (growT - a.grow) * (1 - Math.exp(-dt / (growT ? 180 : 450)));
      const hopT = p.talking && p.st && p.st.mouth === 2 ? 1 : 0;
      a.hop += (hopT - a.hop) * (1 - Math.exp(-dt / (hopT ? 60 : 160)));
      a.target = L;
    });
    Array.from(anim.keys()).forEach((id) => { if (!seen.has(id)) anim.delete(id); });
    model.anyTalk = model.people.some((p) => p.talking);
  }

  function drawPerson(g, key, p, a, o = {}) {
    if (!p.art) return;
    const w = (o.w || a.w) * (1 + (GROW - 1) * (a.grow || 0)), h = w * 0.5625;
    const x = o.x != null ? o.x : a.x;
    const lift = o.top != null ? 0 : (10 * a.talk + 6 * a.hop);
    const top = o.top != null ? o.top : H - a.bottom - h - lift;
    // 後ろの淡い光
    if (a.talk > 0.02 && !o.ghost) {
      g.save();
      g.globalAlpha = a.talk * (o.alpha || 1);
      const cy = top + h * 0.4, r = w * 0.31;
      const rg = g.createRadialGradient(x, cy, 0, x, cy, r);
      rg.addColorStop(0, 'rgba(134,168,255,.55)'); rg.addColorStop(0.64, 'rgba(134,168,255,.18)'); rg.addColorStop(1, 'rgba(134,168,255,0)');
      g.fillStyle = rg;
      g.fillRect(x - r, cy - r, r * 2, r * 2);
      g.restore();
    }
    const c = off(key, w, h);
    const og = c.getContext('2d');
    og.clearRect(0, 0, c.width, c.height);
    A.drawPose(og, p.art, p.st, 0, 0, w, h);
    // 下のほうを透かす
    og.globalCompositeOperation = 'destination-in';
    const mg = og.createLinearGradient(0, 0, 0, h);
    mg.addColorStop(0, '#000'); mg.addColorStop(0.82, '#000'); mg.addColorStop(1, 'rgba(0,0,0,0)');
    og.fillStyle = mg;
    og.fillRect(0, 0, c.width, c.height);
    og.globalCompositeOperation = 'source-over';
    g.save();
    if (o.alpha != null) g.globalAlpha = o.alpha;
    const dim = o.ghost ? 0 : (g.__anyTalk ? 1 - a.talk : 0);
    if (dim > 0.01) g.filter = `brightness(${1 - 0.28 * dim}) saturate(${1 - 0.15 * dim})`;
    if (o.ghost) {
      g.translate(x, top + h / 2);
      g.rotate(-3 * Math.PI / 180);
      g.scale(1.04, 1.04);
      g.translate(-x, -(top + h / 2));
      g.shadowColor = 'rgba(0,0,0,.55)'; g.shadowBlur = 40; g.shadowOffsetY = 40;
    }
    // つかまれている絵: 足もとを中心に 1.05 倍、少し上へ、やわらかい影（録画にも映る）
    const lf = o.ghost ? 0 : (a.lift || 0);
    if (lf > 0.01) {
      g.translate(x, top + h);
      g.scale(1 + 0.05 * lf, 1 + 0.05 * lf);
      g.translate(-x, -(top + h) - 10 * lf);
      g.shadowColor = `rgba(0,0,0,${(0.4 * lf).toFixed(3)})`; g.shadowBlur = 36 * lf; g.shadowOffsetY = 18 * lf;
    }
    g.drawImage(c, x - w / 2, top);
    g.restore();
    // マイクオフの印は、全員を描いたあとに重ねる（となりの絵に隠れないように）
    if (p.mic === false && !o.ghost) badges.push({ x: x + w * 0.16, y: top + h * 0.22, r: o.small ? 16 : 20, alpha: o.alpha });
  }

  function drawBadge(g, b) {
    const r = b.r, mx = b.x + r, my = b.y + r;
    g.save();
    if (b.alpha != null) g.globalAlpha = b.alpha;
    g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 12; g.shadowOffsetY = 4;
    g.beginPath(); g.arc(mx, my, r, 0, Math.PI * 2);
    g.fillStyle = '#f0656a'; g.fill();
    g.shadowColor = 'transparent';
    g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,.85)'; g.stroke();
    const sz = r * 1.1;
    drawIcon(g, 'micoff', mx - sz / 2, my - sz / 2, sz, '#fff', 1.8);
    g.restore();
  }

  function pill(g, x, y, w, h, r, fill, stroke) {
    g.beginPath(); g.roundRect(x, y, w, h, r);
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.lineWidth = 1; g.strokeStyle = stroke; g.stroke(); }
  }

  function drawShow(g, model) {
    const show = model.show || "meet'";
    g.save();
    g.font = `800 ${model.share ? 24 : 30}px ${FONT}`;
    g.letterSpacing = model.share ? '1.4px' : '1.8px';
    g.textBaseline = 'middle';
    if (model.share) {
      const tw = g.measureText(show).width;
      pill(g, 100, 92, 8 + 38 + 14 + tw + 18, 54, 18, 'rgba(255,255,255,.75)');
      pill(g, 108, 100, 38, 38, 11, AC);
      drawIcon(g, 'bubble', 108 + 8, 100 + 8, 22, '#0f1422', 2);
      g.fillStyle = '#1d2438';
      g.fillText(show, 108 + 38 + 14, 119);
    } else {
      pill(g, 100, 96, 46, 46, 14, AC);
      drawIcon(g, 'bubble', 100 + 9, 96 + 9, 28, '#0f1422', 2);
      g.fillStyle = '#eef1f7';
      g.fillText(show, 100 + 46 + 14, 119);
    }
    g.restore();
  }

  function drawTopic(g, model) {
    if (model.share || !model.topic) return;
    g.save();
    const { x, y, w, px } = topicBox(g, model.show || "meet'", model.topic);
    g.font = `800 ${px}px ${FONT}`;
    g.textBaseline = 'middle';
    const a = 'お題', b = '：', c = model.topic;
    const wa = g.measureText(a).width, wb = g.measureText(b).width;
    pill(g, x, y, w, 60, 30, 'rgba(15,20,38,.55)', 'rgba(255,255,255,.12)');
    g.fillStyle = '#eef1f7'; g.fillText(a, x + 34, y + 31);
    g.fillStyle = AC; g.fillText(b, x + 34 + wa, y + 31);
    g.fillStyle = '#eef1f7'; g.fillText(c, x + 34 + wa + wb, y + 31);
    g.restore();
  }

  function wrap(g, text, maxW) {
    const lines = [];
    let cur = '';
    for (const ch of Array.from(text)) {
      if (g.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch; } else cur += ch;
    }
    if (cur) lines.push(cur);
    return lines.slice(-2);
  }

  // 名札と字幕の吹き出し（いつも名札、話しているときは名札に吹き出しをつける）。
  // 名札はふだん頭の上。舞台の上の端で切れてしまうときは、胸の下へ。吹き出しは、名札が上なら名札の上、名札が下なら名札の下。
  // 録画を 1280×720 にしても読める大きさ（名札 24px・吹き出し 26px）。どちらも舞台の端で切れないように寄せる
  const TAG_SIZE = 24, TAG_H = 36, TAG_PAD = 12;
  const CAP_SIZE = 26, CAP_MAXW = 480, CAP_PAD_X = 14, CAP_PAD_Y = 9, CAP_GAP = 8, EDGE = 12;
  // 絵の描かれている範囲（不透明なところ）を、枠に対する割合で。1 枚の絵ごとに 1 回だけ数えて覚える
  const boundsCache = new WeakMap();
  function artBounds(art) {
    const bm = art && art.base;
    if (!bm) return { t: 0.2, b: 1, l: 0.27, r: 0.73 };   // 絵が読めていない間の、おおよその範囲
    let v = boundsCache.get(bm);
    if (v) return v;
    v = { t: 0, b: 1, l: 0, r: 1 };
    try {
      const cw = 320, ch = 180;
      const c = document.createElement('canvas'); c.width = cw; c.height = ch;
      const cg = c.getContext('2d', { willReadFrequently: true });
      cg.drawImage(bm, 0, 0, cw, ch);
      const d = cg.getImageData(0, 0, cw, ch).data;
      let t = ch, b = -1, l = cw, r = -1;
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        if (d[(y * cw + x) * 4 + 3] > 24) { if (y < t) t = y; if (y > b) b = y; if (x < l) l = x; if (x > r) r = x; }
      }
      if (b >= 0) v = { t: t / ch, b: (b + 1) / ch, l: l / cw, r: (r + 1) / cw };
    } catch (e) { /* 数えられなければ枠いっぱい */ }
    boundsCache.set(bm, v);
    return v;
  }
  function clampX(x, w) { return Math.min(W - EDGE - w, Math.max(EDGE, x)); }
  // 字幕が、ほかの人の字幕や名札に重なる時は、上下にずらす（名札が上の人は上へ、下の人は下へ。入らなければ逆へ）
  function clearY(box, down, taken) {
    for (const dir of (down ? [1, -1] : [-1, 1])) {
      let y = box.y;
      for (let i = 0; i <= taken.length; i++) {
        const hit = taken.find((q) => box.x < q.x + q.w && q.x < box.x + box.w && y < q.y + q.h && q.y < y + box.h);
        if (!hit) return y;
        y = dir > 0 ? hit.y + hit.h + CAP_GAP : hit.y - CAP_GAP - box.h;
        if (y < EDGE || y + box.h > H - EDGE) break;
      }
    }
    return box.y;
  }
  // 名前が幅に入らない時は、終わりを「…」にする（字の形は、呼ぶ前に決めておく）
  function shorten(g, name, maxW) {
    if (g.measureText(name).width <= maxW) return name;
    const cs = Array.from(name);
    while (cs.length > 1 && g.measureText(cs.join('') + '…').width > maxW) cs.pop();
    return cs.join('') + '…';
  }
  // 隣と重なる名札は、重ならない幅まで縮める（短い名前はそのまま、長いほうを縮める）。
  // 話して絵が動くたびに縮み方が変わらないように、ふだんの高さ（restY）が同じ人どうしでも比べる
  function fitTags(g, tags) {
    const GAP = 8, MIN = 96, SHIFT = 60;   // となりとのすきま・これより短くはしない・頭の真ん中から横へずらす上限
    tags.forEach((t) => { t.l = EDGE; t.r = W - EDGE; t.hit = false; });
    tags.slice().sort((a, b) => a.cx - b.cx).forEach((a, i, row) => row.slice(i + 1).forEach((b) => {
      if (Math.abs(a.ty - b.ty) >= TAG_H && Math.abs(a.restY - b.restY) >= TAG_H) return;
      if (a.tx + a.tw + GAP <= b.tx) return;
      // 2枚の境目。ふだんは2人の真ん中。短い名前は縮めずに、長いほうへ寄せる
      let m = (a.cx + b.cx) / 2;
      if (a.cx + a.tw / 2 + GAP / 2 < m) m = a.cx + a.tw / 2 + GAP / 2;
      else if (b.cx - b.tw / 2 - GAP / 2 > m) m = b.cx - b.tw / 2 - GAP / 2;
      a.r = Math.min(a.r, m - GAP / 2); b.l = Math.max(b.l, m + GAP / 2);
      a.hit = b.hit = true;
    }));
    g.save();
    g.font = `800 ${TAG_SIZE}px ${FONT}`;
    g.letterSpacing = '1px';
    tags.forEach((t) => {
      if (!t.hit) return;
      const max = Math.min(t.r - t.l, 2 * (Math.min(t.cx - t.l, t.r - t.cx) + SHIFT));
      if (t.tw > max) {
        t.name = shorten(g, t.name, Math.max(MIN, max) - TAG_PAD * 2);
        t.tw = g.measureText(t.name).width + TAG_PAD * 2;
      }
      t.tx = clampX(Math.max(t.l, Math.min(t.r - t.tw, t.cx - t.tw / 2)), t.tw);
    });
    g.restore();
  }
  function drawTags(g, model) {
    const caps = model.captionsOn === false ? {} : (model.caps || {});
    const tags = [], taken = [], bubbles = [];   // 名札 / 置いた名札・字幕の場所 / これから描く字幕
    model.people.forEach((p) => {
      const a = anim.get(p.id);
      if (!a) return;   // 絵が読めていなくても、名札と字幕は出す
      // 絵の描かれている場所（drawPerson と同じ計算。話す人の拡大・持ち上げも含む）
      const w = a.w * (1 + (GROW - 1) * (a.grow || 0)), h = w * 0.5625;
      const lf = a.lift || 0;
      const top = H - a.bottom - h - (10 * a.talk + 6 * a.hop) - 10 * lf;
      // 絵の、実際に描かれている範囲（透明な余白を除く）
      const bb = artBounds(p.art);
      const artTop = top + h * bb.t, artBot = top + h * bb.b;
      const artL = a.x - w / 2 + w * bb.l, artR = a.x - w / 2 + w * bb.r;
      g.save();
      // 名札
      g.font = `800 ${TAG_SIZE}px ${FONT}`;
      g.letterSpacing = '1px';
      const name = p.name || '';
      const tw = g.measureText(name).width + TAG_PAD * 2;
      // 字幕（あれば）
      const cap = caps[p.id];
      let lines = null, bw = 0, bh = 0, lh = 0;
      if (cap && cap.text) {
        g.font = `700 ${CAP_SIZE}px ${FONT}`;
        g.letterSpacing = '0.5px';
        lines = wrap(g, cap.text, CAP_MAXW);
        lh = Math.round(CAP_SIZE * 1.35);
        bw = Math.max(...lines.map((l) => g.measureText(l).width)) + CAP_PAD_X * 2;
        bh = lh * lines.length + CAP_PAD_Y * 2;
      }
      const need = TAG_H + (lines ? CAP_GAP + bh : 0);
      // ふだんは髪のいちばん上より上。入らなければ絵の下の端より下。それも入らなければ、頭の横（右、入らなければ左）
      let ty, tx, below, side = 0;
      if (artTop - 10 - need >= EDGE) { below = false; ty = artTop - 10 - TAG_H; tx = clampX(a.x - tw / 2, tw); }
      else if (artBot + 10 + need <= H - EDGE) { below = true; ty = artBot + 10; tx = clampX(a.x - tw / 2, tw); }
      else {
        below = true;
        const sw = Math.max(tw, bw);
        side = artR + 12 + sw <= W - EDGE ? 1 : -1;
        tx = side > 0 ? artR + 12 : Math.max(EDGE, artL - 12 - sw);
        ty = Math.min(H - EDGE - need, Math.max(EDGE, artTop + 10));
      }
      g.restore();
      const restTop = H - a.bottom - a.w * 0.5625 * (1 - bb.t) - 10 - TAG_H;   // 話していない時の、頭の上の高さ
      tags.push({ p, a, cap, lines, lh, bw, bh, below, side, name, tw, tx, ty, cx: side ? tx + tw / 2 : a.x, restY: restTop >= EDGE ? restTop : ty });
    });
    fitTags(g, tags);
    tags.forEach((t) => {
      const { p, a, cap, lines, lh, bw, bh, below, side, name, tw, tx, ty } = t;
      g.save();
      g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 10; g.shadowOffsetY = 3;
      pill(g, tx, ty, tw, TAG_H, 10, p.color || 'rgba(12,16,30,.86)');
      g.shadowColor = 'transparent';
      g.font = `800 ${TAG_SIZE}px ${FONT}`;
      g.letterSpacing = '1px';
      g.fillStyle = p.color ? inkOn(p.color) : '#fff';
      g.textBaseline = 'middle';
      g.fillText(name, tx + TAG_PAD, ty + TAG_H / 2 + 1);
      g.restore();
      taken.push({ x: tx, y: ty, w: tw, h: TAG_H });
      if (lines) {
        const x = side ? clampX(tx, bw) : clampX(a.x - bw / 2, bw);
        bubbles.push({ p, cap, lines, lh, below, x, y: below ? ty + TAG_H + CAP_GAP : ty - CAP_GAP - bh, w: bw, h: bh });
      }
    });
    // 吹き出し（名札を全員分置いたあとに、順に空いている高さへ）
    bubbles.forEach((b) => {
      const { p, cap, lines, lh, x: bx, w: bw, h: bh } = b;
      const by = clearY(b, b.below, taken);
      taken.push({ x: bx, y: by, w: bw, h: bh });
      g.save();
      g.globalAlpha = cap.alpha == null ? 1 : cap.alpha;
      g.shadowColor = 'rgba(0,0,0,.35)'; g.shadowBlur = 14; g.shadowOffsetY = 4;
      g.beginPath(); g.roundRect(bx, by, bw, bh, 14);
      g.fillStyle = 'rgba(12,16,30,.8)'; g.fill();
      g.shadowColor = 'transparent';
      g.lineWidth = 2; g.strokeStyle = p.color || 'rgba(255,255,255,.3)'; g.stroke();
      g.font = `700 ${CAP_SIZE}px ${FONT}`;
      g.letterSpacing = '0.5px';
      g.fillStyle = '#fff';
      g.textBaseline = 'top';
      lines.forEach((l, k) => g.fillText(l, bx + CAP_PAD_X, by + CAP_PAD_Y + lh * k + (lh - CAP_SIZE) / 2));
      g.restore();
    });
  }

  function drawShare(g, model) {
    g.fillStyle = '#e4e7ee';
    g.fillRect(0, 0, W, H);
    const v = model.share.video;
    if (v && v.videoWidth) {
      const s = Math.min(W / v.videoWidth, H / v.videoHeight);
      const dw = v.videoWidth * s, dh = v.videoHeight * s;
      g.drawImage(v, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }
    const fl = g.createLinearGradient(0, H - 260, 0, H);
    fl.addColorStop(0, 'rgba(15,20,38,0)'); fl.addColorStop(1, 'rgba(15,20,38,.55)');
    g.fillStyle = fl; g.fillRect(0, H - 260, W, 260);
    // だれの画面か
    g.save();
    g.font = `700 19px ${FONT}`;
    g.textBaseline = 'middle';
    const t = `${model.share.ownerName}さんの画面`;
    const tw = g.measureText(t).width;
    const w = 20 + 20 + 10 + tw + 20, x = W - 100 - w;
    pill(g, x, 100, w, 46, 23, 'rgba(12,16,30,.82)');
    drawIcon(g, 'share', x + 20, 113, 20, AC);
    g.fillStyle = '#e6ebf7';
    g.fillText(t, x + 50, 124);
    g.restore();
  }

  function slot(g, x, from) {
    g.save();
    g.beginPath();
    g.roundRect(x - 170, H - 20 - 430, 340, 430, [40, 40, 18, 18]);
    g.setLineDash([12, 9]);
    g.lineWidth = 2.5;
    if (from) {
      g.fillStyle = 'rgba(255,255,255,.02)'; g.fill();
      g.strokeStyle = 'rgba(255,255,255,.18)'; g.stroke();
    } else {
      g.shadowColor = 'rgba(134,168,255,.35)'; g.shadowBlur = 40;
      g.fillStyle = 'rgba(134,168,255,.08)'; g.fill();
      g.strokeStyle = AC; g.stroke();
    }
    g.restore();
  }

  // ui: 見せる側だけの手がかり（{ drag: { id, px, py, targetId } }）
  function render(g, model, ui) {
    g.save();
    // 録画を小さい大きさ（1280×720 など）で撮るときは、canvas の幅に合わせて縮めて描く（画面の canvas は幅 1920 なのでそのまま）
    const k = g.canvas.width / W;
    g.setTransform(k, 0, 0, k, 0, 0);
    g.filter = 'none';
    g.globalAlpha = 1;
    // 毎コマ、まず全面を塗る（背景の絵が消えていても、前のコマの跡が残らないように）
    g.fillStyle = '#131a30'; g.fillRect(0, 0, W, H);
    if (model.share) drawShare(g, model);
    else g.drawImage(background(), 0, 0);
    drawShow(g, model);
    drawTopic(g, model);
    g.__anyTalk = model.people.some((p) => p.talking);
    badges = [];
    const drag = ui && ui.drag;
    const z = model.z || {};
    const live = model.live || {};
    const zs = (p) => ((drag && drag.id === p.id) || (live[p.id] && live[p.id].on) ? Infinity : Number(z[p.id]) || 0);
    // 重なったときは、最後に触れた人（z が大きい人）を前に
    const order = model.people.map((p, i) => [p, i]).sort((a, b) => zs(a[0]) - zs(b[0]) || a[1] - b[1]).map((x) => x[0]);
    order.forEach((p) => {
      const a = anim.get(p.id);
      if (!a) return;
      drawPerson(g, `${model.key}-${p.id}`, p, a, { small: !!model.share });
    });
    badges.forEach((b) => drawBadge(g, b));
    if (model.danmaku) model.danmaku.draw(g);   // 弾幕は絵の上（画面共有のあいだも、録画にも出る）
    drawTags(g, model);                         // 名札と字幕は、弾幕より手前
    g.restore();
  }

  return { update, render, anim, computeLayout };
}
