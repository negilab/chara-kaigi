// 弾幕（参加者が送った字を、舞台のキャラの上に描く。名札と字幕は、弾幕より手前）。
// 座標は舞台と同じ 1920×1080。1つの一覧を update で進め、画面と録画の両方の canvas に draw で同じ絵を描く
import { W, H } from './stage.js';

export const DM_MAX = 40;       // 1回に送れる字の数
// 値, 名前, 同時に出る数の上限, 字の倍率, 幅の上限（舞台に対する割合。マーキーは長くても縮めない）
const KINDS = {
  marquee: { label: '横に流す' },   // マーキー
  firework: { label: '花火', cap: 5, scale: 1.4, maxW: 0.5 },
  rain: { label: '雨あられ', cap: 3, scale: 0.95, maxW: 0.35 },
  don: { label: 'ドン', cap: 1, scale: 2.6, maxW: 0.84 }
};
export const DM_KINDS = Object.keys(KINDS).map((id) => ({ id, label: KINDS[id].label }));

// 送る字・届いた字を整える（文字列で 40 字まで。知らない種類はマーキー）。空なら null
export function cleanDanmaku(m) {
  if (!m || typeof m.text !== 'string') return null;
  const text = m.text.slice(0, DM_MAX * 4).replace(/\s+/g, ' ').trim().slice(0, DM_MAX);
  if (!text) return null;
  return { text, kind: typeof m.kind === 'string' && Object.hasOwn(KINDS, m.kind) ? m.kind : 'marquee' };
}

const FONT = '"M PLUS Rounded 1c", "Hiragino Maru Gothic ProN", "Hiragino Sans", "Yu Gothic UI", "Meiryo", sans-serif';
const SIZE = 64;                // 字の大きさ「中」
const SPEED = 640;              // 速さ「はやい」（1秒に進む長さ）
const RATE = 1.6;               // 雨あられの速さの倍率（「はやい」÷「ふつう」）
const GAP = 60, TOP = 16, LANE_H = SIZE * 1.3;
const LANES = Math.floor((H / 2 - TOP) / LANE_H);   // マーキーの段（舞台の上の半分だけ）
const ITEMS_MAX = 40;           // 同時に流れるマーキーの上限（ほかの種類は KINDS の cap）
const QUEUE_MAX = 40;           // 段が空くのを待つ字の上限
const LATE = 3;                 // これより長く待った字は、流さずに捨てる（秒）
const RISE = 0.9, SWELL = 1.9, BURST = 1.5;         // 花火: 上がる・ふくらむ・弾ける（秒）
const DON = 2.3;
const calmMQ = matchMedia('(prefers-reduced-motion: reduce)');

const rnd = (a, b) => a + Math.random() * (b - a);
const fontOf = (px) => `800 ${px}px ${FONT}`;
const measure = document.createElement('canvas').getContext('2d');

// 字を1度だけ絵にして使い回す（毎コマ字を描くより軽い）。幅の上限を超える長い字は小さくする
function sprite(text, px, maxW, color) {
  measure.font = fontOf(px);
  px *= Math.min(1, maxW / (measure.measureText(text).width + px * 0.4));
  measure.font = fontOf(px);
  const c = document.createElement('canvas');
  const w = c.width = Math.ceil(measure.measureText(text).width + px * 0.4), h = c.height = Math.ceil(px * 1.3);
  const b = c.getContext('2d');
  b.font = fontOf(px); b.textBaseline = 'middle'; b.lineJoin = 'round';
  b.lineWidth = px * 0.16; b.strokeStyle = 'rgba(10,14,28,.9)';
  b.strokeText(text, px * 0.2, h / 2);
  b.fillStyle = color; b.fillText(text, px * 0.2, h / 2);
  return { c, w, h };
}
function look(f) {
  if (!f.sp) {
    const k = KINDS[f.kind];
    f.sp = k.cap ? sprite(f.text, SIZE * k.scale, W * k.maxW, f.color) : sprite(f.text, SIZE, Infinity, f.color);
  }
  return f.sp;
}
function stamp(g, sp, x, y, sx = 1, sy = sx, rot = 0, alpha = 1) {
  if (alpha <= 0) return;
  g.save();
  g.globalAlpha = Math.min(1, alpha);
  g.translate(x, y); if (rot) g.rotate(rot); g.scale(sx, sy);
  g.drawImage(sp.c, -sp.w / 2, -sp.h / 2);
  g.restore();
}

