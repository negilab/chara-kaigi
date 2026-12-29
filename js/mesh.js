// WebRTC のメッシュ（全員と1本ずつつなぐ）。つなぎ役との伝言は sendSignal / handleSignal で受け渡す。
// 最初の申し込みは、id の小さいほうだけが出す（両方から出すとぶつかり、画面共有中に入った人などとつながらなかったため）。
// つながったあとの申し込み（画面共有を始める・止める）のぶつかりは「perfect negotiation」の手順でさばく（id の大きいほうが譲る）。
// つながらない・切れたままの時は、新しくつなぎ直す。やり直すのも id の小さいほうで、大きいほうは again の伝言で頼む。
// n はつなぎ直しの番号。伝言に付けて、前の番号の遅れて届いた伝言を捨てる。
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
const WAIT = [8000, 12000, 20000];   // つながるのを待つ長さ（1回目・2回目・3回目から。ミリ秒）
const CUT_WAIT = 1500;               // はっきり切れた時に、つなぎ直すまでの間
const TROUBLE = 12000;               // これより長くつながらなければ、画面に知らせる

class Peer {
  constructor(mesh, peerId) {
    this.mesh = mesh;
    this.id = peerId;
    this.polite = mesh.myId > peerId;
    this.n = 0;
    this.pc = null;
    this.badAt = performance.now();   // つながっていない間の始まり（つながっていれば 0）
    this.tryAt = this.badAt;          // 最後につなぎ始めた時
    this.tries = 0;
    this.open(this.polite ? 0 : mesh.nextNum(peerId));
  }

  // 新しくつなぎ始める（前のつながりがあれば閉じる）
  open(n) {
    this.close();
    const { mesh, id: peerId } = this;
    this.n = n;
    this.tryAt = performance.now();
    this.begun = !this.polite;   // 譲る側は、相手の最初の申し込みが届くまで自分からは申し込まない
    this.ignoreOffer = false;
    this.pendingCands = [];
    this.jobs = Promise.resolve();   // つなぐ手続きは1つずつ順番に（申し込みを作る途中に、相手の返事や申し込みが割り込まないように）
    this.shareSender = null;
    const pc = this.pc = new RTCPeerConnection({ iceServers: ICE });
    // 両側で同じ番号の通り道を作る（申し込みの順番に関係なくつながる）
    this.dc = pc.createDataChannel('ck', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
    this.cc = pc.createDataChannel('ck-r', { negotiated: true, id: 1, ordered: true });
    [this.dc, this.cc].forEach((ch) => {
      ch.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } mesh.h.onData(peerId, m); };
      ch.onopen = () => { if (ch === this.cc) mesh.h.onOpen(peerId); };
    });
    if (mesh.audioTrack) pc.addTrack(mesh.audioTrack, mesh.audioStream);
    if (mesh.shareTrack) this.shareSender = pc.addTrack(mesh.shareTrack, mesh.shareStream);
    // 手続きの途中に起きた分は、手続きが終わって落ち着いた時に、ブラウザがもう一度知らせてくれる
    pc.onnegotiationneeded = () => this.run(async () => {
      if (!this.begun || pc.signalingState !== 'stable') return;
      await pc.setLocalDescription();
      this.sendDesc(pc, this.n);
    });
    pc.onicecandidate = ({ candidate }) => {
      if (candidate && pc === this.pc) mesh.sendSignal(peerId, { n: this.n, cand: candidate.toJSON() });
    };
    pc.ontrack = (ev) => mesh.h.onTrack(peerId, ev.track, ev.streams[0] || new MediaStream([ev.track]));
    pc.onconnectionstatechange = () => { if (pc === this.pc) mesh.h.onState(peerId, pc.connectionState); };
  }

  // 手続きを順番待ちに入れる。待つ間に閉じた・つなぎ直した時は、やらない
  run(job) {
    const pc = this.pc;
    this.jobs = this.jobs.then(() => (pc !== this.pc || pc.signalingState === 'closed' ? null : job()))
      .catch((e) => { if (pc === this.pc) console.warn('[キャラ会議] つなぐ手続きでつまずきました', e); });
  }
  sendDesc(pc, n) {
    const d = pc.localDescription;
    this.mesh.sendSignal(this.id, { n, desc: { type: d.type, sdp: d.sdp } });
  }

  handle(msg) {
    if (msg.again != null) {
      // つなぎ直した直後に、前の番号のことを頼まれた分は、もう済んでいる
      if (!this.polite && !(msg.again < this.n && performance.now() - this.tryAt < 5000)) this.open(this.mesh.nextNum(this.id));
      return;
    }
    if (this.polite && msg.desc && msg.desc.type === 'offer' && msg.n > this.n) {
      if (this.n) this.open(msg.n); else this.n = msg.n;
    }
    if (msg.n != null && msg.n !== this.n) return;
    const { pc, n } = this;
    this.run(async () => {
      if (msg.desc) {
        const desc = msg.desc;
        this.ignoreOffer = !this.polite && desc.type === 'offer' && pc.signalingState !== 'stable';
        if (this.ignoreOffer) return;
        this.begun = true;
        await pc.setRemoteDescription(desc);
        const cands = this.pendingCands.splice(0);
        for (const c of cands) await pc.addIceCandidate(c).catch(() => {});
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          this.sendDesc(pc, n);
        }
      } else if (msg.cand) {
        if (!pc.remoteDescription) { if (!this.ignoreOffer) this.pendingCands.push(msg.cand); return; }
        try { await pc.addIceCandidate(msg.cand); } catch (e) { if (!this.ignoreOffer) throw e; }
      }
    });
  }

  // 1秒ごと: つながっているかを見て、だめならつなぎ直す
  check(now) {
    const st = this.pc.connectionState;
    if (st === 'connected' && this.cc.readyState === 'open') { this.badAt = 0; this.tries = 0; return; }
    if (!this.badAt) this.badAt = now;
    const cut = st === 'failed' || st === 'closed' || this.cc.readyState === 'closed';
    const wait = cut && !this.tries ? CUT_WAIT : WAIT[Math.min(this.tries, WAIT.length - 1)] + (this.polite ? 1500 : 0);
    if (now - Math.max(this.badAt, this.tryAt) < wait) return;
    this.tries++;
    this.tryAt = now;
    if (this.polite) this.mesh.sendSignal(this.id, { again: this.n });
    else this.open(this.mesh.nextNum(this.id));
  }

  send(obj, reliable) {
    const ch = reliable ? this.cc : this.dc;
    if (ch.readyState === 'open') { try { ch.send(JSON.stringify(obj)); } catch (e) { /* なし */ } }
  }

  close() { if (this.pc) { try { this.pc.close(); } catch (e) { /* なし */ } } }
}

