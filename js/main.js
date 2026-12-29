// キャラ会議（会議の画面）: 入口 → キャラ選び → 会議 → 退室
import {
  A, CHARS, charOf, cleanDefaults, cleanVoice, loadArt, loadAllArts, icon, GRIP_SVG, esc, $, $$,
  hhmm, ymd, pad2, mmss, download, voiceEditor
} from './common.js';
import { getDb, isLocalMode } from './db.js';
import { Room, createRoom, roomInfo, removeMember, cleanupOldRooms, newMemberId, cleanRoomId, MAX_MEMBERS, BEAT, GONE } from './room.js';
import { Mesh } from './mesh.js';
import { LocalMedia, SND_KEYS, getPref, setPref, onPrefFail, getVol } from './audio.js';
import { createStage, W, H, SIZE_W, SIZE_LABEL, computeLayout, topicBox, cleanPos, lowest, POS_X, POS_Y } from './stage.js';
import { initFace, detectFace } from './face.js';
import { createDanmaku, cleanDanmaku, DM_KINDS, DM_MAX } from './danmaku.js';

const params = new URLSearchParams(location.search);
const DEBUG = params.get('debug') === '1';
const app = $('#app');
const layer = $('#layer');

const S = {
  db: null,
  roomId: cleanRoomId(params.get('room')),
  myId: newMemberId(),
  name: '',
  char: 'sennin',
  voice: null,
  defaults: null,
  hostName: '',
  screen: '',
  media: null,
  anim: A.createAnimator(),
  myArt: null,
  myState: { mouth: 0, eyesShut: false, roll: 0, yaw: 0, pitch: 0 },
  myTalkAt: 0,
  lastRms: 0,
  room: null,
  mesh: null,
  members: {},
  state: {},
  stateIn: false,        // 部屋の状態が1回でも届いたか
  remote: new Map(),     // id → { st, char, mic, lv, at, talkAt, audio, shareVideo }
  arts: {},
  stage: createStage(),
  mouth: 80,             // 口の反応（boot で savedMouth から読み直す）
  speakerId: '',
  caption: null,
  caps: new Map(),       // 人ごとの字幕（id → { text, final, color, at }）
  captionsOn: true,
  danmaku: createDanmaku(),
  transcript: [],
  rec: null,
  share: null,           // 自分の画面共有 { stream, track, video }
  meetStart: 0,          // 部屋に会議の始まりが無い時に使う（いちばん早く入った人の時刻）
  clockOff: 0            // サーバの時計と、この端末の時計の差
};

const NAME_MAX = 20;
// 舞台の左上の番組名（空のときの名前）
const SHOW_DEFAULT = "meet'";
const SHOW_MAX = 20;
// 携帯の画面（縦の狭い幅・横の低い高さ）か、指で触る端末か
const phoneMQ = matchMedia('(max-width:700px), (max-height:500px) and (orientation:landscape)');
const coarseMQ = matchMedia('(pointer:coarse)');
const touchUi = () => phoneMQ.matches || coarseMQ.matches;
// 画面共有は iPhone・iPad では使えない（getDisplayMedia がない）
const CAN_SHARE = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

// ---------- 小さな道具 ----------
// 返事を待つのは ms まで。過ぎたら失敗として扱う
const WAIT_MS = 15000;
function withTimeout(p, ms = WAIT_MS) {
  let t = 0;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('返事がありません')), ms); })]).finally(() => clearTimeout(t));
}
let toastTimer = 0;
function toast(msg, ms = 3200) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); }
  t.innerHTML = `${icon('info')}<span>${esc(msg)}</span>`;
  t.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.style.opacity = '0'; }, ms);
}

function topBar(mid = '') {
  return `<div class="top"><div class="brand"><div class="logo">${icon('bubble')}</div>meet'</div>
    <div class="mid">${mid}</div>
    <div class="right">${isLocalMode() ? '<span class="modetag" title="firebase-config.js に設定値が入るまでは、同じ PC の同じ Chrome のタブどうしだけがつながります">試験モード</span>' : ''}</div></div>`;
}

// 口の反応（0〜100。右ほど敏感）。この端末の、この人だけの設定。MOUTH_DEFAULT が今までどおり
const MOUTH_DEFAULT = 80;
function savedMouth() {
  try { const r = localStorage.getItem('ck-mouth'); const v = Number(r); return r != null && r !== '' && isFinite(v) ? Math.min(100, Math.max(0, v)) : MOUTH_DEFAULT; } catch (e) { return MOUTH_DEFAULT; }
}
// 瞬きの反応（0〜100。右ほど敏感）。この端末の、この人だけの設定。既定は前より少し鈍い 40
const BLINK_DEFAULT = 40;
function savedBlink() {
  try { const r = localStorage.getItem('ck-blink'); const v = Number(r); return r != null && r !== '' && isFinite(v) ? Math.min(100, Math.max(0, v)) : BLINK_DEFAULT; } catch (e) { return BLINK_DEFAULT; }
}
function setBlink(v, keep) {
  S.blink = v;
  S.anim.setBlinkSens(v);
  if (keep) setPref('ck-blink', v);
}
// 0（鈍い）で +24dB、80 で 0dB、100（敏感）で -6dB
function setMouth(v, keep) {
  S.mouth = v;
  S.anim.setMouthGate((MOUTH_DEFAULT - v) * 0.3);
  if (keep) setPref('ck-mouth', v);
}

onPrefFail(() => toast('この端末では、名前や音量などの設定を保存できません。次に開いた時は、もう一度選んでください。', 6000));
function rememberName(n) { setPref('ck-name', n); }
function savedName() { try { return localStorage.getItem('ck-name') || ''; } catch (e) { return ''; } }
// 招待の URL の期限（部屋を片付ける決まりは room.js の cleanupOldRooms）
const URL_DAYS = '部屋を作ってから24時間使えます', URL_KEEP = '会議に人がいる間は、その後も使えます';
function roomUrl(id) { const u = new URL(location.href); u.search = `?room=${id}`; u.hash = ''; return u.href; }

// ---------- 1 入口 ----------
function showCreate(done) {
  S.screen = 'entry';
  app.innerHTML = topBar() + `
  <div class="entry"><div class="col"><div class="tag"><i></i>部屋を作る人</div>
    <form class="card" id="f-create" autocomplete="off">
      <h1>会議をはじめる</h1>
      <div class="lead">名前を入れて部屋を作ると、招待用の URL ができます。<br>URL を送れば、最大${MAX_MEMBERS}人まで入れます。</div>
      <label class="lbl" for="in-name">あなたの名前</label>
      <input class="input" id="in-name" maxlength="${NAME_MAX}" value="${esc(S.name || savedName())}" ${done ? 'disabled' : ''}>
      <label class="lbl" for="in-show" style="margin-top:14px">番組名（なくてもかまいません）</label>
      <input class="input" id="in-show" maxlength="${SHOW_MAX}" placeholder="${SHOW_DEFAULT}" value="${esc(S.showInit || '')}" ${done ? 'disabled' : ''}>
      <div style="margin-top:14px">${done
        ? `<div class="btn done full">${icon('check')}部屋を作りました</div>`
        : `<button class="btn full" type="submit" id="b-create">部屋を作る</button>`}</div>
      <div class="err" id="err" hidden></div>
      ${done ? `
      <div class="step"><span class="n">${icon('check')}</span>この URL を参加する人に送ってください</div>
      <div class="url"><div class="input">${icon('link')}<span>${esc(roomUrl(S.roomId).replace(/^https?:\/\//, ''))}</span></div>
        <button type="button" class="btn" id="b-copy">${icon('copy')}URL をコピー</button></div>
      <div class="url-lim">この URL は、${URL_DAYS}。<br>${URL_KEEP}。</div>
      <div class="copied" id="copied" hidden>${icon('check')}コピーしました</div>
      <div class="spacer"></div>
      <button type="button" class="btn pri full" id="b-go" style="margin-top:28px">入る${icon('arrow')}</button>` : ''}
    </form></div></div>`;
  if (!done) {
    $('#in-name').focus();
    $('#f-create').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = $('#in-name').value.trim();
      if (!name) return showErr('名前を入れてください');
      const btn = $('#b-create');
      btn.disabled = true; btn.textContent = 'つないでいます';
      $('#err').hidden = true;
      try {
        S.name = name; rememberName(name);
        S.showInit = $('#in-show').value.trim();
        S.roomId = await withTimeout(createRoom(S.db, name, S.showInit || SHOW_DEFAULT));
        S.hostName = name;
        try { sessionStorage.setItem('ck-made', JSON.stringify({ room: S.roomId, show: S.showInit })); } catch (e) { /* なし */ }
        history.replaceState(null, '', roomUrl(S.roomId));
        showCreate(true);
      } catch (e) {
        console.warn(e);
        btn.disabled = false; btn.textContent = '部屋を作る';
        showErr('部屋を作れませんでした。通信の具合を確かめて、もう一度押してください。');
      }
    });
  } else {
    $('#b-copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(roomUrl(S.roomId)); $('#copied').hidden = false; } catch (e) { toast('コピーできませんでした。URL を選んでコピーしてください。'); }
    });
    $('#b-go').addEventListener('click', () => goPrep());
  }
}

function showErr(msg) { const e = $('#err'); if (e) { e.textContent = msg; e.hidden = false; } }

// ---- 読み込み直した時に、前の自分を名簿から片付ける ----
// このタブで会議に入っている人を覚え、入っているあいだは鍵（Web Locks）を持つ。
// 次に開いた時、鍵が空いていれば前の自分はもういないので消す（タブを複製しただけなら、鍵がふさがっているので消さない）
let freeMe = null;
function holdMe() {
  try { sessionStorage.setItem('ck-me', JSON.stringify({ room: S.roomId, id: S.myId })); } catch (e) { /* なし */ }
  if (navigator.locks) navigator.locks.request(`ck-member-${S.myId}`, () => new Promise((r) => { freeMe = r; })).catch(() => {});
}
function releaseMe() {
  try { sessionStorage.removeItem('ck-me'); } catch (e) { /* なし */ }
  if (freeMe) freeMe();
  freeMe = null;
}
// ms まで待つ。前の自分がまだ残っていれば true
async function clearOldMe(ms) {
  let old = null;
  try { old = JSON.parse(sessionStorage.getItem('ck-me') || 'null'); } catch (e) { /* なし */ }
  if (!old || old.room !== S.roomId || !navigator.locks) return false;
  for (const end = performance.now() + ms; performance.now() < end;) {   // 前のページの後始末を待つ
    const gone = await navigator.locks.request(`ck-member-${old.id}`, { ifAvailable: true }, (lock) => !!lock);
    if (gone) { await removeMember(S.db, S.roomId, old.id); releaseMe(); return false; }
    await new Promise((r) => setTimeout(r, 250));
  }
  return true;
}
// 前の自分を片付けてから、部屋の様子を読む。急に落ちたタブは、鍵が空くまで5秒ほどかかる事がある。
// 前の自分が残っているために満員なら、もう8秒まで待つ
async function lookRoom() {
  const clear = (ms) => clearOldMe(ms).catch((e) => { console.warn(e); return false; });
  const left = await clear(1500);
  const info = await roomInfo(S.db, S.roomId);
  if (!info.full || !left) return info;
  await clear(8000);
  return roomInfo(S.db, S.roomId);
}

async function showInvite() {
  S.screen = 'entry';
  app.innerHTML = topBar() + '<div class="entry"><div class="lead">つないでいます</div></div>';
  let info;
  try { info = await withTimeout(lookRoom()); } catch (e) { info = { exists: false, error: true }; }
  if (!info.exists || info.full) {
    const title = info.error ? '部屋の様子を読めませんでした' : info.full ? 'この部屋は満員です' : 'この部屋は見つかりません';
    const lead = info.error ? '通信の具合を確かめて、ページを読み込み直してください。'
      : info.full ? `1つの部屋に入れるのは${MAX_MEMBERS}人までです。だれかが出るのを待つか、新しい部屋を作ってください。`
        : 'URL がまちがっているか、会議が終わって部屋が消えています。';
    app.innerHTML = topBar() + `<div class="entry"><div class="col"><div class="card" style="min-height:0">
      <h1>${title}</h1><div class="lead">${lead}</div>
      <a class="btn pri full" href="${esc(location.pathname)}">新しい部屋を作る${icon('arrow')}</a></div></div></div>`;
    return;
  }
  S.hostName = info.hostName;
  // このタブで作った部屋なら（読み込み直した時など）、作った人の画面を出す
  let made = null;
  try { made = JSON.parse(sessionStorage.getItem('ck-made') || 'null'); } catch (e) { /* なし */ }
  if (made && made.room === S.roomId) {
    S.name = info.hostName;
    S.showInit = made.show;
    showCreate(true);
    return;
  }
  const host = esc(info.hostName || '');
  app.innerHTML = topBar() + `
  <div class="entry"><div class="col"><div class="tag"><i></i>URL を開いて来た人</div>
    <form class="card" id="f-join" autocomplete="off">
      <h1>${host}さんの部屋に入る</h1>
      <div class="lead">招待されています。名前を入れて、入る準備をしましょう。</div>
      <div class="host"><div class="av">${icon('user')}</div><div><div class="t1">部屋をつくった人</div><div class="t2">${host}</div></div><div class="ppl">いま ${info.count}人</div></div>
      <label class="lbl" for="in-name">あなたの名前</label>
      <input class="input" id="in-name" maxlength="${NAME_MAX}" value="${esc(savedName())}">
      <div class="err" id="err" hidden></div>
      <div class="spacer"></div>
      <button class="btn pri full btn-wrap" type="submit" style="margin-top:28px">${host}さんの部屋に入る${icon('arrow')}</button>
      <div class="hint">次の画面で、会議で使うキャラを選びます</div>
    </form></div></div>`;
  $('#in-name').focus();
  $('#f-join').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const name = $('#in-name').value.trim();
    if (!name) return showErr('名前を入れてください');
    S.name = name; rememberName(name);
    goPrep();
  });
}

// ---------- 2 キャラ選び ----------
const METER_H = [5, 8, 12, 16, 20, 24, 26, 22, 18, 14, 10, 7, 5, 4, 3, 3, 2, 2, 2, 2];
let preview = null;
let heardAt = 0;

function charCard(c, sel) {
  return `<button type="button" class="ch ${sel ? 'sel' : ''}" data-ch="${c.id}" aria-pressed="${sel}">
    <div class="pic"><img src="characters/${c.id}/card.jpg" alt="${esc(c.name)}"><span class="use" hidden>使用中</span></div>
    <div class="nm">${esc(c.name)}<span class="ck">${icon('check')}</span></div></button>`;
}

// ほかの人が使っているキャラに「使用中」と出す（選ぶ事はできる）。入る前は部屋の名簿を見張り、入った後は onMembers が呼ぶ
let unwatchUsed = null;
function paintUsed(members) {
  const used = new Set(Object.keys(members).filter((id) => id !== S.myId).map((id) => members[id].char));
  $$('.ch[data-ch]').forEach((b) => { $('.use', b).hidden = !used.has(b.dataset.ch); });
}
function watchUsed() {
  if (!unwatchUsed) unwatchUsed = S.db.onValue(`rooms/${S.roomId}/members`, (v) => { if (S.screen === 'prep') paintUsed(v || {}); });
}

// 選んだキャラを、この端末に覚える
function savedChar() { const id = getPref('ck-char', ''); return charOf(id).id === id ? id : S.char; }
async function setChar(id) {
  S.char = id;
  setPref('ck-char', id);
  S.voice = cleanVoice(S.defaults[id]);
  if (S.media) S.media.applyVoice(S.voice);
  if (S.room) S.room.updateMe({ char: id });
  S.myArt = null;
  try { const art = await loadArt(id); if (S.char === id) { S.myArt = art; S.anim.setArt(art); } } catch (e) { console.warn(e); }
}

// 使っているキャラの絵で、読めなかった物を5秒おきに読み直す
setInterval(() => {
  if (S.screen !== 'prep' && S.screen !== 'meet') return;
  if (!S.myArt || S.myArt.missing) {
    const id = S.char;
    loadArt(id).then((art) => { if (S.char === id) { S.myArt = art; S.anim.setArt(art); } }).catch(() => {});
  }
  if (S.screen !== 'meet') return;
  new Set(Object.keys(S.members).map((id) => S.members[id].char)).forEach((ch) => {
    const a = S.arts[ch];
    if (!a || a.missing) loadArt(ch).then((art) => { S.arts[ch] = art; }).catch(() => {});
  });
}, 5000);