// 見た目の1字ずつに分ける（家族・肌の色・国旗のような、組み合わせの絵文字は分けない）
const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('ja', { granularity: 'grapheme' }) : null;
function letters(text) { return seg ? Array.from(seg.segment(text), (s) => s.segment) : Array.from(text); }

export function createDanmaku() {
  let items = [], queue = [];   // 流れているマーキー / 段が空くのを待つマーキー
  let fx = [];                  // マーキー以外
  let last = 0, clock = 0;

  // 速さは全部同じなので、出る時に重ならなければ最後まで重ならない
  function place(it) {
    if (items.length >= ITEMS_MAX) return false;
    it.x = W + 10;
    const free = [];
    for (let l = 0; l < LANES; l++) if (items.every((o) => o.lane !== l || o.x + look(o).w + GAP <= it.x)) free.push(l);
    if (!free.length) return false;
    it.lane = free[Math.floor(Math.random() * free.length)];
    items.push(it);
    return true;
  }

  // m: cleanDanmaku で整えたもの
  function add(m, color) {
    const f = { text: m.text, kind: m.kind, color, t: 0 };
    // 字の形がまだ読み込まれていなければ、届いたあとに絵を作り直す
    const font = fontOf(SIZE);
    if (document.fonts && !document.fonts.check(font, f.text)) document.fonts.load(font, f.text).then(() => { f.sp = null; }, () => {});
    if (f.kind === 'marquee') {
      f.at = clock;
      if ((queue.length || !place(f)) && queue.length < QUEUE_MAX) queue.push(f);
      return;
    }
    // 上限を超えたら、同じ種類のいちばん古いものと入れ替える
    const same = fx.filter((o) => o.kind === f.kind);
    if (same.length >= KINDS[f.kind].cap) fx = fx.filter((o) => o !== same[0]);
    const { w } = look(f);
    if (f.kind === 'firework') { f.x = rnd(w / 2 + 20, W - w / 2 - 20); f.y = rnd(180, 360); }
    if (f.kind === 'rain') f.drops = Array.from({ length: 22 }, () => ({ x: rnd(40, W - 40), y: -80, wait: rnd(0, 1.5), v: rnd(620, 1250), vx: rnd(-50, 50), s: rnd(0.45, 1.15), rot: rnd(-0.55, 0.55), out: 0 }));
    fx.push(f);
  }

  // 花火が弾けた時の、字と光の粒
  function burst(f) {
    const small = letters(f.text).filter((c) => c.trim()).slice(0, 10).map((c) => sprite(c, SIZE * 0.9, 300, f.color));
    const dir = (i, m, v) => { const a = (i / m) * Math.PI * 2 + rnd(-0.12, 0.12); return { vx: Math.cos(a) * v, vy: Math.sin(a) * v }; };
    f.bits = Array.from({ length: 12 }, (_, i) => Object.assign({ sp: small[i % small.length], spin: rnd(-5, 5) }, dir(i, 12, rnd(420, 640))))
      .concat(Array.from({ length: 34 }, (_, i) => Object.assign({ r: rnd(4, 10), col: i % 3 ? f.color : '#fff' }, dir(i, 34, rnd(300, 980)))));
  }

  // 毎コマ1回: now（ミリ秒）まで進める
  function update(now) {
    const dt = last ? Math.min(0.1, Math.max(0, (now - last) / 1000)) : 0;
    last = now;
    clock += dt;
    items.forEach((it) => { it.x -= SPEED * dt; });
    items = items.filter((it) => it.x + look(it).w > -10);
    while (queue.length && (clock - queue[0].at > LATE || place(queue[0]))) queue.shift();
    fx.forEach((f) => {
      f.t += dt;
      if (f.kind === 'firework') {
        if (f.t > SWELL && !f.bits) burst(f);
        f.dead = f.t > SWELL + BURST;
      } else if (f.kind === 'rain') {
        const { w, h } = look(f);
        f.drops.forEach((d) => {
          if ((d.wait -= dt) > 0) return;
          d.y += d.v * RATE * dt;
          d.x = Math.min(W - w * d.s / 2, Math.max(w * d.s / 2, d.x + d.vx * dt));
          if (d.out) { d.out += dt; d.v += 2600 * dt; }
          else if (d.y > H - h * d.s / 2) { d.y = H - h * d.s / 2; d.v *= -0.45; d.out = 0.001; }   // あられのように1回跳ねて消える
        });
        f.drops = f.drops.filter((d) => d.out < 0.45);
        f.dead = !f.drops.length;
      } else f.dead = f.t > DON;
    });
    fx = fx.filter((f) => !f.dead);
  }

  const DRAW = {
    rain(g, f, sp) { f.drops.forEach((d) => { if (d.wait <= 0) stamp(g, sp, d.x, d.y, d.s, d.s, d.rot, 1 - d.out / 0.45); }); },
    firework(g, f, sp) {
      const calm = calmMQ.matches;
      if (f.t < RISE) {
        const u = 1 - (1 - f.t / RISE) ** 2, y = H + 60 + (f.y - H - 60) * u;
        g.fillStyle = f.color;
        for (let i = 1; i < 7; i++) {
          g.globalAlpha = (1 - i / 7) * 0.7;
          g.beginPath(); g.arc(f.x + Math.sin(i * 2 + clock * 20) * 6, y + sp.h * 0.3 + i * 24, 9 - i, 0, Math.PI * 2); g.fill();
        }
        g.globalAlpha = 1;
        stamp(g, sp, f.x, y, 0.42);
      } else if (!f.bits) {
        const u = Math.min(1, (f.t - RISE) / (SWELL - RISE)), q = calm ? 0 : Math.sin(u * Math.PI * 6) * 0.17, s = 0.42 + 0.58 * u;
        stamp(g, sp, f.x, f.y, s * (1 + q), s * (1 - q));
      } else {
        const t = f.t - SWELL, d = (1 - Math.exp(-2.4 * t)) / 2.4, a = Math.min(1, (BURST - t) / 0.8);
        if (t < 0.3 && !calm) {
          const R = 160 + t * 1100, rg = g.createRadialGradient(f.x, f.y, 0, f.x, f.y, R);
          rg.addColorStop(0, `rgba(255,255,255,${0.6 * (1 - t / 0.3)})`); rg.addColorStop(1, 'rgba(255,255,255,0)');
          g.fillStyle = rg; g.fillRect(f.x - R, f.y - R, R * 2, R * 2);
        }
        f.bits.forEach((b) => {
          const x = f.x + b.vx * d, y = f.y + b.vy * d + 170 * t * t;
          if (b.sp) { stamp(g, b.sp, x, y, 1 - t * 0.3, undefined, b.spin * t, a); return; }
          g.globalAlpha = Math.max(0, a); g.fillStyle = b.col;
          g.beginPath(); g.arc(x, y, b.r * (1 - t * 0.45), 0, Math.PI * 2); g.fill();
        });
        g.globalAlpha = 1;
      }
    },
    don(g, f, sp) {
      const k = f.t < 0.16 ? 0.3 + 0.85 * (f.t / 0.16) : 1 + 0.15 * Math.exp(-(f.t - 0.16) * 14);
      const sh = calmMQ.matches || f.t < 0.12 ? 0 : 26 * Math.exp(-(f.t - 0.12) * 3.2);
      stamp(g, sp, W / 2 + Math.sin(f.t * 70) * sh, H / 4 + Math.cos(f.t * 83) * sh * 0.7, k, k, Math.sin(f.t * 61) * sh * 0.0012, Math.min(1, (DON - f.t) / 0.4));
    }
  };

  // g は舞台の座標（1920×1080）に合わせてあるもの。何度呼んでも進まない
  function draw(g) {
    if (!items.length && !fx.length) return;
    g.save();
    items.forEach((it) => { const sp = look(it); g.drawImage(sp.c, it.x, TOP + LANE_H * (it.lane + 0.5) - sp.h / 2); });
    ['rain', 'firework', 'don'].forEach((k) => fx.forEach((f) => { if (f.kind === k) DRAW[k](g, f, look(f)); }));
    g.restore();
  }

  return { add, update, draw, count: () => items.length + queue.length + fx.length };
}