export class Mesh {
  // handlers: { onData(id, msg), onTrack(id, track, stream), onOpen(id), onState(id, state), onTrouble(ids) }
  // onTrouble: しばらくつながっていない相手の一覧（1秒ごと。いなければ空）
  constructor(myId, sendSignal, handlers) {
    this.myId = myId;
    this.sendSignal = sendSignal;
    this.h = handlers;
    this.peers = new Map();
    this.nums = new Map();   // 相手ごとの、つなぎ直しの番号（相手がいったん抜けて戻っても続きから）
    this.early = new Map();  // 名簿に載る前に届いた伝言
    this.audioTrack = null; this.audioStream = null;
    this.shareTrack = null; this.shareStream = null;
    this.timer = setInterval(() => this.check(), 1000);
  }
  setAudio(track) { this.audioTrack = track; this.audioStream = new MediaStream([track]); }
  nextNum(id) { const n = (this.nums.get(id) || 0) + 1; this.nums.set(id, n); return n; }
  check() {
    const now = performance.now();
    this.peers.forEach((p) => p.check(now));
    if (this.h.onTrouble) this.h.onTrouble(Array.from(this.peers.values()).filter((p) => p.badAt && now - p.badAt > TROUBLE).map((p) => p.id));
  }

  // 今いる人の一覧に合わせて、つなぐ・切る
  sync(ids) {
    const want = new Set(ids.filter((id) => id !== this.myId));
    want.forEach((id) => {
      if (this.peers.has(id)) return;
      const p = new Peer(this, id);
      this.peers.set(id, p);
      const msgs = this.early.get(id) || [];
      this.early.delete(id);
      msgs.forEach((m) => p.handle(m));
    });
    Array.from(this.peers.keys()).forEach((id) => { if (!want.has(id)) this.drop(id); });
  }
  drop(id) {
    const p = this.peers.get(id);
    if (p) { p.close(); this.peers.delete(id); }
  }
  handleSignal(from, msg) {
    const p = this.peers.get(from);
    if (p) { p.handle(msg); return; }
    // 名簿より先に伝言が届いた人の分は、名簿に載るまで取っておく（載る前につなぐと、古い名簿が届いた時に切ってしまうため）
    if (msg.again != null) return;                  // 載った時に、こちらからつなぎ始める
    const msgs = this.early.get(from) || [];
    if (msgs.length < 100) msgs.push(msg);
    this.early.set(from, msgs);
  }
  broadcast(obj, reliable) { this.peers.forEach((p) => p.send(obj, reliable)); }
  sendTo(id, obj, reliable) { const p = this.peers.get(id); if (p) p.send(obj, reliable); }

  startShare(track, stream) {
    this.shareTrack = track; this.shareStream = stream;
    this.peers.forEach((p) => { if (!p.shareSender) p.shareSender = p.pc.addTrack(track, stream); });
  }
  stopShare() {
    this.shareTrack = null; this.shareStream = null;
    this.peers.forEach((p) => {
      if (p.shareSender) { try { p.pc.removeTrack(p.shareSender); } catch (e) { /* なし */ } p.shareSender = null; }
    });
  }
  closeAll() { clearInterval(this.timer); this.peers.forEach((p) => p.close()); this.peers.clear(); }
}