async function goPrep() {
  S.screen = 'prep';
  const host = esc(S.hostName || S.name);
  app.innerHTML = topBar(`${host}さんの部屋<span class="dot"></span><span class="s">入る準備</span>`) + `
  <div class="prep">
    <div class="left">
      <h1>会議で使うキャラを選ぶ</h1>
      <div class="lead">選んだキャラの絵と声で参加します。会議の途中でも替えられます。</div>
      <div class="err err-top" id="err-mic" role="alert" hidden></div>
      <div class="grid" id="grid">${CHARS.map((c) => charCard(c, c.id === S.char)).join('')}</div>
    </div>
    <div class="card right">
      <div class="stagepv"><canvas id="pv" width="1280" height="720"></canvas></div>
      <div class="who"><b id="pv-name">${esc(charOf(S.char).name)}</b></div>
      <div class="desc" id="pv-desc">マイクに向かって話すと、この絵の口が動きます。</div>
      <div class="vbtns"><button type="button" class="btn" id="b-voice">${icon('sliders')}声を調整</button>
        <button type="button" class="btn" id="b-try" disabled>${icon('play')}試しに聞く</button></div>
      <div class="row">${icon('mic')}<span>マイクの入力レベル</span><span class="r no" id="heard">準備しています</span></div>
      <div class="meter" id="meter">${METER_H.map((h) => `<i style="height:${30 + h * 2.6}%"></i>`).join('')}</div>
      <div class="note">字幕を作るため、話した声（加工する前の声）は Chrome の音声認識で Google に送られます。</div>
      <div class="spacer"></div>
      <div class="err" id="err" hidden></div>
      <button type="button" class="btn pri full" id="b-join" disabled>この声で入る${icon('arrow')}</button>
    </div>
  </div>`;
  preview = $('#pv').getContext('2d');
  watchUsed();
  setChar(S.char);   // 絵は待たない（届かなくても、ほかのキャラを選ぶ・マイクの準備・入るが進むように）
  $('#grid').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-ch]');
    if (!b) return;
    $$('#grid .ch').forEach((x) => { x.classList.toggle('sel', x === b); x.setAttribute('aria-pressed', x === b); });
    $('#pv-name').textContent = charOf(b.dataset.ch).name;
    if (b.dataset.ch !== S.char) setChar(b.dataset.ch);   // 今と同じキャラなら、調整した声をそのままにする
  });
  $('#b-voice').addEventListener('click', () => openVoiceDialog(false));
  $('#b-try').addEventListener('click', () => {
    if (!S.media) return;
    S.media.setMonitor(!S.media.monitorOn);
    paintTry();
    if (S.media.monitorOn) toast('ヘッドホンで聞いてください。スピーカーだと音が回ります');
  });
  $('#b-join').addEventListener('click', () => joinMeeting());

  if (!S.media) {
    const m = new LocalMedia();
    try {
      await m.open();
      S.media = m;
      m.applyVoice(S.voice);
    } catch (e) {
      console.warn(e);
      S.micErr = true;
      const box = $('#err-mic');
      box.hidden = false;
      box.textContent = 'マイクを使えません。アドレスバーの左の印から、このページにマイクを許可して、読み込み直してください。';
      $('#heard').textContent = 'マイクを使えません';
      paintMon();
      return;
    }
    paintMon();
    if (m.hasCamera) {
      // 読み取りを始められない時・20秒たっても始まらない時は、説明を替える（あとから始まれば、元の説明に戻す）
      const late = setTimeout(() => paintPvDesc(false), 20000);
      initFace().then((ok) => { clearTimeout(late); paintPvDesc(ok); });
    }
  }
  paintPvDesc(faceOk);
  paintTry();
  $('#b-join').disabled = false;
}

// キャラ選びの「試しに聞く」。マイクが使えるあいだだけ押せる
function paintTry() {
  const b = $('#b-try');
  if (!b) return;
  b.disabled = !S.media;
  b.innerHTML = S.media && S.media.monitorOn ? `${icon('stop')}止める` : `${icon('play')}試しに聞く`;
}

// 顔の読み取りの説明。ok: 読み取りを始められるか
let faceOk = true;
function paintPvDesc(ok) {
  faceOk = ok;
  const el = $('#pv-desc');
  if (!el || !S.media) return;
  el.textContent = 'マイクに向かって話すと、この絵の口が動きます。' + (S.media.hasCamera && ok
    ? 'カメラで顔の向きと瞬きを読み取ります（カメラの映像はどこにも送りません）。'
    : `${S.media.hasCamera ? '顔の読み取りを始められない' : 'カメラが使えない'}ため、瞬きは自動、顔の向きは正面になります。`);
}

function drawPrep(now) {
  if (!preview) return;
  const g = preview;
  g.clearRect(0, 0, 1280, 720);
  if (S.myArt) A.drawPose(g, S.myArt, S.myState, 0, 0, 1280, 720);
  const db = 20 * Math.log10(S.lastRms + 1e-9);
  const lit = Math.max(0, Math.min(20, Math.round((db + 60) / 2.5)));
  const bars = $$('#meter i');
  bars.forEach((b, i) => b.classList.toggle('on', i < lit));
  if (db > -45) heardAt = now;
  const heard = $('#heard');
  if (heard && S.media) {
    const ok = now - heardAt < 2500;
    heard.textContent = ok ? '声が届いています' : S.media.inGainV ? '声が届いていません' : 'マイクの音量が0%です';
    heard.classList.toggle('no', !ok);
  }
}

// ---------- 声の調整・キャラを替える（ダイアログ） ----------
let dlgClose = null;
function openDialog(html, onClose, wide) {
  closeDialog();
  layer.innerHTML = `<div class="scrim" id="scrim"><div class="dlg ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  const scrim = $('#scrim');
  const close = () => { closeDialog(); };
  scrim.addEventListener('mousedown', (ev) => { if (ev.target === scrim) close(); });
  const x = $('.dlg .x', layer);
  if (x) x.addEventListener('click', close);
  dlgClose = onClose || null;
  return scrim;
}
function closeDialog() {
  if (!layer.innerHTML) return;
  layer.innerHTML = '';
  const f = dlgClose; dlgClose = null;
  if (f) f();
}
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !ev.isComposing && layer.innerHTML) closeDialog(); });

const MON_NOTE = '試しに聞くときは、ヘッドホンをつけてください。<br>スピーカーだと音が回って、ピーッと鳴ることがあります。';
// 「試しに聞く」は、マイクが使えるあいだだけ押せる
function paintMon() {
  const b = $('#b-mon'), t = $('#mon-note');
  if (!b) return;
  b.disabled = !S.media;
  t.innerHTML = S.media ? MON_NOTE : S.micErr ? 'マイクを使えないため、試しに聞けません。' : 'マイクを準備しています。';
}
function openVoiceDialog(withGrid) {
  let monitor = !!(S.media && S.media.monitorOn);   // 「音の設定」の「自分の声を聞く」や、キャラ選びの「試しに聞く」がオンなら、聞こえている状態から始める
  const keep = monitor;
  const monLabel = () => (monitor ? `${icon('stop')}止める` : `${icon('play')}試しに聞く`);
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2>${withGrid ? 'キャラを替える' : '声を調整'}</h2>
    <div class="lead">${withGrid ? '選んだキャラの絵と声に替わります。' : ''}声の調整は保存されません。次の会議では初めの声に戻ります。</div>
    ${withGrid ? `<div class="swapgrid" id="swapgrid">${CHARS.map((c) => charCard(c, c.id === S.char)).join('')}</div>` : ''}
    <div id="ve"></div>
    <div class="acts" style="margin-top:22px">
      <div class="l" id="mon-note"></div>
      <button type="button" class="btn ghost" id="b-reset">初めの声に戻す</button>
      <button type="button" class="btn" id="b-mon">${monLabel()}</button>
      <button type="button" class="btn pri" id="b-ok" style="width:120px">閉じる</button>
    </div>`, () => { if (S.media) S.media.setMonitor(keep && monitor); paintTry(); }, true);   // 窓の中で始めた分だけ止める
  const ed = voiceEditor($('#ve', scrim), S.voice, (v) => { S.voice = v; if (S.media) S.media.applyVoice(v); });
  paintMon();
  $('#b-ok', scrim).addEventListener('click', () => closeDialog());
  $('#b-reset', scrim).addEventListener('click', () => {
    S.voice = cleanVoice(S.defaults[S.char]);
    ed.set(S.voice);
    if (S.media) S.media.applyVoice(S.voice);
  });
  $('#b-mon', scrim).addEventListener('click', (ev) => {
    if (!S.media) return;
    monitor = !monitor;
    S.media.setMonitor(monitor);
    ev.currentTarget.innerHTML = monLabel();
  });
  if (withGrid) {
    paintUsed(S.members);
    $('#swapgrid', scrim).addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-ch]');
      if (!b || b.dataset.ch === S.char) return;   // 今と同じキャラなら、調整した声をそのままにする
      $$('#swapgrid .ch').forEach((x) => { x.classList.toggle('sel', x === b); x.setAttribute('aria-pressed', x === b); });
      setChar(b.dataset.ch);
      ed.set(S.voice);
    });
  }
}

// ---------- 3 会議 ----------
// 保存された最新の声を読み直す。声を調整していない人は、その声に替える（読めない・遅い時は、開いた時の声のまま）
async function freshVoice() {
  let v;
  try { v = await withTimeout(S.db.get('defaults/v'), 5000); } catch (e) { console.warn(e); return; }
  const asIs = JSON.stringify(S.voice) === JSON.stringify(cleanVoice(S.defaults[S.char]));
  S.defaults = cleanDefaults(v);
  if (!asIs) return;
  S.voice = cleanVoice(S.defaults[S.char]);
  if (S.media) S.media.applyVoice(S.voice);
}

let joinTry = 0;
async function joinMeeting() {
  const btn = $('#b-join'), label = btn.innerHTML, mine = ++joinTry;
  btn.disabled = true; btn.textContent = 'つないでいます';
  $('#err').hidden = true;
  const voiceReady = freshVoice();
  const room = new Room(S.db, S.roomId, S.myId);
  let res;
  S.joinedAt = roomNow();
  try {
    const joining = room.join(meRow());
    // 待つのをやめたあとで入れていたら、名簿から消す（もう一度押して、入り直していなければ）
    joining.then((r) => { if (r === 'ok' && res === 'error' && joinTry === mine) room.leave(); }).catch(() => {});
    res = await withTimeout(joining);
  } catch (e) {
    console.warn(e);
    res = 'error';
  }
  if (res !== 'ok') {
    btn.disabled = false; btn.innerHTML = label;
    showErr(res === 'full' ? `この部屋は満員です（${MAX_MEMBERS}人まで）。` : res === 'missing' ? 'この部屋は見つかりません。会議が終わって部屋が消えたかもしれません。' : '部屋に入れませんでした。通信の具合を確かめて、もう一度押してください。');
    return;
  }
  await voiceReady;
  S.media.setMonitor(false);   // キャラ選びで「試しに聞く」のまま入ったら、止める
  S.room = room;
  if (unwatchUsed) { unwatchUsed(); unwatchUsed = null; }
  holdMe();
  S.meetStart = S.joinedAt;
  S.mesh = new Mesh(S.myId, (to, msg) => room.sendSignal(to, msg), {
    onData: onPeerData,
    onTrack: onPeerTrack,
    onOpen: (id) => { S.mesh.sendTo(id, { t: 'hi' }, true); },
    onState: (id, st) => { const r = S.remote.get(id); if (r) r.conn = st; },
    onTrouble: paintLink
  });
  S.mesh.setAudio(S.media.outTrack);
  room.onSignal((from, msg) => S.mesh.handleSignal(from, msg));
  room.onMembers(onMembers);
  let gotState;
  const firstState = new Promise((r) => { gotState = r; });
  room.onState((st) => { S.state = st; S.stateIn = true; gotState(); onStateChange(); });
  room.onFail = onStateFail;
  room.onSlow = () => toast('通信が止まっています。つながると、ほかの人にも反映されます。', 8000);
  S.arts = {};
  loadAllArts().then((arr) => arr.forEach((a, i) => { if (a) S.arts[CHARS[i].id] = a; }));
  // 字の形と、部屋の状態（会議の始まりなど）は3秒まで待つ。字の形が遅れて届いたら、書き換える場所の大きさを合わせ直す
  const fonts = Promise.all(['800 50px', '700 18px'].map((f) => document.fonts.load(`${f} "M PLUS Rounded 1c"`))).catch(() => {});
  await Promise.race([Promise.all([fonts, firstState]), new Promise((r) => setTimeout(r, 3000))]);
  fonts.then(paintEditHits);
  showMeeting();
  placeMeIfNeeded();
  startCaptions();
  warnSilent();
  guardBack();
  window.addEventListener('pagehide', () => { if (S.room) S.room.leave(); });
}

// 覚えた音量が0%のまま入った時は、その事を知らせる（音量は変えない）
function warnSilent() {
  const zero = [!S.media.inGainV && 'マイクの音量', !remoteVol() && '相手の声の音量'].filter(Boolean);
  if (zero.length) toast(`${zero.join('と')}が0%です。「音の設定」で上げられます。`, 8000);
}

// 会議の始まりからの時間。始まりも今も、サーバの時計で見る（だれが抜けても・端末の時計がずれていても変わらない）
function roomNow() { return Date.now() + S.clockOff; }
function elapsedMs() { return Math.max(0, roomNow() - (Number(S.state.startedAt) || S.meetStart)); }
// 画面に出す字。会議の始まりが届くまでは空（自分が入った時から数えた、違う時間を出さないように）
function elapsedText() { return S.stateIn ? mmss(elapsedMs()) : ''; }
async function syncClock() { try { S.clockOff = (await S.db.now()) - Date.now(); } catch (e) { /* 端末の時計のまま */ } }
setInterval(() => { if (S.screen === 'meet') syncClock(); }, 10000);

function meRow() { return Object.assign({ name: S.name, char: S.char, joinedAt: S.joinedAt }, S.rec ? { rec: S.rec.kind } : {}); }
// 名簿から自分が消えていたら（通信が切れて、サーバが抜けた人として片付けた）、同じ人として入り直す。
// つながりは、相手が閉じたことに mesh が気づいて、つなぎ直す
let rejoining = false;
async function rejoin() {
  if (rejoining) return;
  rejoining = true;
  const room = S.room;
  let res = '';
  for (const wait of [0, 3000, 10000]) {
    await new Promise((r) => setTimeout(r, wait));
    if (S.room !== room) break;
    try { res = await room.join(meRow(), true); } catch (e) { console.warn(e); res = 'error'; }
    if (res !== 'error') break;
  }
  rejoining = false;
  if (S.room !== room) {   // 待つ間に退室していたら、入り直した分を消す
    if (res === 'ok') room.leave();
    return;
  }
  S.lost = res !== 'ok';
  paintLink([]);
  if (S.lost) return;
  toast('通信が切れていましたが、会議に戻りました');
  showShareAgain();
}
// 共有しているのに、部屋では共有なしになっていたら（通信が切れた間に、ほかの人が消した）、書き直す
function showShareAgain() {
  if (S.share && !S.state.sharer) S.room.setState(Object.assign({ sharer: S.myId, shareSound: S.share.stream.getAudioTracks().length > 0 }, shareLayoutPatch()), true);
}

function onMembers(m) {
  if (!S.room) return;   // 退室したあとに届いた分
  S.members = m;
  if (!m[S.myId]) rejoin();
  const ids = Object.keys(m);
  if (S.mesh) S.mesh.sync(ids);
  ids.forEach((id) => {
    if (id === S.myId) return;
    if (!S.remote.has(id)) S.remote.set(id, { st: { mouth: 0, eyesShut: false, roll: 0, yaw: 0, pitch: 0 }, mic: true, lv: 0, at: 0, talkAt: 0 });
  });
  Array.from(S.remote.keys()).forEach((id) => {
    if (m[id]) return;
    const r = S.remote.get(id);
    if (r.audio) { r.audio.srcObject = null; r.audio.remove(); }
    if (r.recSrc) { try { r.recSrc.disconnect(); } catch (e) { /* なし */ } }
    S.remote.delete(id);
  });
  const starts = ids.map((id) => m[id] && m[id].joinedAt).filter(Boolean);
  if (starts.length) S.meetStart = Math.min(...starts);
  // 画面共有していた人がいなくなったら、共有の印を消す
  if (S.state.sharer && !m[S.state.sharer]) S.room.clearShare(S.state.sharer, shareRestorePatch);
  // BGM を流していた人がいなくなったら、BGM を終える
  if (S.state.bgm && !m[S.state.bgm.owner]) S.room.setState({ bgm: null }, true);
  paintUsed(m);
  paintBgm();
  paintOthersRec();
  paintBarInfo();
  paintPeople();
  placeMeIfNeeded();
}

// つながっていない相手がいるあいだ、舞台の上に知らせる（録画には映らない）
function paintLink(ids) {
  const el = $('#linkpill');
  if (!el) return;
  if (S.lost) {
    el.hidden = false;
    el.textContent = '通信が切れて、会議から外れました。入り直してください。';
    return;
  }
  const names = ids.filter((id) => S.members[id]).map((id) => `${personName(id)}さん`);
  el.hidden = !names.length;
  if (names.length) el.textContent = `${names.join('・')}とつながっていません。つなぎ直しています。続くときは、入り直してください。`;
}

