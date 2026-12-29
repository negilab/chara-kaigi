// 部屋（参加者・部屋の状態・つなぎ役の伝言）。データベースの形:
//   /roomTimes/<部屋>            = 作った時刻（古い部屋の掃除に使う）
//   /rooms/<部屋>/createdAt, hostName
//   /rooms/<部屋>/members/<人>   = { name, char, joinedAt, rec（録画しているあいだだけ。'video' | 'audio'） }
//   /rooms/<部屋>/alive/<人>     = 最後に知らせた時刻（サーバの時計。入っているあいだ BEAT おきに書く）
//   /rooms/<部屋>/state          = { startedAt（会議の始まり。サーバの時計）, order, sizes, pos, z, topic, show, sharer, shareSound }（並び・大きさなど。全員で同じものを見る）
//   /rooms/<部屋>/signals/<宛先>/<連番> = { from, desc | cand }（WebRTC の申し込み・返事・経路の候補）
export const MAX_MEMBERS = 4;
const DAY = 24 * 60 * 60 * 1000;
// 入っている知らせを書く間と、これだけ新しくならなければ「落ちた人」とみなす長さ（ミリ秒）。
// 本番ではサーバも切れた人を消す（onDisconnectRemove）。こちらは、それが遅い時・効かない時（試験モード）のための物
export const BEAT = 5000, GONE = 30000;
// 入ってからこれだけたっても知らせが一度も無い人も、「落ちた人」とみなす（入る途中で落ちて、名簿にだけ載った人）
const NO_BEAT = 60000;