function onStateChange() {
  const st = S.state;
  if (S.share && st.sharer === S.myId) S.share.seen = true;
  else if (S.share && S.share.seen && st.sharer) shareTaken(st.sharer);   // 自分の分がまだ届いていないあいだは待つ
  if (takeOver && !otherSharer()) takeOver(true);
  paintShareDialog();
  syncBgm();
  paintShare();
  paintBar();
  paintEditHits();
  paintPeople();
  paintPersonSheet();
  if (!posMap()[S.myId]) autoPlaced = false;   // 自分の置き場所が消えたら（並べ直す・画面共有のあと）、また空き場所に置けるように
  placeMeIfNeeded();
}

// 部屋に書けなかった時: 知らせて、画面を部屋の実際の状態に合わせる
async function onStateFail(patch) {
  const names = { topic: 'お題', show: '番組名', sharer: '画面共有', bgm: 'BGM ' };
  const k = Object.keys(names).find((x) => x in patch);
  toast(`${k ? names[k] : '並びと大きさ'}を反映できませんでした。通信の具合を確かめて、もう一度お試しください。`, 8000);
  const room = S.room, st = await room.getState().catch(() => undefined);
  if (st === undefined || S.room !== room) return;
  S.state = st || {};
  onStateChange();
}
// 共有・BGM の印が、もういない人の物か、自分の物で終わっているのに残っていたら（会議に入った時・消す書き込みが失敗した時）、片付ける
function tidyRoom() {
  if (S.screen !== 'meet' || !S.room || !S.members[S.myId]) return;
  const st = S.state;
  const gone = (id, on) => !S.members[id] || (id === S.myId && !on);
  if (st.sharer && gone(st.sharer, S.share)) S.room.clearShare(st.sharer, shareRestorePatch);
  if (S.share && S.share.seen) showShareAgain();   // 始めた時の書き込みが届くまでは待つ
  if (st.bgm && gone(st.bgm.owner, S.bgm)) S.room.setState({ bgm: null }, true);
  markRec();
  placeMeIfNeeded();
}
setInterval(tidyRoom, 2000);
// 入っている事を BEAT おきに知らせ、急に落ちた人（ページが落ちた・端末の電源が切れたなど）を名簿から外す。
// 部屋の知らせが止まっていても、直につながって動きが届いている人は外さない
let pulseAt = 0;
function pulse() {
  const now = performance.now();
  if (S.screen !== 'meet' || !S.room || now - pulseAt < BEAT) return;
  pulseAt = now;
  S.room.beat();
  S.room.silent(S.members, roomNow()).forEach((id) => {
    const r = S.remote.get(id);
    if (S.members[id] && !(r && r.at && now - r.at < GONE)) S.room.drop(id);
  });
}
setInterval(pulse, 1000);

// 相手ごとに、受ける弾幕は1秒に DM_RATE 件まで。越えた分は捨てる
const DM_RATE = 20;
function dmPass(r, now) {
  r.dms = (r.dms || []).filter((t) => now - t < 1000);
  if (r.dms.length >= DM_RATE) return false;
  r.dms.push(now);
  return true;
}
function onPeerData(id, m) {
  const r = S.remote.get(id);
  if (!r) return;
  const now = performance.now();
  if (m.t === 'f') {
    r.st = { mouth: m.m | 0, eyesShut: !!m.e, roll: +m.r || 0, yaw: +m.y || 0, pitch: +m.p || 0 };
    if (typeof m.c === 'string' && charOf(m.c).id === m.c) r.char = m.c;
    r.mic = m.mic !== false;
    r.lv = +m.lv || 0;
    r.at = now;
    if (r.st.mouth > 0 && r.mic) r.talkAt = now;
  } else if (m.t === 'cap') {
    onCaption(id, String(m.id || ''), String(m.text || '').slice(0, 400), !!m.final);
  } else if (m.t === 'dm') {
    const d = cleanDanmaku(m);
    if (d && dmPass(r, now)) S.danmaku.add(d, colorOf(id));
  } else if (m.t === 'drag' && typeof m.id === 'string') {
    const q = cleanPos({ x: m.x, y: m.y });
    if (q) liveDrags.set(m.id, { x: q.x, y: q.y, on: !!m.on, at: now });
  }
}
// ---- ドラッグの途中を、ほかの人にも（なめらかに動いて見えるように）----
// id → { x, y, on, at }。on: つかんでいる最中。離したあとも、部屋の状態に置き場所が届くまで（3 秒まで）は、その場所に置いておく
const liveDrags = new Map();
let dragSentAt = 0;
function sendDrag(d, on, force) {
  const now = performance.now();
  if (!S.mesh || (!force && now - dragSentAt < 40)) return;   // 25 回/秒まで
  dragSentAt = now;
  S.mesh.broadcast({ t: 'drag', id: d.id, x: +(d.ax / W).toFixed(4), y: +(d.ay / H).toFixed(4), on });
}
function liveModel(now) {
  const out = {};
  const pos = S.state.pos || {};
  liveDrags.forEach((v, id) => {
    const age = now - v.at;
    if (v.on && age < 1500) { out[id] = { x: v.x, y: v.y, on: true }; return; }
    const p = pos[id];
    const arrived = p && Math.abs(p.x - v.x) < 0.003 && Math.abs(p.y - v.y) < 0.003;
    if (!arrived && age < 3000) out[id] = { x: v.x, y: v.y, on: false };
    else liveDrags.delete(id);
  });
  if (drag) out[drag.id] = { x: drag.ax / W, y: drag.ay / H, on: true, local: true };
  return out;
}

function onPeerTrack(id, track, stream) {
  if (!S.media) return;   // 退室したあとに届いた分
  const r = S.remote.get(id) || {};
  if (!S.remote.has(id)) S.remote.set(id, Object.assign(r, { st: { mouth: 0 }, mic: true, lv: 0, at: 0, talkAt: 0 }));
  if (track.kind === 'audio') {
    if (!r.audio) {
      r.audio = document.createElement('audio');
      r.audio.autoplay = true;
      r.audio.hidden = true;
      document.body.appendChild(r.audio);
    }
    r.audio.srcObject = new MediaStream([track]);
    applyRemoteAudio(r.audio);
    r.audio.play().catch(() => toast('音を出すには、画面をクリックしてください'));
    if (r.recSrc) { try { r.recSrc.disconnect(); } catch (e) { /* なし */ } }
    r.recSrc = S.media.addRemote(new MediaStream([track]));
  } else if (track.kind === 'video') {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.autoplay = true;
    v.srcObject = new MediaStream([track]);
    v.play().catch(() => {});
    r.shareVideo = v;
    track.addEventListener('ended', () => { if (r.shareVideo === v) r.shareVideo = null; });
  }
}

// 並び順（部屋の状態の order に、まだ入っていない人を入った順に足す）
function orderedIds() {
  const ids = Object.keys(S.members);
  if (!ids.includes(S.myId)) ids.push(S.myId);
  let ord = S.state.order;
  if (ord && !Array.isArray(ord)) ord = Object.keys(ord).sort((a, b) => a - b).map((k) => ord[k]);
  const out = (ord || []).filter((id) => ids.includes(id));
  ids.filter((id) => !out.includes(id))
    .sort((a, b) => ((S.members[a] && S.members[a].joinedAt) || 0) - ((S.members[b] && S.members[b].joinedAt) || 0))
    .forEach((id) => out.push(id));
  return out;
}

function personName(id) {
  if (id === S.myId) return S.name;
  return (S.members[id] && S.members[id].name) || '';
}

// その人の大きさ。決めていない人は「大」。画面共有中に入った人は、ほかの人と同じ「小」（画面にかぶさらないように）
function sizeOf(id) { return (S.state.sizes || {})[id] || (S.state.sharer ? 'S' : 'L'); }

function buildModel(now, key) {
  const people = orderedIds().map((id) => {
    if (id === S.myId) {
      return {
        id, name: S.name, char: S.char, color: charOf(S.char).bg, art: S.myArt || S.arts[S.char], st: S.myState,
        mic: S.media.micOn, talking: S.media.micOn && now - S.myTalkAt < 350, lv: S.lastRms, size: sizeOf(id)
      };
    }
    const r = S.remote.get(id) || { st: {}, mic: true };
    const ch = r.char || (S.members[id] && S.members[id].char) || 'sennin';
    const fresh = now - (r.at || 0) < 2000;
    return {
      id, name: personName(id), char: ch, color: charOf(ch).bg, art: S.arts[ch], st: fresh ? r.st : Object.assign({}, r.st, { mouth: 0 }),
      mic: r.mic !== false, talking: fresh && r.mic !== false && now - (r.talkAt || 0) < 350, lv: r.lv || 0, size: sizeOf(id)
    };
  });
  // 話す人を大きく: いま話している人に、少し間をおいて切り替える
  const talking = people.filter((p) => p.talking);
  const cur = people.find((p) => p.id === S.speakerId);
  if (!cur) S.speakerId = (talking[0] || people[0] || {}).id || '';
  else if (!cur.talking && talking.length) {
    if (!S.speakerQuietAt) S.speakerQuietAt = now;
    if (now - S.speakerQuietAt > 900) { S.speakerId = talking.sort((a, b) => b.lv - a.lv)[0].id; S.speakerQuietAt = 0; }
  } else S.speakerQuietAt = 0;

  let share = null;
  const sharer = S.state.sharer;
  if (sharer) {
    const video = sharer === S.myId ? (S.share && S.share.video) : (S.remote.get(sharer) || {}).shareVideo;
    if (video) share = { video, ownerName: personName(sharer) };
  }
  // 字幕: 人ごとに、その人のキャラの頭の上に出す（いちばん新しい発言。確定してから 4 秒、途中なら 9 秒で消える）
  const caps = {};
  S.caps.forEach((c, who) => {
    const age = now - c.at;
    const life = c.final ? 4000 : 9000;
    if (age < life) caps[who] = { text: c.text, color: c.color, alpha: Math.min(1, (life - age) / 500) };
    else S.caps.delete(who);
  });
  return {
    key, people, share, speakerId: S.speakerId,
    topic: S.state.topic || '', show: S.state.show || SHOW_DEFAULT, caps, captionsOn: S.captionsOn, live: liveModel(now),
    pos: shownPos(), z: S.state.z || {}, danmaku: S.danmaku
  };
}

// ---- 会議の画面 ----
let stageCtx = null, fitK = 1, hover = null, drag = null, dragStart = null, tapId = null;

function ctl(id, ic, label, cls = '') {
  return `<button type="button" class="ctl ${cls}" id="${id}"><span class="b">${ic}</span><span>${label}</span></button>`;
}

function showMeeting() {
  S.screen = 'meet';
  document.body.classList.add('meeting');
  document.documentElement.classList.add('meeting');
  app.innerHTML = `<div class="meet">
    <div class="stagebox" id="stagebox"><div class="stagewrap" id="stagewrap">
      <canvas id="stage" width="${W}" height="${H}"></canvas>
      <div class="overlay" id="overlay">
        <div id="edits"></div>
        <div class="hov" id="hov" hidden><span class="gp" id="grip" title="ドラッグして動かす">${GRIP_SVG}</span>
          <div class="seg" id="seg">${['L', 'M', 'S'].map((z) => `<button type="button" data-size="${z}">${SIZE_LABEL[z]}</button>`).join('')}</div>
          <button type="button" class="rs" id="b-reset-pos" data-reset hidden>並べ直す</button></div>
        <div class="toast2" id="dragtoast" hidden>${icon('info')}置き場所は全員に反映されます</div>
        <div class="frame"></div>
      </div>
    </div><div class="linkpill" id="linkpill" role="status" hidden></div></div>
    <div class="dm" id="dm" role="group" aria-label="弾幕" hidden>
      <div class="dm-row"><input class="input" id="dm-in" maxlength="${DM_MAX}" placeholder="流す字" aria-label="流す字" autocomplete="off" enterkeyhint="send">
        <button type="button" class="btn pri" id="dm-go">送る</button></div>
      <button type="button" class="btn" id="dm-fold"></button>
      <div class="dm-row">${DM_PRESETS.map((t) => `<button type="button" class="btn" data-dt="${esc(t)}">${esc(t)}</button>`).join('')}</div>
      <div class="dm-row dm-how"><span id="dm-how">出し方</span><div class="dm-kinds" role="group" aria-labelledby="dm-how">${DM_KINDS.map((k) => `<button type="button" data-dk="${k.id}">${k.label}</button>`).join('')}</div></div>
    </div>
    <div class="capbox" id="capbox" hidden></div>
    <div class="people" id="people"></div>
    <div class="bar" id="bar">
      <div class="outnote"><div class="k"><i></i>ここより上が録画される範囲（1920×1080）</div><div>この操作バーは録画に映りません</div></div>
      ${ctl('c-mic', icon('mic'), 'マイク オン', 'on')}
      ${ctl('c-swap', icon('swap'), 'キャラを<wbr>替える')}
      ${CAN_SHARE ? ctl('c-share', icon('share'), '画面<wbr>共有') : ''}
      ${ctl('c-save', icon('save'), '文字起こし<wbr>を保存')}
      ${ctl('c-rec', '<span class="recdot"></span>', '録画')}
      ${ctl('c-echo', icon('echo'), 'エコー')}
      ${ctl('c-bgm', MUSIC_SVG, 'BGM')}
      ${ctl('c-se', SE_SVG, '効果音')}
      ${ctl('c-dm', DM_SVG, '弾幕')}
      ${ctl('c-snd', icon('sliders'), '音の<wbr>設定')}
      ${ctl('c-url', icon('copy'), 'URL を<wbr>コピー')}
      <div class="sep"></div>
      ${ctl('c-leave', icon('leave'), '退室', 'leave')}
      <div class="echotip" id="echotip" role="status" hidden>押している間だけ響きます</div>
      <div class="pills"><div class="recpill" id="othersrec" role="status" hidden><i></i><span></span></div><div class="bgmpill" id="sharepill" hidden></div><div class="bgmpill" id="bgmpill" hidden></div></div>
      <div class="outright" id="outright"><span class="recpill" id="recpill" hidden><i></i><span id="reclbl">録画中</span> <b id="rectime">0:00</b></span>
        <span class="oinfo"><span>${icon('clock')}<b class="elapsed" id="elapsed">${elapsedText()}</b></span><span>${icon('user')}<b id="count">1人</b></span></span></div>
    </div>
  </div>`;
  stageCtx = $('#stage').getContext('2d');
  fitStage();
  window.addEventListener('resize', fitStage);
  $('#c-mic').addEventListener('click', toggleMic);
  $('#c-swap').addEventListener('click', () => openVoiceDialog(true));
  if (CAN_SHARE) $('#c-share').addEventListener('click', () => { if (S.share) stopShare(); else if (!picking) openShareDialog(); });
  $('#c-save').addEventListener('click', () => { const n = saveTranscript(); if (n) toastSaved([n]); else toast('まだ発言がありません'); });
  $('#c-rec').addEventListener('click', () => (S.rec ? stopRec().then((n) => toastSaved(n ? [n] : [])) : openRecDialog()));
  $('#c-bgm').addEventListener('click', openBgmDialog);
  $('#c-se').addEventListener('click', openSeDialog);
  $('#c-snd').addEventListener('click', openSoundDialog);
  $('#c-url').addEventListener('click', copyRoomUrl);
  $('#c-leave').addEventListener('click', askLeave);
  setupEchoButton();
  setupDanmaku();
  setupStagePointer();
  setupPeople();
  dbg('sr', recog ? '動作中' : '-');
  paintBar();
  paintBarInfo();
  paintOthersRec();
  paintShare();
  paintEditHits();
  paintPeople();
}

// 携帯: 今の字幕を、読める大きさで舞台の下に出す（舞台の中の字幕は、縮んで読めないため）。新しい順に2人まで
let capShown = null;
function paintCaps() {
  const el = $('#capbox');
  if (!el) return;
  const now = performance.now();
  const list = phoneMQ.matches && S.captionsOn
    ? Array.from(S.caps).filter(([, c]) => now - c.at < (c.final ? 4000 : 9000)).sort((a, b) => a[1].at - b[1].at).slice(-2) : null;
  const html = !list ? '' : list.length
    ? list.map(([who, c]) => `<div class="cap-r"><b style="border-color:${c.color}">${esc(personName(who))}</b><div class="cap-t"><span>${esc(c.text)}</span></div></div>`).join('')
    : '<div class="cap-none">話すと、ここに字幕が出ます</div>';
  if (html === capShown) return;
  capShown = html;
  el.hidden = !html;
  el.classList.toggle('off', !!list && !list.length);
  el.classList.toggle('two', !!list && list.length > 1);
  el.innerHTML = html;
}

// 仲間を呼ぶための URL をコピーする
async function copyRoomUrl() {
  try {
    await navigator.clipboard.writeText(roomUrl(S.roomId));
    toast(`URL をコピーしました。いっしょに話す人に送ってください。${URL_DAYS}（${URL_KEEP}）。`, 7000);
  } catch (e) { toast(`コピーできませんでした。この URL を送ってください（${URL_DAYS}。${URL_KEEP}）：${roomUrl(S.roomId)}`, 15000); }
}

// 「エコー」ボタン: 押しているあいだだけ、声にディレイ＋リバーブを重ねる（響きは管理画面で決める）
function setupEchoButton() {
  const b = $('#c-echo'), tip = $('#echotip'), bar = $('#bar');
  let held = false, tipTimer = 0;
  // 使い方の説明を、ボタンのすぐ上に出す（マウスを合わせている間と、押してから3秒）
  const showTip = (ms) => {
    clearTimeout(tipTimer);
    tip.hidden = false;
    const r = b.getBoundingClientRect(), q = bar.getBoundingClientRect(), w = tip.offsetWidth;
    tip.style.left = `${Math.min(q.width - w - 8, Math.max(8, r.left - q.left + (r.width - w) / 2))}px`;
    tip.style.bottom = `${q.bottom - r.top + 6}px`;
    if (ms) tipTimer = setTimeout(() => { tip.hidden = true; }, ms);
  };
  b.addEventListener('mouseenter', () => showTip(0));
  b.addEventListener('mouseleave', () => { clearTimeout(tipTimer); tip.hidden = true; });
  const on = (ev) => {
    if (ev.cancelable) ev.preventDefault();   // 長押しで文字が選ばれたり、メニューが出たりしないように
    showTip(ev.type === 'touchstart' ? 3000 : 0);
    if (held || !S.media) return;
    held = true;
    S.media.setHoldEcho(true, S.defaults && S.defaults._echoButton);
    b.classList.add('on');
  };
  const off = () => {
    if (!held) return;
    held = false;
    if (S.media) S.media.setHoldEcho(false);
    b.classList.remove('on');
  };
  b.addEventListener('touchstart', on, { passive: false });
  b.addEventListener('touchend', (ev) => { if (ev.cancelable) ev.preventDefault(); off(); }, { passive: false });
  b.addEventListener('touchcancel', off);
  b.addEventListener('mousedown', (ev) => { if (ev.button === 0) on(ev); });
  window.addEventListener('mouseup', off);
  b.addEventListener('mouseleave', off);
  b.addEventListener('contextmenu', (ev) => ev.preventDefault());
  window.addEventListener('blur', off);
}

function fitStage() {
  const box = $('#stagebox');
  if (!box) return;
  const bw = box.clientWidth, bh = box.clientHeight;
  fitK = Math.min(bw / W, bh / H);
  $('#stagewrap').style.transform = `translate(${(bw - W * fitK) / 2}px, ${(bh - H * fitK) / 2}px) scale(${fitK})`;
}

function setCtl(id, label, cls, ic) {
  const b = $(`#${id}`);
  if (!b) return;
  b.className = `ctl ${cls || ''}`;
  if (b.lastElementChild.innerHTML !== label) b.lastElementChild.innerHTML = label;   // label は決まった字だけ（折り返す場所の <wbr> を含む）
  if (ic) b.firstElementChild.innerHTML = ic;
}
function paintBar() {
  if (S.screen !== 'meet') return;
  const on = S.media.micOn;
  setCtl('c-mic', on ? 'マイク オン' : 'マイク オフ', on ? 'on' : 'off', icon(on ? 'mic' : 'micoff'));
  setCtl('c-share', S.share ? '共有を<wbr>止める' : '画面<wbr>共有', S.share ? 'on' : '');
  setCtl('c-cc', S.captionsOn ? '字幕 オン' : '字幕 オフ', S.captionsOn ? 'on' : '');
  const recWord = S.rec && S.rec.kind === 'audio' ? '録音中' : '録画中';
  setCtl('c-rec', S.rec ? recWord : '録画', S.rec ? 'recon' : '');
  $('#recpill').hidden = !S.rec;
  $('#reclbl').textContent = recWord;
  paintBgm();
}
function paintShare() {
  const el = $('#sharepill');
  if (!el) return;
  el.hidden = !S.state.sharer || S.state.shareSound == null;
  el.textContent = `画面共有：${S.state.shareSound ? '音あり' : '音なし'}`;
}
// 録画中（録音中）の印を、名簿の自分の行に出す・消す（落ちた時や退室した時は、行と一緒に消える）。書けなかった分は tidyRoom が書き直す
function markRec() {
  const me = S.members[S.myId], want = S.rec ? S.rec.kind : null;
  if (S.room && me && (me.rec || null) !== want) S.room.updateMe({ rec: want });
}
// ほかの人が録画している事を知らせる（録画には映らない）
function paintOthersRec() {
  const el = $('#othersrec');
  if (!el) return;
  const who = (audio) => orderedIds().filter((id) => id !== S.myId && S.members[id].rec && (S.members[id].rec === 'audio') === audio).map((id) => `${personName(id)}さん`).join('・');
  const v = who(false), a = who(true);
  const t = [v && `録画中：${v}`, a && `録音中：${a}`].filter(Boolean).join('　');
  el.hidden = !t;
  if (el.lastElementChild.textContent !== t) el.lastElementChild.textContent = t;
}
function paintBarInfo() {
  const c = $('#count');
  if (c) c.textContent = `${Math.max(1, Object.keys(S.members).length)}人`;
}

function toggleMic() {
  S.media.setMic(!S.media.micOn);
  if (S.media.micOn) startCaptions(); else stopCaptions();
  paintBar();
}

// ---- お題・番組名をその場で書き換える ----
const measureCtx = document.createElement('canvas').getContext('2d');
function paintEditHits() {
  const box = $('#edits');
  if (!box) return;
  const st = S.state;
  const show = st.show || SHOW_DEFAULT;
  measureCtx.font = '800 30px "M PLUS Rounded 1c"';
  measureCtx.letterSpacing = '1.8px';
  const sw = 46 + 14 + measureCtx.measureText(show).width;
  let html = `<div class="edit-hit" data-edit="show" title="クリックして番組名を書き換える" style="left:96px;top:90px;width:${sw + 8}px;height:58px;border-radius:14px"></div>`;
  if (!st.sharer) {
    if (st.topic) {
      const b = topicBox(measureCtx, show, st.topic);
      html += `<div class="edit-hit" data-edit="topic" title="クリックしてお題を書き換える" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px"></div>`;
    } else {
      html += '<div class="topic-empty" data-edit="topic" title="お題は録画にも映ります">＋ お題を入れる</div>';
    }
  }
  box.innerHTML = html;
}

function startInlineEdit(kind) {
  if (touchUi()) { editDialog(kind); return; }
  const ov = $('#overlay');
  const cur = kind === 'topic' ? (S.state.topic || '') : (S.state.show || SHOW_DEFAULT);
  const inp = document.createElement('input');
  inp.className = 'inline-edit';
  inp.maxLength = kind === 'topic' ? 30 : 20;
  inp.value = cur;
  inp.setAttribute('aria-label', kind === 'topic' ? 'お題' : '番組名');
  inp.placeholder = kind === 'topic' ? 'お題（空にすると消えます）' : '番組名';
  if (kind === 'topic') { inp.style.left = '560px'; inp.style.top = '92px'; inp.style.width = '800px'; inp.style.textAlign = 'center'; }
  else { inp.style.left = '96px'; inp.style.top = '90px'; inp.style.width = '560px'; }
  ov.appendChild(inp);
  inp.focus(); inp.select();
  let done = false;
  const finish = (save) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    inp.remove();
    if (!save) return;
    if (kind === 'topic') S.room.setState({ topic: v });
    else S.room.setState({ show: v || SHOW_DEFAULT });
  };
  inp.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;   // 変換を決める Enter・変換をやめる Esc では閉じない
    if (ev.key === 'Enter') finish(true);
    else if (ev.key === 'Escape') { ev.stopPropagation(); finish(false); }
  });
  inp.addEventListener('blur', () => finish(true));
}

// ---- 並べ替え・大きさ ----
function toStage(ev) {
  const r = $('#stagewrap').getBoundingClientRect();
  return { x: (ev.clientX - r.left) / fitK, y: (ev.clientY - r.top) / fitK };
}
function personAt(pt, exceptId) {
  // 重なっているときは、前に描かれている人（z が大きい人）を選ぶ
  const z = S.state.z || {};
  let best = null, bestZ = -Infinity, bestD = Infinity;
  S.stage.anim.forEach((a, id) => {
    if (id === exceptId || !a.target) return;
    const L = a.target, h = L.w * 0.5625, top = H - L.bottom - h;
    if (Math.abs(pt.x - L.x) < L.w * 0.25 && pt.y > top + h * 0.07 && pt.y < H - L.bottom) {
      const d = Math.abs(pt.x - L.x), zz = Number(z[id]) || 0;
      if (zz > bestZ || (zz === bestZ && d < bestD)) { bestZ = zz; bestD = d; best = id; }
    }
  });
  return best;
}

// ---- 自由な置き場所 ----
function posMap() {
  const p = S.state.pos;
  const out = {};
  if (p && typeof p === 'object') Object.keys(p).forEach((id) => { const q = cleanPos(p[id]); if (q) out[id] = q; });
  return out;
}
// 画面に出す置き場所。画面共有中に入った人は、自分の場所を書き終えるまでも、下の両わきの空いている所に出す
// （同時に入った人どうしは、並びの順に分け合う。どの画面でも同じ場所になる）
function shownPos() {
  const pos = posMap();
  if (!S.state.sharer || !Object.keys(pos).length) return pos;
  const free = Array.from({ length: MAX_MEMBERS }, (_, i) => shareSpot(i)).filter((s) => !Object.values(pos).some((q) => Math.abs(q.x - s.x) < 0.04 && q.y > 0.7));
  orderedIds().filter((id) => !pos[id]).forEach((id, i) => { if (free[i]) pos[id] = free[i]; });
  return pos;
}
function freeOn() { return Object.keys(posMap()).length > 0; }
// 動かした場所を、全員に。初めて動かしたときは、ほかの人も今の場所のまま残す
function commitDrag(d) {
  const patch = {};
  const pos = posMap();
  if (!Object.keys(pos).length) {
    S.stage.anim.forEach((a, id) => { if (a.target) patch[`pos/${id}`] = { x: a.target.x / W, y: (H - a.target.bottom) / H }; });
  }
  const q = cleanPos({ x: d.ax / W, y: d.ay / H });
  patch[`pos/${d.id}`] = q;
  patch[`z/${d.id}`] = Date.now();
  // 自分の画面には、すぐ出す（返事を待つと、一瞬もとの場所へ戻って見える）
  const np = Object.assign({}, S.state.pos || {});
  Object.keys(patch).forEach((k) => { if (k.startsWith('pos/')) np[k.slice(4)] = patch[k]; });
  S.state = Object.assign({}, S.state, { pos: np, z: Object.assign({}, S.state.z || {}, { [d.id]: patch[`z/${d.id}`] }) });
  const a = S.stage.anim.get(d.id);
  if (a) { a.x = q.x * W; a.bottom = H - q.y * H; }
  S.room.setState(patch);
}
function bringFront(id) {
  const t = Date.now();
  S.state = Object.assign({}, S.state, { z: Object.assign({}, S.state.z || {}, { [id]: t }) });
  S.room.setState({ [`z/${id}`]: t });
}
function resetLayout() {
  S.state = Object.assign({}, S.state, { pos: null, z: null });
  S.room.setState({ pos: null, z: null });
  paintPersonSheet();
  paintPeople();
}
// 自由な置き場所のときに後から入った人は、空いているところに自分で置く（全員の画面で同じ場所になる手順）
let autoPlaced = false;
function placeMeIfNeeded() {
  if (!S.room || S.screen !== 'meet' || autoPlaced) return;
  const pos = posMap();
  if (!freeOn() || pos[S.myId]) return;
  if (S.state.sharer && !S.members[S.myId]) return;   // 名簿が届いてから
  const at = shownPos()[S.myId];
  if (at) {
    autoPlaced = true;
    putMe(at);
    return;
  }
  const people = orderedIds().map((id) => ({ id, size: sizeOf(id) }));
  const L = computeLayout(people, pos).get(S.myId);
  if (!L) return;
  autoPlaced = true;
  putMe({ x: L.x / W, y: (H - L.bottom) / H });
}
function putMe(q) { S.room.setState({ [`pos/${S.myId}`]: q }, true).then((ok) => { if (!ok) autoPlaced = false; }); }
function nearestSlot(pt, exceptId) {
  let best = null, bestD = Infinity;
  S.stage.anim.forEach((a, id) => {
    if (id === exceptId || !a.target) return;
    const d = Math.abs(pt.x - a.target.x);
    if (d < a.target.w * 0.3 && d < bestD) { bestD = d; best = id; }
  });
  return best;
}
function showHover(id) {
  const hov = $('#hov');
  hover = id;
  if (!id) { hov.hidden = true; hover = null; return; }
  const a = S.stage.anim.get(id);
  if (!a) { hov.hidden = true; return; }
  const L = a.target, h = L.w * 0.5625;
  hov.style.left = `${L.x}px`;
  hov.style.top = `${H - L.bottom - h + h * 0.06}px`;
  const size = sizeOf(id);
  $$('#seg button').forEach((b) => b.classList.toggle('on', b.dataset.size === size));
  $('#b-reset-pos').hidden = !freeOn();
  hov.hidden = false;
}

function setupStagePointer() {
  const ov = $('#overlay');
  ov.addEventListener('click', (ev) => {
    // 指で人に触れたら、その人の大きさ・並びの窓を開く（click のあとに開くと、同じタップで窓の中を押さない）
    if (tapId) { const id = tapId; tapId = null; openPersonSheet(id); return; }
    const e = ev.target.closest('[data-edit]');
    if (e) { startInlineEdit(e.dataset.edit); return; }
    if (ev.target.closest('[data-reset]')) { resetLayout(); showHover(null); return; }
    const sz = ev.target.closest('[data-size]');
    if (sz && hover) {
      S.room.setState({ [`sizes/${hover}`]: sz.dataset.size });
      $$('#seg button').forEach((b) => b.classList.toggle('on', b === sz));
    }
  });
  // ドラッグの動き（マウスと指で同じものを使う）。動かしていれば true
  const moveDrag = (cx, cy) => {
    const pt = toStage({ clientX: cx, clientY: cy });
    if (dragStart && !drag) {
      if (Math.hypot(cx - dragStart.cx, cy - dragStart.cy) > 6) {
        // つかんだ場所と、絵の基準（真ん中の下の端）との差を覚えておく（絵が指に飛びつかないように）
        const a = S.stage.anim.get(dragStart.id), L = a && a.target;
        const p0 = toStage({ clientX: dragStart.cx, clientY: dragStart.cy });
        drag = { id: dragStart.id, px: pt.x, py: pt.y, gx: L ? p0.x - L.x : 0, gy: L ? p0.y - (H - L.bottom) : 0, ax: 0, ay: 0 };
        $('#hov').hidden = true;
        document.body.classList.add('dragging');
        dbg('drag', `開始 ${personName(drag.id)}`);
      }
    }
    if (!drag) return false;
    drag.px = pt.x; drag.py = pt.y;
    drag.ax = Math.min(POS_X[1] * W, Math.max(POS_X[0] * W, pt.x - drag.gx));
    drag.ay = Math.min(H - lowest(SIZE_W[sizeOf(drag.id)] || SIZE_W.L), Math.max(POS_Y[0] * H, pt.y - drag.gy));   // 顔が見える所まで
    sendDrag(drag, true);
    const t = $('#dragtoast');
    t.hidden = false;
    t.style.left = `${Math.max(20, Math.min(W - 420, pt.x - 560))}px`;
    t.style.top = `${Math.max(20, pt.y - 360 * 0.25 + 20)}px`;
    return true;
  };
  ov.addEventListener('pointermove', (ev) => {
    if (ev.pointerType === 'touch') return;   // 指はタッチイベントで扱う
    const pt = toStage(ev);
    if (moveDrag(ev.clientX, ev.clientY)) return;
    if (ev.pointerType && ev.pointerType !== 'mouse') return;
    if (ev.target.closest('#hov')) return;
    showHover(personAt(pt));
  });
  ov.addEventListener('pointerleave', () => { if (!drag && !dragStart) showHover(null); });
  ov.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'touch') return;   // 指はタッチイベントで扱う
    tapId = null;
    if (ev.button !== 0) return;
    if (ev.target.closest('[data-size]') || ev.target.closest('[data-edit]') || ev.target.closest('[data-reset]') || ev.target.closest('.inline-edit')) return;
    const pt = toStage(ev);
    const id = ev.target.closest('#grip') ? hover : personAt(pt);
    if (!id) return;
    dragStart = { id, cx: ev.clientX, cy: ev.clientY, touch: !!ev.pointerType && ev.pointerType !== 'mouse' };
    ov.setPointerCapture(ev.pointerId);
  });
  const end = (ev) => {
    if (ev && ev.pointerType === 'touch') return;   // 指はタッチイベントで扱う
    const tapped = ev && ev.type === 'pointerup' && dragStart && dragStart.touch && !drag ? dragStart.id : null;
    if (drag && ev && ev.type === 'pointerup') { commitDrag(drag); sendDrag(drag, false, true); }
    else if (dragStart && !drag && ev && ev.type === 'pointerup') bringFront(dragStart.id);
    drag = null; dragStart = null;
    $('#dragtoast').hidden = true;
    document.body.classList.remove('dragging');
    if (tapped) tapId = tapped;
  };
  ov.addEventListener('pointerup', end);
  ov.addEventListener('pointercancel', end);

  // ---- 指: タッチイベントで動かす。人に触れたときは既定の動き（スクロール・拡大・長押しの選択・click）を止める ----
  let touchId = null;
  const finger = (ev) => Array.from(ev.changedTouches).find((t) => t.identifier === touchId);
  ov.addEventListener('touchstart', (ev) => {
    const t = ev.changedTouches[0];
    dbg('touch', `${ev.type} 指${ev.touches.length}`);
    if (dragStart || ev.touches.length !== 1) return;
    if (ev.target.closest('[data-size]') || ev.target.closest('[data-edit]') || ev.target.closest('.inline-edit')) return;
    const id = personAt(toStage(t));
    dbg('drag', id ? `触れた ${personName(id)}` : '人の外');
    if (!id) return;
    ev.preventDefault();
    touchId = t.identifier;
    dragStart = { id, cx: t.clientX, cy: t.clientY, touch: true };
  }, { passive: false });
  ov.addEventListener('touchmove', (ev) => {
    if (!dragStart || touchId === null) return;
    ev.preventDefault();
    const t = finger(ev);
    if (!t) return;
    dbg('touch', 'touchmove');
    moveDrag(t.clientX, t.clientY);
  }, { passive: false });
  const touchEnd = (ev) => {
    if (!dragStart || touchId === null || !finger(ev)) return;
    if (ev.cancelable) ev.preventDefault();
    dbg('touch', ev.type);
    const tapped = ev.type === 'touchend' && !drag ? dragStart.id : null;
    const moved = drag ? `${personName(drag.id)} → (${Math.round(drag.ax)}, ${Math.round(drag.ay)})` : '';
    if (ev.type === 'touchend' && drag) { commitDrag(drag); sendDrag(drag, false, true); }
    if (tapped) bringFront(tapped);
    if (moved) dbg('drag', `${ev.type === 'touchend' ? '終わり' : '取り消し'} ${moved}`);
    touchId = null; drag = null; dragStart = null;
    $('#dragtoast').hidden = true;
    document.body.classList.remove('dragging');
    if (tapped) openPersonSheet(tapped);   // click は止めたので、ここで開く
  };
  ov.addEventListener('touchend', touchEnd, { passive: false });
  ov.addEventListener('touchcancel', touchEnd, { passive: false });
}