export function newRoomId() {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  const s = Array.from(b, (x) => abc[x % abc.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
export function newMemberId() {
  const b = new Uint8Array(6);
  crypto.getRandomValues(b);
  return 'm' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
// URL の room の値から、部屋の名前を取り出す（全角・大文字を直し、続きにくっついた「。」や「です」などを除く）。取り出せなければ空
export function cleanRoomId(v) {
  const s = String(v || '').normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−ー]/g, '-');
  const m = s.match(/[a-z0-9]{4}-[a-z0-9]{4}/) || s.match(/[a-z0-9-]{6,24}/);
  return m ? m[0] : '';
}
export function validRoomId(id) { return typeof id === 'string' && /^[a-z0-9-]{6,24}$/.test(id); }

// 24時間より前に作られた部屋を消す（時刻は db.now。端末の時計が狂っていても、ほかの人の部屋を消さないように）。人が入っている部屋は、会議の途中かもしれないので残す
export async function cleanupOldRooms(db) {
  try {
    const old = await db.olderThan('roomTimes', (await db.now()) - DAY, 50);
    for (const { key } of old) {
      if (!validRoomId(key)) continue;
      if (await db.get(`rooms/${key}/members`)) continue;
      await db.remove(`rooms/${key}`).catch(() => {});
      await db.remove(`roomTimes/${key}`).catch(() => {});
    }
  } catch (e) {
    console.warn('[キャラ会議] 古い部屋を掃除できませんでした', e);
  }
}

export async function createRoom(db, hostName, show) {
  const id = newRoomId();
  const now = await db.now();
  await db.set(`rooms/${id}`, { createdAt: now, hostName, state: { show: show || "meet'", topic: '' } });
  await db.set(`roomTimes/${id}`, now);
  return id;
}

// 作ってから24時間を過ぎて、だれもいない部屋は、片付けがまだでも「無い」とする（準備を済ませた後で断らないように）。back: 会議に戻る人には、残っている部屋をそのまま使う
export async function roomInfo(db, id, back) {
  if (!validRoomId(id)) return { exists: false };
  const r = await db.get(`rooms/${id}`);
  if (!r || !r.createdAt) return { exists: false };
  const ids = Object.keys(r.members || {}), alive = r.alive || {}, now = await db.now();
  const gone = ids.filter((m) => (m in alive ? now - Number(alive[m]) > GONE : now - Number(r.members[m].joinedAt) > NO_BEAT));   // 落ちた人
  const count = ids.length - gone.length;
  if (!count && !back && now - r.createdAt > DAY) return { exists: false };
  return { exists: true, hostName: r.hostName || '', createdAt: r.createdAt, count, full: count >= MAX_MEMBERS, gone };
}

export async function removeMember(db, roomId, id) {
  await db.remove(`rooms/${roomId}/members/${id}`);
  await db.remove(`rooms/${roomId}/signals/${id}`);
  await db.remove(`rooms/${roomId}/alive/${id}`);
}

export class Room {
  constructor(db, id, myId) {
    this.db = db; this.id = id; this.myId = myId;
    this.base = `rooms/${id}`;
    this.offs = [];
    this.joined = false;
    this.seq = 0;
    this.wrote = new Map();   // 部屋の状態の、どこを何番目に書いたか
    this.onFail = null;       // (patch) 書き直してもだめだった時
    this.onSlow = null;       // 書いた返事が10秒来ない時
    this.seen = null;         // 人ごとの、最後に届いた知らせ（id → { v: 時刻, at: この端末で受け取った時 }）
    this.heard = false;       // 知らせの一覧が届いたか
    this.mute = new Map();    // 知らせの無い人（id → それに気づいた時）
    this.beating = false;
    this.beatAt = -Infinity;  // 自分の知らせを、最後に書けた時
  }

  // 入る。満員なら 'full'、部屋が無ければ 'missing'。back: 通信が切れて外れた人が、会議に戻る時
  async join(me, back) {
    const info = await roomInfo(this.db, this.id, back);
    if (!info.exists) return 'missing';
    let full = false, alone = false;
    // 名簿に載せるより先に、切れた時の後始末を頼み、入っている知らせを書く（載った直後に閉じても、名簿に残らないように）
    const mine = ['members', 'signals', 'alive'].map((k) => `${this.base}/${k}/${this.myId}`);
    mine.forEach((p) => this.db.onDisconnectRemove(p));
    this.db.set(mine[2], await this.db.now()).catch((e) => console.warn('[キャラ会議] 入っている知らせを書けませんでした', e));
    const res = await this.db.transaction(`${this.base}/members`, (cur) => {
      const m = cur || {};
      info.gone.forEach((id) => { if (id !== this.myId) delete m[id]; });
      if (Object.keys(m).length >= MAX_MEMBERS && !m[this.myId]) { full = true; return undefined; }
      full = false;
      alone = !Object.keys(m).some((id) => id !== this.myId);
      m[this.myId] = me;
      return m;
    });
    if (!res.committed) {   // 入れなかったら、知らせを消して、頼んだ分を取り消す
      await this.db.remove(mine[2]).catch(() => {});
      mine.forEach((p) => this.db.cancelDisconnect(p));
      return full ? 'full' : 'missing';
    }
    this.joined = true;
    if (!this.seen) this.watchAlive();
    this.beat();
    // だれもいない部屋に入る時は、前の会議の並び・画面共有・BGM を引き継がない（番組名とお題は残す）
    if (alone && !back) await this.setState({ startedAt: await this.db.now(), order: null, sizes: null, pos: null, z: null, sharer: null, shareSound: null, shareSaved: null, bgm: null }, true);
    return 'ok';
  }

  // ---- 急に落ちた人を見つける ----
  watchAlive() {
    this.seen = new Map();
    this.offs.push(this.db.onValue(`${this.base}/alive`, (v) => {
      const now = performance.now(), all = v || {};
      this.heard = true;
      Object.keys(all).forEach((id) => { const s = this.seen.get(id); if (!s || s.v !== all[id]) this.seen.set(id, { v: all[id], at: now }); });
      Array.from(this.seen.keys()).forEach((id) => { if (!(id in all)) this.seen.delete(id); });
    }));
  }
  // 入っている事を知らせる（前の書き込みの返事を待っているあいだは書かない）
  async beat() {
    if (!this.joined || this.beating) return;
    this.beating = true;
    try {
      const t = await this.db.now();
      if (!this.joined) return;
      await this.db.set(`${this.base}/alive/${this.myId}`, t);
      const now = performance.now();
      // 自分の通信（か端末）が止まっていたあとは、ほかの人の知らせも届いていなかったので、数え直す
      if (now - this.beatAt > BEAT * 2.5) this.seen.forEach((s) => { s.at = now; });
      this.beatAt = now;
    } catch (e) { console.warn('[キャラ会議] 入っている知らせを書けませんでした', e); } finally { this.beating = false; }
  }
  // GONE のあいだ知らせが新しくならない人と、入って NO_BEAT たっても知らせの無い人。自分の通信が止まっているあいだは、だれの事も決めない。
  // members: 名簿、clock: サーバの時計での今。知らせが無いのは、戻る途中の人かもしれないので、BEAT 2回分は見てから決める
  silent(members, clock) {
    const now = performance.now();
    if (!this.seen || !this.heard || now - this.beatAt > BEAT * 2.5) { this.mute.clear(); return []; }
    const none = Object.keys(members).filter((id) => id !== this.myId && !this.seen.has(id));
    Array.from(this.mute.keys()).forEach((id) => { if (!none.includes(id)) this.mute.delete(id); });
    none.forEach((id) => { if (!this.mute.has(id)) this.mute.set(id, now); });
    return Array.from(this.seen.keys()).filter((id) => id !== this.myId && now - this.seen.get(id).at > GONE)
      .concat(none.filter((id) => now - this.mute.get(id) > BEAT * 2 && clock - Number(members[id].joinedAt) > NO_BEAT));
  }
  // 落ちた人を名簿から外す。先に知らせを消し、消せた時だけ外す（get は手元の控えを返す事があるので使わない。
  // transaction なら、サーバの値が最後に見た知らせのままの時だけ消える）
  async drop(id) {
    const s = this.seen.get(id), last = s ? s.v : null;
    try {
      const res = await this.db.transaction(`${this.base}/alive/${id}`, (cur) => ((cur == null ? null : cur) === last ? null : undefined));
      if (res.committed) await removeMember(this.db, this.id, id);
    } catch (e) { console.warn('[キャラ会議] 落ちた人を外せませんでした', e); }
  }

  onMembers(cb) { this.offs.push(this.db.onValue(`${this.base}/members`, (v) => cb(v || {}))); }
  onState(cb) { this.offs.push(this.db.onValue(`${this.base}/state`, (v) => cb(v || {}))); }
  onRoomGone(cb) {
    this.offs.push(this.db.onValue(`${this.base}/createdAt`, (v) => { if (v == null && this.joined) cb(); }));
  }
  // 部屋の状態を書く。書けたら true。失敗したら2回まで書き直し、それでもだめなら onFail を呼ぶ。
  // once: 書き直しも知らせもしない（だめでも、あとで片付け直す物に使う）
  async setState(patch, once) {
    const mine = ++this.seq, keys = Object.keys(patch);
    keys.forEach((k) => this.wrote.set(k, mine));
    // 待つ間に同じ所を新しく書いていたら、古い分は書かない
    const stale = (k) => Array.from(this.wrote).some(([q, n]) => n > mine && (q === k || q.startsWith(`${k}/`) || k.startsWith(`${q}/`)));
    const slow = once ? 0 : setTimeout(() => { if (this.joined && this.onSlow) this.onSlow(); }, 10000);
    try {
      for (const wait of once ? [0] : [0, 700, 2000]) {
        if (wait) {
          await new Promise((r) => setTimeout(r, wait));
          if (!this.joined) return false;
        }
        const p = {};
        keys.forEach((k) => { if (!wait || !stale(k)) p[`state/${k}`] = patch[k] === undefined ? null : patch[k]; });
        if (!Object.keys(p).length) return true;
        try { await this.db.update(this.base, p); return true; } catch (e) { console.warn('[キャラ会議] 部屋の状態を書けませんでした', e); }
      }
    } finally { clearTimeout(slow); }
    if (!once && this.joined && this.onFail) this.onFail(patch);
    return false;
  }
  // 画面共有の印を消す。共有しているのが id の人のままの時だけ（消すまでの間に、書き直されていたり、ほかの人に替わっていたら、触らない）。
  // back: (部屋の状態) → 元の並びに戻す分
  clearShare(id, back) {
    return this.db.transaction(`${this.base}/state`, (cur) => (cur && cur.sharer === id ? Object.assign(cur, { sharer: null }, back(cur)) : undefined))
      .catch((e) => console.warn('[キャラ会議] 画面共有の印を消せませんでした', e));
  }
  getState(key) { return this.db.get(`${this.base}/state${key ? `/${key}` : ''}`); }
  // 名簿の自分の行を書きかえる（名簿から外れている時は書かない。名前の無い行ができて、入り直せなくなるため）
  updateMe(patch) {
    return this.db.transaction(`${this.base}/members/${this.myId}`, (cur) => (cur ? Object.assign(cur, patch) : cur)).catch(() => {});
  }

  sendSignal(to, msg) {
    return this.db.push(`${this.base}/signals/${to}`, Object.assign({ from: this.myId }, msg))
      .catch((e) => console.warn('[キャラ会議] 伝言を送れませんでした', e));
  }
  onSignal(cb) {
    const path = `${this.base}/signals/${this.myId}`;
    this.offs.push(this.db.onChildAdded(path, (key, val) => {
      this.db.remove(`${path}/${key}`).catch(() => {});
      if (val && val.from) cb(val.from, val);
    }));
  }

  // 出る。最後の1人が出ても部屋は残し、同じ URL で戻れるようにする（片付けは cleanupOldRooms）
  async leave() {
    this.offs.forEach((off) => { try { off(); } catch (e) { /* なし */ } });
    this.offs = [];
    if (!this.joined) return;
    this.joined = false;
    const db = this.db;
    // 切れた時の後始末の予約は、消し終えてから取り消す（消す途中で切れても、名簿に残らないように）
    await db.remove(`${this.base}/members/${this.myId}`).catch(() => {});
    await db.remove(`${this.base}/signals/${this.myId}`).catch(() => {});
    await db.remove(`${this.base}/alive/${this.myId}`).catch(() => {});
    ['members', 'signals', 'alive'].forEach((k) => db.cancelDisconnect(`${this.base}/${k}/${this.myId}`));
    const rest = await db.get(`${this.base}/members`).catch(() => null);
    if (!rest) await db.remove(`${this.base}/signals`).catch(() => {});   // 届け先のいない伝言だけ片付ける
  }
}