// ---- 指で触る端末の操作: 参加者ごとの大きさ・並び（縦向きは画面の下の欄、横向きは人に触れると窓で出る） ----
function setSize(id, z) { S.room.setState({ [`sizes/${id}`]: z }); }
// 舞台の上の置き場所（id → { x, w, bottom }）と、左から並べた id。欄の並びは、舞台の左からの順に合わせる
function places() { return computeLayout(orderedIds().map((id) => ({ id, size: sizeOf(id) })), shownPos()); }
function rowIds() { const at = places(); return Array.from(at.keys()).sort((a, b) => at.get(a).x - at.get(b).x); }
// となりの人と入れ替える。ドラッグで動かしたあと（画面共有中も）は、2人の置き場所も入れ替える
function movePerson(id, dir) {
  const row = rowIds();
  const i = row.indexOf(id), j = i + dir;
  if (i < 0 || j < 0 || j >= row.length) return;
  const other = row[j], patch = {};
  if (freeOn()) {
    const at = places(), spot = (k) => cleanPos({ x: at.get(k).x / W, y: (H - at.get(k).bottom) / H });
    patch[`pos/${id}`] = spot(other);
    patch[`pos/${other}`] = spot(id);
  }
  const ord = S.state.sharer ? orderedIds() : row;   // 共有中の置き場所は並びの順と違うので、並びの中の2人だけを入れ替える
  const a = ord.indexOf(id), b = ord.indexOf(other);
  [ord[a], ord[b]] = [ord[b], ord[a]];
  patch.order = ord;
  S.room.setState(patch);
}
function personCtl(id, i, n) {
  const size = sizeOf(id);
  return `<div class="pc-seg" role="group" aria-label="大きさ">${['L', 'M', 'S'].map((z) => `<button type="button" data-id="${esc(id)}" data-size="${z}" class="${z === size ? 'on' : ''}" aria-pressed="${z === size}">${SIZE_LABEL[z]}</button>`).join('')}</div>
    <div class="pc-mv"><button type="button" data-id="${esc(id)}" data-move="-1" aria-label="左へ" ${i === 0 ? 'disabled' : ''}>${icon('arrow')}</button><button type="button" data-id="${esc(id)}" data-move="1" aria-label="右へ" ${i === n - 1 ? 'disabled' : ''}>${icon('arrow')}</button></div>`;
}
function onPersonCtl(ev) {
  const b = ev.target.closest('button[data-id]');
  if (!b || b.disabled) return;
  if (b.dataset.size) setSize(b.dataset.id, b.dataset.size);
  else if (b.dataset.move) movePerson(b.dataset.id, Number(b.dataset.move));
  else if (b.dataset.edit) editDialog(b.dataset.edit);
  else if (b.hasAttribute('data-reset')) resetLayout();
}
function setupPeople() {
  $('#people').addEventListener('click', (ev) => { if (ev.target.closest('[data-url]')) copyRoomUrl(); else onPersonCtl(ev); });
}
function paintPeople() {
  const box = $('#people');
  if (!box || S.screen !== 'meet') return;
  const ids = rowIds();
  const note = freeOn() ? '舞台の上のキャラは、ドラッグで好きな場所に置けます。「並べ直す」で横一列に戻ります' : '並びと大きさは全員に反映されます。舞台の上のキャラは、ドラッグで好きな場所に置けます';
  box.innerHTML = `<div class="pp-h"><span class="pp-c"><span>参加者 ${ids.length}人</span><span>${icon('clock')}<b class="elapsed">${elapsedText()}</b></span></span>
      <span class="pp-ed"><button type="button" data-url>URL をコピー</button>${freeOn() ? '<button type="button" data-id="-" data-reset>並べ直す</button>' : ''}<button type="button" data-id="-" data-edit="show">番組名</button><button type="button" data-id="-" data-edit="topic">お題</button></span></div>
    ${ids.map((id, i) => `<div class="pp-r"><span class="pp-n">${esc(personName(id))}${id === S.myId ? '<i>あなた</i>' : ''}</span>${personCtl(id, i, ids.length)}</div>`).join('')}
    <div class="pp-note">${note}</div>`;
}
let sheetId = null;
function openPersonSheet(id) {
  if (!S.stage.anim.has(id)) return;
  const scrim = openDialog('<div id="psheet"></div>', () => { sheetId = null; });
  sheetId = id;
  scrim.querySelector('.dlg').classList.add('sheet');
  $('#psheet', scrim).addEventListener('click', (ev) => {
    if (ev.target.closest('#b-pok') || ev.target.closest('#b-px')) { closeDialog(); return; }
    onPersonCtl(ev);
  });
  paintPersonSheet();
}
function paintPersonSheet() {
  const box = $('#psheet');
  if (!box || !sheetId) return;
  const ids = rowIds();
  const i = ids.indexOf(sheetId);
  if (i < 0) { closeDialog(); return; }
  box.innerHTML = `<button type="button" class="x" aria-label="閉じる" id="b-px">${icon('close')}</button>
    <h2>${esc(personName(sheetId))}</h2>
    <div class="lead">並びと大きさは全員に反映されます</div>
    <div class="pp-r">${personCtl(sheetId, i, ids.length)}</div>
    <div class="acts" style="margin-top:20px">${freeOn() ? '<button type="button" class="btn" data-id="-" data-reset>並べ直す</button>' : ''}<button type="button" class="btn pri" id="b-pok">閉じる</button></div>`;
}
function editDialog(kind) {
  const topic = kind === 'topic';
  const cur = topic ? (S.state.topic || '') : (S.state.show || SHOW_DEFAULT);
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2>${topic ? 'お題' : '番組名'}</h2>
    <div class="lead">${topic ? 'お題は録画にも映ります。空にすると消えます。' : '番組名は録画にも映ります。'}</div>
    <form id="f-edit" autocomplete="off">
      <input class="input" id="in-edit" maxlength="${topic ? 30 : 20}" value="${esc(cur)}" aria-label="${topic ? 'お題' : '番組名'}" placeholder="${topic ? 'お題' : '番組名'}">
      <div class="acts" style="margin-top:20px"><button type="button" class="btn ghost" id="b-ecancel">やめる</button><button type="submit" class="btn pri">保存</button></div>
    </form>`);
  const inp = $('#in-edit', scrim);
  inp.focus();
  $('#b-ecancel', scrim).addEventListener('click', () => closeDialog());
  $('#f-edit', scrim).addEventListener('submit', (ev) => {
    ev.preventDefault();
    const v = inp.value.trim();
    closeDialog();
    if (topic) S.room.setState({ topic: v });
    else S.room.setState({ show: v || SHOW_DEFAULT });
  });
}

// ---- 診断の札（?debug=1 のときだけ。携帯で写しを撮ってもらうため） ----
const dbgVals = { sr: '', touch: '', drag: '' };
function dbg(k, v) {
  if (!DEBUG) return;
  dbgVals[k] = `${v} ${new Date().toTimeString().slice(0, 8)}`;
  let el = document.getElementById('ckdbg');
  if (!el) { el = document.createElement('div'); el.id = 'ckdbg'; el.className = 'ckdbg'; document.body.appendChild(el); }
  el.textContent = `音声認識: ${SR ? 'あり' : 'なし'}${IOS ? '（iOS）' : ''}\n最後の音声認識: ${dbgVals.sr || '-'}\n最後の指: ${dbgVals.touch || '-'}\nドラッグ: ${dbgVals.drag || '-'}`;
}

// ---------- 字幕・文字起こし ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
// iPhone・iPad（Safari 以外のブラウザは音声認識を使えないことが多い）
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let recog = null, srWant = false, srBlocked = false, srSession = 0, srWarned = false;
let srQuick = 0;              // 何も聞き取らないまま、すぐ終わった回数
const srShown = new Set();    // 一度出したお知らせ（同じものは出さない）
function srStop(msg) {
  srBlocked = true;
  if (!srShown.has(msg)) { srShown.add(msg); toast(msg, 6000); }
}

function startCaptions() {
  if (!SR) {
    dbg('sr', 'なし');
    if (!srWarned) { srWarned = true; toast(IOS ? 'この端末では字幕を作れません（ほかの人の字幕は出ます）' : 'この Chrome では音声認識を使えないため、字幕は出ません'); }
    return;
  }
  if (srBlocked || !S.media || !S.media.micOn) return;
  srWant = true;
  if (recog) return;
  const r = recog = new SR();
  r.lang = 'ja-JP';
  r.continuous = true;
  r.interimResults = true;
  const sess = ++srSession;
  const startedAt = performance.now();
  let heard = false, lastErr = '';
  r.onstart = () => dbg('sr', 'start');
  r.onaudiostart = () => dbg('sr', 'audiostart');
  r.onresult = (ev) => {
    if (!heard) { heard = true; srQuick = 0; dbg('sr', 'result'); }
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const text = res[0].transcript.trim();
      if (!text) continue;
      const id = `${S.myId}-${sess}-${i}`;
      onCaption(S.myId, id, text, res.isFinal);
      if (S.mesh) S.mesh.broadcast({ t: 'cap', id, text, final: res.isFinal }, true);
    }
  };
  r.onerror = (ev) => {
    lastErr = ev.error || 'error';
    dbg('sr', `error: ${lastErr}`);
    if (lastErr === 'not-allowed' || lastErr === 'service-not-allowed') {
      srStop(IOS ? `この端末では字幕を作れません（ほかの人の字幕は出ます）［${lastErr}］`
        : `音声認識を使えないため、字幕は出ません（マイクの許可を確かめてください）［${lastErr}］`);
    } else if (lastErr !== 'no-speech' && lastErr !== 'aborted' && !srShown.has(lastErr)) {
      srShown.add(lastErr);
      toast(`字幕を作れませんでした［${lastErr}］`, 5000);
    }
  };
  r.onend = () => {
    recog = null;
    dbg('sr', `end${lastErr ? ` (${lastErr})` : ''}`);
    // 何も聞き取らずに 1.5 秒以内で終わるのが 5 回続いたら、繰り返すのをやめる
    if (!heard && performance.now() - startedAt < 1500) srQuick++;
    if (srQuick >= 5 && !srBlocked) srStop(`字幕を止めました。この端末では音声認識がすぐに終わってしまいます［${lastErr || 'end'}］`);
    if (srWant && !srBlocked && S.screen === 'meet') setTimeout(startCaptions, 300 + srQuick * 700);
  };
  try { r.start(); } catch (e) {
    recog = null;
    dbg('sr', `start失敗: ${e && e.name}`);
    srStop(`字幕を作れませんでした［${(e && e.name) || 'start'}］`);
  }
}
function stopCaptions() {
  srWant = false;
  if (recog) { try { recog.stop(); } catch (e) { /* なし */ } }
}

// その人のキャラの色（字幕・弾幕）
function colorOf(who) {
  const ch = who === S.myId ? S.char : ((S.remote.get(who) || {}).char || (S.members[who] && S.members[who].char) || 'sennin');
  return charOf(ch).bg;
}

const seenFinal = new Set();
function onCaption(who, id, text, final) {
  const name = personName(who);
  const color = colorOf(who);
  S.caption = { id, who, name, color, text, final, at: performance.now() };
  S.caps.set(who, { text, final, color, at: performance.now() });
  if (final && !seenFinal.has(id)) {
    seenFinal.add(id);
    S.transcript.push({ t: Date.now(), name, text });
  }
}

function transcriptName() { return `meet'_${ymd(Date.now())}.txt`; }
function transcriptText() {
  const head = [`meet' 文字起こし（${ymd(Date.now())}）`, S.state.topic ? `お題：${S.state.topic}` : '', ''].filter((x, i) => x || i === 2);
  return head.concat(S.transcript.map((l) => `${hhmm(l.t)}  ${l.name}：${l.text}`)).join('\r\n') + '\r\n';
}
// 保存したら、ファイル名を返す（発言が無ければ空）
function saveTranscript() {
  if (!S.transcript.length) return '';
  const name = transcriptName();
  download(new Blob(['﻿' + transcriptText()], { type: 'text/plain;charset=utf-8' }), name);
  return name;
}
function toastSaved(names) { if (names.length) toast(`保存しました：${names.join('、')}`, 6000); }

// ---------- 画面共有 ----------
// いま画面共有をしている、ほかの人（いなければ空）
function otherSharer() { const id = S.state.sharer; return id && id !== S.myId && S.members[id] ? id : ''; }
const takeTitle = (id) => `${esc(personName(id))}さんが共有中です。替わりますか`;
const takeLead = (id) => `替わると、${esc(personName(id))}さんの画面共有は止まります。`;
// 始める前に、音の入れ方を案内する（選ぶ窓はブラウザの物で、こちらからは音の有無を選べない）。だれかが共有中なら、替わるかを確かめる
let shareAsk = '';   // 窓で、替わるかを確かめている相手
function openShareDialog() {
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2 id="s-title"></h2>
    <div class="lead" id="s-lead"></div>
    <div class="snote"><b>音も入れるとき</b>次に出る窓で「タブ」を選び、「タブの音声も共有する」をオンにしてください。オフのままだと、音は相手にも録画にも入りません。</div>
    <div class="acts"><button type="button" class="btn ghost" id="b-sclose"></button>
      <button type="button" class="btn pri" id="b-sgo"></button></div>`);
  $('#b-sclose', scrim).addEventListener('click', () => closeDialog());
  $('#b-sgo', scrim).addEventListener('click', () => { closeDialog(); startShare(shareAsk); });
  paintShareDialog();
}
function paintShareDialog() {
  if (!$('#b-sgo')) return;
  const id = shareAsk = otherSharer();
  $('#s-title').innerHTML = id ? takeTitle(id) : '画面共有';
  $('#s-lead').innerHTML = (id ? takeLead(id) : '') + '選んだ画面を、参加している全員に見せます。録画にも入ります。';
  $('#b-sclose').textContent = id ? 'やめる' : '閉じる';
  $('#b-sgo').textContent = id ? '替わって画面を選ぶ' : '画面を選ぶ';
}
// 画面を選んでいるあいだに、ほかの人が共有を始めていた時の確認。替わるなら true（待つ間に相手の共有が終わっても true）
let takeOver = null;
function askTakeOver(id) {
  return new Promise((resolve) => {
    const answer = takeOver = (yes) => { takeOver = null; resolve(yes); closeDialog(); };
    const scrim = openDialog(`
      <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
      <h2>${takeTitle(id)}</h2>
      <div class="lead">${takeLead(id)}</div>
      <div class="acts"><button type="button" class="btn ghost" id="b-kno">やめる</button>
        <button type="button" class="btn pri" id="b-kgo">替わる</button></div>`, () => { if (takeOver === answer) answer(false); });
    $('#b-kno', scrim).addEventListener('click', () => closeDialog());
    $('#b-kgo', scrim).addEventListener('click', () => answer(true));
  });
}
// ほかの人の画面共有に替わった: 自分の共有を止めて、知らせる
function shareTaken(id) {
  stopShare(true);
  toast(`${personName(id)}さんの画面共有に替わりました。あなたの共有は止まりました。`, 8000);
}
let picking = false;   // 画面を選ぶ窓を出している最中（そのあいだは、次の押しを受け付けない）
// agreed: 替わると確かめてある相手
async function startShare(agreed) {
  if (picking || S.share) return;
  let stream;
  picking = true;
  try {
    // 音も一緒に取る（音楽がこもらないように、声向けの加工は切る）。音を共有しない選び方なら映像だけになる
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 15 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    });
  } catch (e) {
    if (e && e.name !== 'NotAllowedError' && S.room) toast('画面共有を始められませんでした');
    return;
  } finally { picking = false; }
  const other = S.room && otherSharer();
  const go = !other || other === agreed || await askTakeOver(other);
  const track = stream.getVideoTracks()[0];
  if (!go || !S.room || S.share || track.readyState === 'ended') { stream.getTracks().forEach((t) => t.stop()); return; }   // 選んでいる間に退室していた時なども、すぐ止める
  try { track.contentHint = 'detail'; } catch (e) { /* なし */ }  // 字の読みやすさを優先（動きより解像度）
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.srcObject = stream;
  video.play().catch(() => {});
  const mine = S.share = { stream, track, video, seen: false };
  const sound = !!(S.media && S.media.startShareAudio(stream));
  track.addEventListener('ended', () => stopShare());
  S.mesh.startShare(track, stream);
  S.room.setState(Object.assign({ sharer: S.myId, shareSound: sound }, shareLayoutPatch()))
    .then(async (ok) => {
      if (S.share !== mine) return;
      if (!ok) { stopShare(true); return; }   // 部屋に出せなかったら、取り込みも止める
      // 同じ時にほかの人が始めて、後から書かれていたら、そちらに替わる
      const cur = await S.room.getState('sharer').catch(() => undefined);
      if (S.share !== mine || cur === undefined) return;
      mine.seen = true;
      if (cur && cur !== S.myId) shareTaken(cur);
    });
  if (!sound) toast('共有している画面の音は入っていません。入れるときは、共有を止めて、もう一度「画面共有」を押してください。', 8000);
  paintBar();
}
// 画面共有を始めたら: 全員を「小」にして、舞台の左下・右下へ（並びの順に 左の外・右の外・左の内・右の内…）。
// 書くのは共有を始めた人だけ。前の置き場所・大きさ・重なりの順は shareSaved に1回だけ控える（すでにあれば控え直さない）
function shareSpot(i) {
  const vis = SIZE_W.S * 0.46;    // 「小」の絵のうち、キャラが写っている幅（stage.js の VIS と同じ割合）
  const M = 40, GAP = 10;          // 端からの余白・となりとのすきま
  const k = Math.floor(i / 2);     // 外から何番目か
  const x = i % 2 === 0 ? M + vis / 2 + k * (vis + GAP) : W - M - vis / 2 - k * (vis + GAP);
  return { x: x / W, y: 1 };
}
function shareLayoutPatch() {
  const sizes = {}, pos = {};
  orderedIds().forEach((id, i) => { sizes[id] = 'S'; pos[id] = shareSpot(i); });
  const patch = { sizes, pos };
  if (!S.state.shareSaved) patch.shareSaved = { has: true, pos: S.state.pos || null, sizes: S.state.sizes || null, z: S.state.z || null };
  return patch;
}
// 画面共有が終わったら: 控えておいた置き場所・大きさ・重なりの順に戻す（共有中に入った人は、空き場所に置かれる）
function shareRestorePatch(st = S.state) {
  const sv = st.shareSaved;
  if (!sv) return {};
  return { pos: sv.pos || null, sizes: sv.sizes || null, z: sv.z || null, shareSaved: null };
}
function stopShare(byOther) {
  if (!S.share) return;
  const s = S.share;
  S.share = null;
  S.mesh.stopShare();
  if (S.media) S.media.stopShareAudio();
  s.stream.getTracks().forEach((t) => t.stop());
  if (!byOther && S.state.sharer === S.myId) S.room.setState(Object.assign({ sharer: null }, shareRestorePatch()), true);
  paintBar();
}

// ---------- 録画 ----------
let recCanvas = null, recCtx = null, recDrawAt = 0;
// 録画の大きさ（16:9 のまま解像度だけ替える）と、決めて渡す音質の上限。1時間あたりの目安:
// gb は 3人の会議を 20 秒ずつ撮って測った値（VP9/VP8/MP4 で 1080: 0.22〜0.33、720: 0.18〜0.26、480: 0.12〜0.17 GB）、
// max は上限の音質（映像 vbps＋音声 128kbps）で埋まったときの値（動きの多い画面共有など）
const REC_SIZES = [
  { h: 1080, w: 1920, vbps: 6000000, gb: '0.3', max: '2.7' },
  { h: 720, w: 1280, vbps: 3000000, gb: '0.25', max: '1.4' },
  { h: 480, w: 854, vbps: 1500000, gb: '0.15', max: '0.7' }
];
const REC_ABPS = 128000;
const REC_AUDIO_MB = '60';
// ファイルの種類。この端末の MediaRecorder が撮れると答えたものだけを出す（iPhone は MP4 だけのことが多い）。初めは、出せる中のいちばん上
const REC_TYPES = {
  video: [
    { id: 'mp4', label: 'MP4（H.264）', ext: 'mp4', mimes: ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'] },
    { id: 'vp9', label: 'WebM（VP9）', ext: 'webm', mimes: ['video/webm;codecs=vp9,opus'] },
    { id: 'vp8', label: 'WebM（VP8）', ext: 'webm', mimes: ['video/webm;codecs=vp8,opus', 'video/webm'] }
  ],
  audio: [
    { id: 'opus', label: 'WebM（Opus）', ext: 'webm', mimes: ['audio/webm;codecs=opus', 'audio/webm'] },
    { id: 'm4a', label: 'M4A（AAC）', ext: 'm4a', mimes: ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'] }
  ]
};
function recTypes(kind) {
  const ok = (m) => { try { return MediaRecorder.isTypeSupported(m); } catch (e) { return false; } };
  return REC_TYPES[kind].map((t) => Object.assign({}, t, { mime: t.mimes.find(ok) })).filter((t) => t.mime);
}
// v: 覚え方の版。前の版（v なし）の vp9 は、選んだ物でなく初めの種類だった物が多いので、今の初めの種類（MP4）にする
function recSaved() {
  let o = {};
  try { o = JSON.parse(localStorage.getItem('ck-rec') || '{}') || {}; } catch (e) { /* なし */ }
  if (o.v !== 2 && o.video === 'vp9') delete o.video;
  return o;
}
function recRemember(o) { setPref('ck-rec', JSON.stringify(Object.assign({ v: 2 }, o))); }
// 前回の選び方（撮れない組み合わせなら、撮れるものに直す）
function recChoice(saved) {
  const types = { video: recTypes('video'), audio: recTypes('audio') };
  let kind = saved.kind === 'audio' ? 'audio' : 'video';
  if (!types[kind].length) kind = kind === 'video' ? 'audio' : 'video';
  const fmt = {};
  ['video', 'audio'].forEach((k) => { fmt[k] = (types[k].find((t) => t.id === saved[k]) || types[k][0] || {}).id; });
  const h = REC_SIZES.some((z) => z.h === saved.h) ? saved.h : 1080;
  return { types, kind, fmt, h };
}

function openRecDialog() {
  if (typeof MediaRecorder === 'undefined') { toast('この Chrome では録画できません'); return; }
  const c = recChoice(recSaved());
  if (!c.types.video.length && !c.types.audio.length) { toast('この Chrome では録画できません'); return; }
  const scrim = openDialog('<div id="recdlg"></div>');
  const box = $('#recdlg', scrim);
  const opt = (attr, val, on, main, sub = '') => `<button type="button" class="ropt ${on ? 'on' : ''}" ${attr}="${val}" aria-pressed="${on}"><span class="rm">${main}</span>${sub ? `<span class="rs">${sub}</span>` : ''}</button>`;
  const paint = () => {
    const video = c.kind === 'video';
    const list = c.types[c.kind];
    const hasMp4 = c.types.video.some((t) => t.id === 'mp4');
    box.innerHTML = `<button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
      <h2>${video ? '録画' : '録音'}</h2>
      <div class="lead">止めると、この端末にファイルで保存します。</div>
      <div class="lbl">内容</div>
      <div class="ropts">${c.types.video.length ? opt('data-kind', 'video', video, '映像と音声') : ''}${c.types.audio.length ? opt('data-kind', 'audio', !video, '音声だけ') : ''}</div>
      <div class="lbl">ファイルの種類</div>
      <div class="ropts">${list.map((t) => opt('data-fmt', t.id, t.id === c.fmt[c.kind], t.label, `.${t.ext}`)).join('')}</div>
      ${video && hasMp4 ? '<div class="rnote">YouTube に載せるなら、MP4 が扱いやすいです（WebM も載せられます）。</div>' : ''}
      ${video ? `<div class="lbl">大きさ</div>
      <div class="ropts rows">${REC_SIZES.map((z) => opt('data-h', z.h, z.h === c.h, `${z.w}×${z.h}`, `1時間で約 ${z.gb} GB・最大 ${z.max} GB（目安）`)).join('')}</div>
      <div class="rnote">動きの多い画面共有をすると、ファイルは大きくなります。</div>`
    : `<div class="rnote">ファイルの大きさは、1時間で約 ${REC_AUDIO_MB} MB です（目安）。</div>`}
      <div class="acts" style="margin-top:22px"><button type="button" class="btn ghost" id="b-rno">やめる</button>
        <button type="button" class="btn pri" id="b-rgo">${video ? '録画を始める' : '録音を始める'}</button></div>`;
  };
  paint();
  box.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.classList.contains('x') || b.id === 'b-rno') { closeDialog(); return; }
    if (b.dataset.kind) c.kind = b.dataset.kind;
    else if (b.dataset.fmt) c.fmt[c.kind] = b.dataset.fmt;
    else if (b.dataset.h) c.h = Number(b.dataset.h);
    else if (b.id === 'b-rgo') {
      recRemember({ kind: c.kind, video: c.fmt.video, audio: c.fmt.audio, h: c.h });
      const t = c.types[c.kind].find((x) => x.id === c.fmt[c.kind]);
      const z = REC_SIZES.find((x) => x.h === c.h);
      closeDialog();
      startRec({ kind: c.kind, mime: t.mime, ext: t.ext, w: z.w, h: z.h, vbps: z.vbps });
      return;
    } else return;
    paint();
  });
}

// opt: { kind: 'video' | 'audio', mime, ext, w, h, vbps }（省くと、前回の選び方で撮る）
function startRec(opt) {
  if (typeof MediaRecorder === 'undefined') { toast('この Chrome では録画できません'); return; }
  if (!opt) {
    const c = recChoice(recSaved());
    const t = c.types[c.kind].find((x) => x.id === c.fmt[c.kind]);
    const z = REC_SIZES.find((x) => x.h === c.h);
    if (!t) { toast('この Chrome では録画できません'); return; }
    opt = { kind: c.kind, mime: t.mime, ext: t.ext, w: z.w, h: z.h, vbps: z.vbps };
  }
  const video = opt.kind === 'video';
  const tracks = [S.media.recDest.stream.getAudioTracks()[0]];
  if (video) {
    recCanvas = document.createElement('canvas');
    recCanvas.width = opt.w; recCanvas.height = opt.h;
    recCtx = recCanvas.getContext('2d');
    renderRec(performance.now(), true);
    tracks.unshift(recCanvas.captureStream(30).getVideoTracks()[0]);
  }
  const ro = { mimeType: opt.mime, audioBitsPerSecond: REC_ABPS };
  if (video) ro.videoBitsPerSecond = opt.vbps;
  let mr;
  const chunks = [];
  try {
    mr = new MediaRecorder(new MediaStream(tracks), ro);
    mr.ondataavailable = (ev) => { if (ev.data && ev.data.size) chunks.push(ev.data); };
    mr.start(1000);
  } catch (e) {
    console.warn(e);
    S.rec = null;
    recCanvas = null; recCtx = null;
    toast(video ? '録画を始められませんでした' : '録音を始められませんでした');
    return;
  }
  const rec = S.rec = { mr, chunks, start: Date.now(), mimeType: mr.mimeType || opt.mime, ext: opt.ext, kind: opt.kind, w: opt.w, h: opt.h, opt };
  mr.onstop = () => { rec.ended = true; if (S.rec === rec) recBroke(rec); };   // こちらが止めていないのに止まった
  markRec();
  paintBar();
  toast(video ? '録画を始めました。止めると、録画のファイルを保存します' : '録音を始めました。止めると、録音のファイルを保存します');
}
// 録画が自分で止まった時（MP4 は、絵を作る部品が落ちると止まる）: そこまでを保存して、続きを新しいファイルに録る。
// 続きは、録れるなら WebM にする（部品が落ちても止まらない）。始めてすぐ止まった時は、くり返さない。続きを録るのは REDO_MAX 回まで
const REDO_MAX = 3;
async function recBroke(rec) {
  const long = Date.now() - rec.start > 3000;
  const name = await stopRec();
  if (!name || !long || S.rec || !S.room) return;
  const redo = (rec.opt.redo || 0) + 1;
  if (redo > REDO_MAX) {
    toast(rec.kind === 'audio' ? '録音が何度も止まったため、続きは録音していません。ここまでの分は保存しました。' : '録画が何度も止まったため、続きは録画していません。ここまでの分は保存しました。', 8000);
    return;
  }
  const t = rec.kind === 'video' && recTypes('video').find((x) => x.ext === 'webm');
  startRec(Object.assign({}, rec.opt, { redo }, t ? { mime: t.mime, ext: t.ext } : {}));
  if (S.rec) toast(rec.kind === 'audio' ? '録音が途中で止まりました。ここまでを保存して、続きを録音しています。' : '録画が途中で止まりました。ここまでを保存して、続きを録画しています。', 8000);
}
// 止めて保存し、ファイル名を返す（保存できなければ空）。止まった返事が来ない時は、STOP_WAIT だけ待って、そこまでの分を保存する
const STOP_WAIT = 8000;
function stopRec() {
  const rec = S.rec;
  if (!rec) return Promise.resolve('');
  S.rec = null;
  markRec();
  paintBar();
  return new Promise((resolve) => {
    let saved = false;
    const done = () => {
      if (saved) return;
      saved = true;
      const blob = new Blob(rec.chunks, { type: rec.mimeType.split(';')[0] });
      const d = new Date(rec.start);
      const name = blob.size ? `meet'_${ymd(rec.start)}_${pad2(d.getHours())}${pad2(d.getMinutes())}.${rec.ext}` : '';
      if (!name) toast(rec.kind === 'audio' ? '録音できませんでした。もう一度、録音してください。' : '録画できませんでした。もう一度、録画してください。', 8000);
      else download(blob, name);
      if (DEBUG) window.__lastRecording = { size: blob.size, type: rec.mimeType, ms: Date.now() - rec.start, kind: rec.kind, w: rec.w, h: rec.h, blob };
      recCanvas = null; recCtx = null;
      resolve(name);
    };
    if (rec.ended || rec.mr.state === 'inactive') { done(); return; }   // 途中で止まっていた時も、そこまでの分を保存する
    rec.mr.onstop = done;
    setTimeout(done, STOP_WAIT);
    try { rec.mr.stop(); } catch (e) { done(); }
  });
}
function renderRec(now, force) {
  if (!recCtx || (!force && now - recDrawAt < 30)) return;
  recDrawAt = now;
  S.stage.render(recCtx, buildModel(now, 'rec'), null);
}

// ---------- BGM ----------
// 部屋に1曲だけ。だれが流しているかは部屋の状態 bgm: { owner, title, startedAt } で全員が見る。
// 曲のファイルは送らない。流している人の端末で鳴らした音を、声と同じ音の通り道で届ける（声の加工・口の動き・字幕は通らない）
const MUSIC_SVG = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 17.5V6l10-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg>';
const BGM = { file: null, track: null, vol: 20, loop: true };   // この端末で選んだ曲（ファイルか、用意した曲）・音量（%）・くり返す
// 用意した曲（app/sounds/bgm/）。名前はもとのファイル名から
const BGM_TRACKS = [
  '明るい_爽やか_オープニング向き', '明るい_おしゃれ_会議の後ろ向き', 'ゆるい_のほほん_日常', '考え中_とぼけた_なんだろう',
  'ゆるい_ぐだぐだ_ギャグ向き', '落ち着いた_ローファイ_トーク向き', 'ジングル_華やか_オープニング向き', '落ち着いた_ピアノ_エンディング向き'
].map((n, i) => {
  const [a, b, c] = n.split('_');
  return { title: `${a}・${b}（${c}）`, url: new URL(`../sounds/bgm/bgm${i + 1}.mp3`, import.meta.url).href };
});
function bgmTitle(name) { return String(name || '').replace(/\.[^.]+$/, '').slice(0, 40) || '曲'; }

// 用意した曲が読めないのは、曲ではなく通信のため
const BGM_LOAD_NG = '曲を読み込めませんでした。通信の具合を確かめて、もう一度、流してください。';

function playBgm() {
  if ((!BGM.file && !BGM.track) || !S.media || !S.room) return;
  stopBgmLocal();
  const el = new Audio();
  el.setAttribute('playsinline', '');
  el.preload = 'auto';
  el.loop = BGM.loop;
  const blob = !BGM.track;
  const url = blob ? URL.createObjectURL(BGM.file) : BGM.track.url;
  const title = blob ? bgmTitle(BGM.file.name) : BGM.track.title;
  el.src = url;
  const startedAt = Date.now();
  const mine = S.bgm = { el, url, blob, title, startedAt, seen: false, playing: false };
  watchBgm(mine);
  el.addEventListener('ended', () => { if (S.bgm === mine) stopBgmAll(); });
  try { S.media.playBgm(el, BGM.vol / 100); } catch (e) { console.warn(e); }
  // play() は押した手の中で呼ぶ（iPhone では、押した直後でないと鳴らない）
  el.play().then(() => {
    if (S.bgm !== mine) return;
    mine.playing = true;
    settleBgm(mine, { owner: S.myId, title, startedAt });
  }).catch((e) => {
    if (S.bgm !== mine) return;   // 待つ間に、止めた・別の曲にした
    console.warn(e);
    stopBgmLocal();
    clearMyBgm();
    toast(blob ? 'この曲のファイルは流せません。別のファイルを選んでください' : BGM_LOAD_NG, blob ? 3200 : 8000);
  });
  paintBgm();
}
// 自分の曲を部屋に書き、書いたあとの部屋を見て確かめる。同じ時にほかの人の曲が後から書かれていたら、自分の曲を止める
async function settleBgm(mine, row) {
  const ok = await S.room.setState({ bgm: row });
  if (S.bgm !== mine || !S.room) return;
  if (!ok) { stopBgmLocal(); return; }   // 部屋に出せなかったら、鳴らすのも止める
  const cur = await S.room.getState('bgm').catch(() => undefined);
  if (S.bgm !== mine || cur === undefined) return;
  mine.seen = true;   // ここから後に変わった分は、syncBgm が見る
  if (!cur || cur.owner !== row.owner || cur.startedAt !== row.startedAt) stopBgmLocal();
}
// 自分の曲が「いま流れている曲」に出ていたら消す（ほかの人が流している曲は消さない）
function clearMyBgm() {
  if (S.state.bgm && S.state.bgm.owner === S.myId && S.room) S.room.setState({ bgm: null }, true);
}
// 曲が進んでいるかを見張る。通信が切れるなどで進まなくなったら、表示を消して知らせる
function watchBgm(mine) {
  let last = -1, at = performance.now();
  const timer = setInterval(() => {
    if (S.bgm !== mine) { clearInterval(timer); return; }
    const now = performance.now(), t = mine.el.currentTime;
    if (t !== last || S.media.ac.state !== 'running') { last = t; at = now; return; }
    if (now - at < (mine.playing ? 6000 : 15000)) return;
    clearInterval(timer);
    stopBgmLocal();
    clearMyBgm();
    toast(mine.playing ? 'BGM が途中で止まりました。もう一度、流してください。' : BGM_LOAD_NG, 8000);
  }, 1000);
}
// この端末で鳴らしている曲を止める（部屋の状態は触らない）
function stopBgmLocal() {
  const b = S.bgm;
  if (!b) return;
  S.bgm = null;
  if (S.media) S.media.stopBgm();
  try { b.el.pause(); b.el.removeAttribute('src'); b.el.load(); } catch (e) { /* なし */ }
  if (b.blob) URL.revokeObjectURL(b.url);
  paintBgm();
}
// 全員の BGM を止める（だれが押してもよい）
function stopBgmAll() {
  stopBgmLocal();
  if (S.state.bgm && S.room) S.room.setState({ bgm: null }, S.state.bgm.owner === S.myId);
}
// 部屋の状態が変わったとき: ほかの人が新しい曲を流した・だれかが止めたら、自分の曲を止める
function syncBgm() {
  const b = S.bgm;
  if (!b) return;
  const cur = S.state.bgm;
  const same = cur && cur.owner === S.myId && cur.startedAt === b.startedAt;
  if (!b.seen) { if (same) b.seen = true; return; }   // 書いた曲がまだ届いていないあいだは待つ
  if (!same) stopBgmLocal();
}
function bgmLabel() {
  const cur = S.state.bgm;
  if (!cur) return '';
  return `♪ ${cur.title || '曲'}（${personName(cur.owner) || '?'}）`;
}
function paintBgm() {
  if (S.screen !== 'meet') return;
  const on = !!S.state.bgm;
  const b = $('#c-bgm');
  if (b) b.classList.toggle('on', on);
  const pill = $('#bgmpill');
  if (pill) { pill.hidden = !on; pill.textContent = bgmLabel(); pill.title = bgmLabel(); }
  paintBgmDialog();
}

function openBgmDialog() {
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2>BGM</h2>
    <div class="lead">選んだ曲を、参加している全員に流します。録画にも入ります。曲のファイルは送らず、この端末で鳴らした音だけが届きます。</div>
    <div class="bgm-now" id="bgm-now"></div>
    <div class="lbl">用意した曲（押すと流れます）</div>
    <div class="bgm-list" id="bgm-list">${BGM_TRACKS.map((t, i) => `<button type="button" class="btn" data-bt="${i}">${MUSIC_SVG}<span>${esc(t.title)}</span></button>`).join('')}</div>
    <div class="lbl">ファイルを選ぶ</div>
    <div class="bgm-file"><label class="btn" for="bgm-in">${MUSIC_SVG}曲を選ぶ</label><span id="bgm-fn"></span>
      <input type="file" id="bgm-in" class="vh" accept="audio/*"></div>
    <label class="lbl" for="bgm-vol" style="margin-top:18px">音量 <b id="bgm-vv"></b></label>
    <input type="range" id="bgm-vol" min="0" max="100" step="1" value="${BGM.vol}" style="--p:${BGM.vol}%">
    <div class="bgm-loop"><span id="bgm-loop-l">くり返す</span><button type="button" class="sw ${BGM.loop ? 'on' : ''}" id="bgm-loop" role="switch" aria-checked="${BGM.loop}" aria-labelledby="bgm-loop-l"></button></div>
    <div class="rnote">YouTube に載せるなら、使ってよい曲（著作権フリーなど）を選んでください</div>
    <div class="acts" style="margin-top:22px">
      <button type="button" class="btn ghost" id="b-bstop">${icon('stop')}止める</button>
      <button type="button" class="btn" id="b-bclose">閉じる</button>
      <button type="button" class="btn pri" id="b-bplay">${icon('play')}流す</button>
    </div>`);
  $('#bgm-in', scrim).addEventListener('change', (ev) => {
    const f = ev.target.files && ev.target.files[0];
    if (f) { BGM.file = f; BGM.track = null; }
    paintBgmDialog();
  });
  const vol = $('#bgm-vol', scrim);
  vol.addEventListener('input', () => {
    BGM.vol = Number(vol.value);
    vol.style.setProperty('--p', `${BGM.vol}%`);
    if (S.bgm && S.media) S.media.setBgmVolume(BGM.vol / 100);
    paintBgmDialog();
  });
  $('#bgm-loop', scrim).addEventListener('click', (ev) => {
    BGM.loop = !BGM.loop;
    ev.currentTarget.classList.toggle('on', BGM.loop);
    ev.currentTarget.setAttribute('aria-checked', BGM.loop);
    if (S.bgm) S.bgm.el.loop = BGM.loop;
  });
  $('#b-bplay', scrim).addEventListener('click', () => { BGM.track = null; playBgm(); });
  $('#bgm-list', scrim).addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-bt]');
    if (!b) return;
    BGM.track = BGM_TRACKS[Number(b.dataset.bt)];
    playBgm();   // 押した手の中で鳴らす（iPhone のため）
  });
  $('#b-bstop', scrim).addEventListener('click', stopBgmAll);
  $('#b-bclose', scrim).addEventListener('click', () => closeDialog());
  paintBgmDialog();
}
function paintBgmDialog() {
  const now = $('#bgm-now');
  if (!now) return;
  const wait = S.bgm && !(S.state.bgm && S.state.bgm.startedAt === S.bgm.startedAt);   // 押した曲が、まだ流れ始めていない
  now.textContent = wait ? `読み込み中：♪ ${S.bgm.title}` : S.state.bgm ? `いま流れている曲：${bgmLabel()}` : 'いま流れている曲はありません';
  now.classList.toggle('on', wait || !!S.state.bgm);
  $('#bgm-fn').textContent = BGM.file ? BGM.file.name : '曲を選んでいません';
  $('#bgm-vv').textContent = `${BGM.vol}%`;
  $('#b-bplay').disabled = !BGM.file;
  $('#b-bstop').disabled = !S.state.bgm && !S.bgm;
  const cur = S.state.bgm;
  $$('#bgm-list [data-bt]').forEach((b) => b.classList.toggle('on', !!cur && cur.title === BGM_TRACKS[Number(b.dataset.bt)].title));
}

// ---------- 音の設定 ----------
const CAN_SINK = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
function remoteVol() { return getVol(SND_KEYS.remote, 100); }
// ほかの人の声の <audio> に、音量と出口（スピーカー）を当てる
function applyRemoteAudio(el) {
  el.volume = remoteVol() / 100;
  const spk = getPref(SND_KEYS.spk, '');
  if (CAN_SINK && spk) el.setSinkId(spk).catch(() => {});
}
function openSoundDialog() {
  const m = S.media;
  if (!m) return;
  const sw = (id, on, label) => `<div class="snd-sw"><span id="${id}-l">${label}</span><button type="button" class="sw ${on ? 'on' : ''}" id="${id}" role="switch" aria-checked="${on}" aria-labelledby="${id}-l"></button></div>`;
  const rng = (id, v, max, label, unit) => `<label class="lbl snd-l" for="${id}">${label} <b id="${id}-v">${v}${unit}</b></label>
    <input type="range" class="snd-r" id="${id}" min="0" max="${max}" step="1" value="${v}" style="--p:${(v / max) * 100}%">`;
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2>音の設定</h2>
    <label class="lbl" for="snd-mic">マイク</label>
    <select class="input snd-sel" id="snd-mic"></select>
    <div class="meter snd-meter" id="snd-meter">${METER_H.map((h) => `<i style="height:${30 + h * 2.6}%"></i>`).join('')}</div>
    ${rng('snd-gain', Math.round(m.inGainV * 100), 200, 'マイクの音量', '%')}
    ${sw('snd-ns', m.ns, '雑音を抑える')}
    <div class="snd-note">スピーカーで聞くときはオンにしてください（音が回るのを防ぎます）</div>
    <label class="lbl" for="snd-spk" style="margin-top:14px">スピーカー</label>
    ${CAN_SINK ? '<select class="input snd-sel" id="snd-spk"></select>' : '<div class="snd-note">この端末では選べません</div>'}
    ${rng('snd-rv', remoteVol(), 100, '相手の声の音量', '%')}
    <div class="box mg"><label class="ve-sl"><div class="t"><span>口の反応</span></div>
      <input type="range" id="in-mouth" min="0" max="100" step="1">
      <div class="ends"><span>鈍い</span><span>敏感</span></div></label>
      <div class="mg-n">キーボードの音などで口が動くときは、鈍いほうへ動かしてください。</div></div>
    <div class="box mg"><label class="ve-sl"><div class="t"><span>瞬きの反応</span></div>
      <input type="range" id="in-blink" min="0" max="100" step="1">
      <div class="ends"><span>鈍い</span><span>敏感</span></div></label>
      <div class="mg-n">目を閉じたままになりやすいときは、鈍いほうへ動かしてください。</div></div>
    ${sw('snd-mon', m.monitorOn, '自分の声を聞く')}
    <div class="snd-note">ヘッドホンで聞いてください。スピーカーだと音が回ります</div>
    ${sw('snd-cc', S.captionsOn, '字幕')}
    <div class="acts" style="margin-top:18px"><button type="button" class="btn pri" id="b-sndok">閉じる</button></div>`, () => { cancelAnimationFrame(meterRaf); });
  // マイクとスピーカーの一覧（名前は、マイクを許可したあとで読める）
  const fill = async () => {
    let list = [];
    try { list = await navigator.mediaDevices.enumerateDevices(); } catch (e) { /* なし */ }
    const mics = list.filter((d) => d.kind === 'audioinput');
    const cur = m.currentMicId();
    $('#snd-mic', scrim).innerHTML = (mics.length ? mics : [{ deviceId: '', label: '' }]).map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc(d.label || `マイク ${i + 1}`)}</option>`).join('');
    if (CAN_SINK) {
      const outs = list.filter((d) => d.kind === 'audiooutput');
      const spk = getPref(SND_KEYS.spk, '');
      $('#snd-spk', scrim).innerHTML = (outs.length ? outs : [{ deviceId: '', label: '' }]).map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === spk ? 'selected' : ''}>${esc(d.label || `スピーカー ${i + 1}`)}</option>`).join('');
    }
  };
  fill();
  $('#snd-mic', scrim).addEventListener('change', async (ev) => {
    try { await m.switchMic({ deviceId: ev.target.value }); toast('マイクを替えました'); } catch (e) { console.warn(e); toast('このマイクを使えません'); fill(); }
  });
  if (CAN_SINK) {
    $('#snd-spk', scrim).addEventListener('change', async (ev) => {
      const id = ev.target.value;
      try {
        await m.setSpeaker(id);
        S.remote.forEach((r) => { if (r.audio) r.audio.setSinkId(id).catch(() => {}); });
      } catch (e) { console.warn(e); toast('このスピーカーを使えません'); }
    });
  }
  const bindRange = (id, unit, fn) => {
    const r = $(`#${id}`, scrim);
    r.addEventListener('input', () => {
      const v = Number(r.value);
      r.style.setProperty('--p', `${(v / Number(r.max)) * 100}%`);
      $(`#${id}-v`, scrim).textContent = `${v}${unit}`;
      fn(v);
    });
  };
  bindRange('snd-gain', '%', (v) => m.setInputGain(v / 100));
  bindRange('snd-rv', '%', (v) => { setPref(SND_KEYS.remote, v); S.remote.forEach((r) => { if (r.audio) r.audio.volume = v / 100; }); });
  const toggle = (id, fn) => $(`#${id}`, scrim).addEventListener('click', (ev) => {
    const b = ev.currentTarget;
    const on = !b.classList.contains('on');
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on);
    fn(on);
  });
  toggle('snd-ns', async (on) => { try { await m.switchMic({ ns: on }); } catch (e) { console.warn(e); toast('切り替えられませんでした'); } });
  toggle('snd-mon', (on) => m.setMonitor(on));
  toggle('snd-cc', (on) => { S.captionsOn = on; paintBar(); });
  // 口の反応（「声を調整」から移した。覚え方は同じ）
  const mi = $('#in-mouth', scrim);
  mi.value = S.mouth; mi.style.setProperty('--p', `${S.mouth}%`);
  mi.addEventListener('input', () => { setMouth(Number(mi.value), true); mi.style.setProperty('--p', `${S.mouth}%`); });
  const bi = $('#in-blink', scrim);
  bi.value = S.blink; bi.style.setProperty('--p', `${S.blink}%`);
  bi.addEventListener('input', () => { setBlink(Number(bi.value), true); bi.style.setProperty('--p', `${S.blink}%`); });
  $('#b-sndok', scrim).addEventListener('click', () => closeDialog());
  // マイクの入力レベル
  let meterRaf = 0;
  const bars = $$('#snd-meter i', scrim);
  const loop = () => {
    const db = 20 * Math.log10(m.rms() + 1e-9);
    const lit = Math.max(0, Math.min(bars.length, Math.round((db + 60) / 2.5)));
    bars.forEach((b, i) => b.classList.toggle('on', i < lit));
    meterRaf = requestAnimationFrame(loop);
  };
  loop();
}

// ---------- 効果音 ----------
// 押した人の端末で鳴らし、BGM と同じ通り道で全員に届ける（録画にも入る。声の加工・口の動き・字幕は通らない）。重ねて鳴らせる
const SE_SVG = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/></svg>';
const SE_LIST = ['ピンポーン！', 'キラキラ', 'ズビシ', 'ぶぶー', 'ジャン！', 'ズーン'].map((label, i) => ({ label, url: new URL(`../sounds/se/se${i + 1}.mp3`, import.meta.url).href }));
const SE = { vol: 70, bufs: [], ready: [] };   // bufs: 読んでいる途中か、読めた物 / ready: 読み込みが済んだ物（読めなかった物も含む）
// 窓を開いたときに、6つとも読み込んでおく（押してすぐ鳴るように）。前に読めなかった物は読み直す
function loadSe(only) {
  if (!S.media) return;
  SE_LIST.forEach((s, i) => {
    if (SE.bufs[i] || (only != null && only !== i)) return;
    SE.ready[i] = false;
    SE.bufs[i] = withTimeout(fetch(s.url).then((r) => r.arrayBuffer())).then((ab) => S.media.ac.decodeAudioData(ab)).catch((e) => { console.warn(e); SE.bufs[i] = null; return null; });
    SE.bufs[i].then(() => { SE.ready[i] = true; paintSe(); });
  });
  paintSe();
}
// 読み込みが済むまでは押せない（待つ間に押した分が、あとでまとめて鳴らないように）
function paintSe() {
  const box = $('#se-grid');
  if (!box) return;
  $$('[data-se]', box).forEach((b) => { b.disabled = !SE.ready[Number(b.dataset.se)]; });
  $('#se-load').hidden = SE_LIST.every((s, i) => SE.ready[i]);
}
async function playSe(i) {
  if (!S.media) return;
  if (SE.bufs[i] && !SE.ready[i]) return;   // 読み込みの途中
  const at = performance.now();
  loadSe(i);
  const buf = await SE.bufs[i];
  if (!S.media) return;
  if (!buf) { toast('この効果音を鳴らせませんでした。もう一度押すと、読み込み直します。'); return; }
  if (performance.now() - at > 2000) return;   // 読み直しに時間がかかった時は、遅れて鳴らさない（また押せるようになる）
  S.media.playSe(buf, SE.vol / 100);
}
function openSeDialog() {
  loadSe();
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="閉じる">${icon('close')}</button>
    <h2>効果音</h2>
    <div class="lead">押すと、参加している全員に聞こえます。録画にも入ります。続けて押せます。</div>
    <div class="se-load" id="se-load" role="status">読み込み中</div>
    <div class="se-grid" id="se-grid">${SE_LIST.map((s, i) => `<button type="button" class="btn" data-se="${i}">${esc(s.label)}</button>`).join('')}</div>
    <label class="lbl" for="se-vol" style="margin-top:18px">音量 <b id="se-vv">${SE.vol}%</b></label>
    <input type="range" id="se-vol" min="0" max="100" step="1" value="${SE.vol}" style="--p:${SE.vol}%">
    <div class="rnote" style="margin-top:12px">YouTube に載せるなら、使ってよい音（著作権フリーなど）か確かめてください</div>
    <div class="acts" style="margin-top:14px"><button type="button" class="btn" id="b-seclose">閉じる</button></div>`);
  paintSe();
  $('#se-grid', scrim).addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-se]');
    if (b) playSe(Number(b.dataset.se));
  });
  const vol = $('#se-vol', scrim);
  vol.addEventListener('input', () => {
    SE.vol = Number(vol.value);
    vol.style.setProperty('--p', `${SE.vol}%`);
    $('#se-vv', scrim).textContent = `${SE.vol}%`;
  });
  $('#b-seclose', scrim).addEventListener('click', () => closeDialog());
}

// ---------- 弾幕 ----------
// 送った字を、全員の舞台に出す（録画にも入る）。色は受け取った側で、送った人のキャラから決める
const DM_SVG = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6.5h11M3.5 12h11M8 17.5h12M4 6.5h1.5M18 12h2.5M3.5 17.5H5"/></svg>';
const DM_PRESETS = ['草', '8888', 'それな', '！？'];
function savedDmKind() { try { return localStorage.getItem('ck-dm') || ''; } catch (e) { return ''; } }
// 送れたら true
function sendDanmaku(text, kind) {
  const d = cleanDanmaku({ text, kind });
  if (!d || !S.mesh) return false;
  S.mesh.broadcast({ t: 'dm', text: d.text, kind: d.kind }, true);
  S.danmaku.add(d, colorOf(S.myId));
  return true;
}
function setupDanmaku() {
  const box = $('#dm'), inp = $('#dm-in'), btn = $('#c-dm');
  let kind = (DM_KINDS.find((k) => k.id === savedDmKind()) || DM_KINDS[0]).id;
  const paint = () => $$('[data-dk]', box).forEach((b) => {
    b.classList.toggle('on', b.dataset.dk === kind);
    b.setAttribute('aria-pressed', b.dataset.dk === kind);
  });
  // 小さくたたむ（1段だけにして、舞台をその分だけ上に縮める）。縦の携帯では舞台の下に出るので、たたまない（CSS で、いつも広げた形）
  const fold = $('#dm-fold');
  let folded = true;
  const paintFold = () => {
    box.classList.toggle('fold', folded);
    document.body.classList.toggle('dm-s', folded && !box.hidden);
    fold.textContent = folded ? `出し方：${DM_KINDS.find((k) => k.id === kind).label}` : 'たたむ';
    fold.setAttribute('aria-expanded', !folded);
    fitStage();
  };
  const open = (on) => {
    box.hidden = !on;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-expanded', on);
    if (!on) inp.blur();
    else if (!touchUi()) inp.focus();   // 携帯では、定型ボタンだけ使うときにキーボードが出ないように
    paintFold();
  };
  const sendTyped = () => { if (sendDanmaku(inp.value, kind)) inp.value = ''; };
  btn.setAttribute('aria-expanded', 'false');
  btn.addEventListener('click', () => open(box.hidden));
  inp.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;   // 変換を確定する Enter では送らない
    ev.preventDefault();
    if (!ev.repeat) sendTyped();
  });
  box.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && !ev.isComposing) { open(false); btn.focus(); } });
  // ボタンを押しても打つ欄から離れない（携帯のキーボードが閉じず、続けて打てる）
  box.addEventListener('mousedown', (ev) => { if (ev.target.closest('button')) ev.preventDefault(); });
  box.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    if (b.id === 'dm-go') sendTyped();
    else if (b === fold) { folded = !folded; paintFold(); }
    else if (b.dataset.dt) sendDanmaku(b.dataset.dt, kind);
    else if (b.dataset.dk) {
      kind = b.dataset.dk;
      setPref('ck-dm', kind);
      paint();
    }
  });
  // iPhone はキーボードが出ても画面の高さが変わらないので、隠れる高さを測って、欄をその上に逃がす（CSS の --kb）
  const vv = window.visualViewport;
  if (vv) {
    const fit = () => {
      const kb = document.activeElement === inp && vv.scale < 1.05 ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
      box.style.setProperty('--kb', `${Math.round(kb)}px`);
      box.classList.toggle('kb', kb > 80);
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    inp.addEventListener('focus', fit);
    inp.addEventListener('blur', fit);
  }
  paint();
}

// ---------- 5 退室 ----------
// 録画中や発言がある時は、読み込み直す・タブを閉じる・別のページへ移る前に、ブラウザの確認を出す
window.addEventListener('beforeunload', (ev) => {
  if (S.screen !== 'meet' || (!S.rec && !S.transcript.length)) return;
  ev.preventDefault();
  ev.returnValue = '';
});

// 会議中は履歴に1つ足しておき、「戻る」（携帯で横に払う動きも）で会議から抜けずに、退室の窓を出す
let backGuard = false;
function guardBack() { backGuard = true; history.pushState({ meet: 1 }, ''); }
window.addEventListener('popstate', () => {
  if (!backGuard || S.screen !== 'meet') return;
  history.pushState({ meet: 1 }, '');
  if (S.transcript.length) askLeave(); else confirmLeave();
});
function unguardBack() {
  if (!backGuard) return;
  backGuard = false;
  history.back();   // 足した分を戻す
}

// 発言があれば文字起こしの窓、録画中（録音中）なら確かめる窓を出す。どちらも無ければ、すぐに出る
function askLeave() {
  if (!S.transcript.length) {
    if (S.rec) confirmLeave(); else leaveNow(false);
    return;
  }
  const lines = S.transcript.slice(0, 6);
  const mins = Math.max(1, Math.round(elapsedMs() / 60000));
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="会議にもどる">${icon('close')}</button>
    <h2>文字起こしを保存しますか</h2>
    <div class="lead">退室する前に、この会議の発言をファイルに保存できます。</div>
    <div class="lbl">保存の形式</div>
    <div class="fmt"><div class="ic">${icon('file')}</div><div class="t">テキスト（.txt）</div><div class="fn">${esc(transcriptName())}</div></div>
    <div class="lbl">内容の見本</div>
    <div class="prev ${S.transcript.length > 6 ? 'more' : ''}">${lines.map((l) => `<div class="r"><span class="tm">${hhmm(l.t)}</span><span class="nm">${esc(l.name)}</span><span>${esc(l.text)}</span></div>`).join('')}</div>
    <div class="meta">全 ${S.transcript.length} 件の発言・${mins} 分</div>
    <div class="acts">${S.rec ? `<div class="l">${S.rec.kind === 'audio' ? '録音' : '録画'}は止めて、ファイルに保存します</div>` : ''}
      <button type="button" class="btn ghost" id="b-nosave">保存しないで出る</button>
      <button type="button" class="btn pri" id="b-save">${icon('save')}保存する</button></div>`);
  $('#b-nosave', scrim).addEventListener('click', () => leaveNow(false));
  $('#b-save', scrim).addEventListener('click', () => leaveNow(true));
}

function confirmLeave() {
  const scrim = openDialog(`
    <button type="button" class="x" aria-label="会議にもどる">${icon('close')}</button>
    <h2>退室しますか</h2>
    <div class="lead">${S.rec ? `${S.rec.kind === 'audio' ? '録音' : '録画'}は止めて、ファイルに保存します。` : 'この会議から出ます。'}</div>
    <div class="acts"><button type="button" class="btn ghost" id="b-lstay">会議にもどる</button>
      <button type="button" class="btn pri" id="b-lgo">退室する</button></div>`);
  $('#b-lstay', scrim).addEventListener('click', () => closeDialog());
  $('#b-lgo', scrim).addEventListener('click', () => leaveNow(false));
}

async function leaveNow(save) {
  if (S.leaving) return;
  S.leaving = true;
  closeDialog();
  const names = [save ? saveTranscript() : ''];
  if (S.rec) names.push(await stopRec());
  toastSaved(names.filter(Boolean));
  if (S.share) stopShare();
  if (S.bgm) stopBgmAll();
  stopCaptions();
  if (S.mesh) S.mesh.closeAll();
  S.remote.forEach((r) => { if (r.audio) { r.audio.srcObject = null; r.audio.remove(); } });
  S.remote.clear();
  releaseMe();
  if (S.room) { const r = S.room; S.room = null; r.leave(); }   // 返事は待たない（通信が止まっていても、マイクを切って出られるように）
  if (S.media) { S.media.close(); S.media = null; }
  document.body.classList.remove('meeting', 'dm-s');
  document.documentElement.classList.remove('meeting');
  S.screen = 'left';
  S.leaving = false;
  unguardBack();
  app.innerHTML = topBar() + `<div class="entry"><div class="col"><div class="card" style="min-height:0">
    <h1>退室しました</h1><div class="lead">おつかれさまでした。</div>
    <div class="lbtns"><a class="btn" href="${esc(roomUrl(S.roomId))}">もう一度入る</a>
    <a class="btn pri" href="${esc(location.pathname)}">新しい部屋を作る${icon('arrow')}</a></div></div></div></div>`;
}

// ---------- 毎コマの仕事 ----------
const faceCanvas = document.createElement('canvas');
faceCanvas.width = 320; faceCanvas.height = 180;
const faceCtx = faceCanvas.getContext('2d', { willReadFrequently: true });
let faceAt = 0, sendAt = 0, lastFrame = 0;

function tick() {
  const now = performance.now();
  if (now - lastFrame < 12) return;
  lastFrame = now;
  const m = S.media;
  if (m) {
    const rms = m.micOn ? m.rms() : 0;
    S.lastRms = rms;
    if (m.hasCamera && m.video && m.video.readyState >= 2 && now - faceAt > 70) {
      faceAt = now;
      faceCtx.drawImage(m.video, 0, 0, 320, 180);
      const r = detectFace(faceCanvas);
      if (r) S.anim.setFace(r);
    }
    const st = S.anim.update(now, rms);
    S.myState = st;
    if (st.mouth > 0 && m.micOn) S.myTalkAt = now;
  }
  if (S.screen === 'prep') drawPrep(now);
  if (S.screen === 'meet' && m) {
    if (now - sendAt >= 50 && S.mesh) {
      sendAt = now;
      const st = S.myState, f3 = (x) => Math.round(x * 1000) / 1000;
      S.mesh.broadcast({ t: 'f', m: st.mouth, e: st.eyesShut ? 1 : 0, r: f3(st.roll), y: f3(st.yaw), p: f3(st.pitch), c: S.char, mic: m.micOn, lv: f3(S.lastRms) });
    }
    const model = buildModel(now, 'view');
    S.stage.update(model, now);
    if (!document.hidden) S.stage.render(stageCtx, model, { drag });
    renderRec(now);
    const el = elapsedText();
    $$('.elapsed').forEach((e) => { if (e.textContent !== el) e.textContent = el; });
    paintCaps();
    if (S.rec) { const rt = $('#rectime'); if (rt) rt.textContent = mmss(Date.now() - S.rec.start); }
  }
}
function rafLoop() { if (!document.hidden) tick(); requestAnimationFrame(rafLoop); }
requestAnimationFrame(rafLoop);
try {
  const w = new Worker(new URL('./tick-worker.js', import.meta.url));
  w.onmessage = () => { if (document.hidden) { tick(); pulse(); } };
} catch (e) { /* 裏に回ると動きが遅くなるだけ */ }

// ---------- 始まり ----------
async function boot() {
  window.__ckStarted = true;   // ここまで来れば部品は読めている（index.html の知らせを止める）
  if (history.state && history.state.meet) history.back();   // 会議中に読み込み直した時に残る、「戻る」よけの分
  setMouth(savedMouth(), false);
  setBlink(savedBlink(), false);
  try {
    S.db = await withTimeout(getDb());
  } catch (e) {
    console.warn(e);
    // DOMException は、端末のデータの保存を開けなかった時。ほかは通信のため
    const [title, lead] = e instanceof DOMException
      ? ['この端末にデータを保存できません', 'ブラウザの設定で、このページのデータの保存を許可して、読み込み直してください。']
      : ['会議のサーバに接続できません', '通信の具合を確かめて、ページを読み込み直してください。'];
    app.innerHTML = topBar() + `<div class="entry"><div class="col"><div class="card" style="min-height:0"><h1>${title}</h1><div class="lead">${lead}</div></div></div></div>`;
    return;
  }
  const swept = cleanupOldRooms(S.db);
  syncClock();
  let v = null;
  try { v = await withTimeout(S.db.get('defaults/v')); } catch (e) { console.warn('[キャラ会議] 声の初期値を読めないため、既定の声を使います', e); }
  S.defaults = cleanDefaults(v);
  S.char = savedChar();
  S.voice = cleanVoice(S.defaults[S.char]);
  const asked = (params.get('room') || '').trim();
  if (!asked) { showCreate(false); return; }
  if (S.roomId && S.roomId !== asked) {   // 直した名前を URL にも（読み込み直しやコピーのため）
    const u = new URL(location.href);
    u.searchParams.set('room', S.roomId);
    history.replaceState(null, '', u.href);
  }
  await Promise.race([swept, new Promise((r) => setTimeout(r, 3000))]);   // 期限の過ぎた部屋を片付けてから見る（消える部屋の、招待の画面を出さないように）
  showInvite();   // 部屋の名前として読めない時は「この部屋は見つかりません」
}

if (DEBUG) {
  window.ckDebug = {
    S,
    caption: (text, final = true) => {
      const id = `${S.myId}-dbg-${Date.now()}`;
      onCaption(S.myId, id, text, final);
      if (S.mesh) S.mesh.broadcast({ t: 'cap', id, text, final }, true);
    },
    peers: () => Array.from(S.mesh ? S.mesh.peers.values() : []).map((p) => ({ id: p.id, conn: p.pc.connectionState, dc: p.dc.readyState })),
    remote: () => Array.from(S.remote.entries()).map(([id, r]) => ({ id, name: personName(id), char: r.char, mouth: r.st && r.st.mouth, mic: r.mic, ageMs: Math.round(performance.now() - r.at), hasAudio: !!r.audio, hasShare: !!r.shareVideo })),
    order: () => orderedIds().map(personName),
    startRec, stopRec, startShare, stopShare, openRecDialog, recTypes,
    BGM, BGM_TRACKS, playBgm, stopBgmAll, openBgmDialog, SE, playSe, openSeDialog, openSoundDialog,
    layout: () => Array.from(S.stage.anim.entries()).map(([id, a]) => ({ name: personName(id), x: Math.round(a.target.x), w: Math.round(a.target.w), bottom: a.target.bottom }))
  };
}

boot();
