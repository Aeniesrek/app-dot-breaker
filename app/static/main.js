/*
 * ドット崩し（試作）— カメラ・演出・効果音・ショップ UI・スキルツリー・保存
 *
 * 画面右（スマホでは下）にボール購入ボタンとスキルツリーを開くボタンを置く。スキルツリーは全画面のモーダルで表示する。
 * ゲームの状態は core.js の Game が保持する。ここでは Game.fx（演出イベント）と
 * Game.cleared / Game.dirty（変化したセル）を毎フレーム取り出して描画に反映する。
 *
 * 描画: 地形は render.js（WebGL2）が全セルを1つずつ描く。倍率は連続的に変えられ、段階はない。
 *       ボール・破片・稲妻・火花はすべて四角の集まりとして同じキャンバスに重ねる。
 * カメラ: 既定は自動追従（掘った範囲 dug が収まるように少しずつ引いていく）。
 *       ホイール／ピンチで拡大縮小、ドラッグで移動すると手動になり、📷 ボタンで自動に戻る。
 * 保存: 掘った状態のビット列を gzip（CompressionStream）で圧縮し、Base64 で localStorage に保存する。
 *
 * URL パラメータ:
 *   ?fresh   … 保存データを読み込まずに開始する
 *   ?speed=N … 時間の進み方を N 倍にする（確認用。最大 20）
 *   ?debug   … キー C でコイン +1億、キー F で残りを一気に消去
 */
(function () {
  'use strict';

  const { Game, BALLS, BALL_IDS, BALL_RANK, RANK_POWER, SKILLS, W, H, ARENA_R, ART_UNIT } = window.DotCore;
  const { createRenderer, LUT_ROWS, GLOW_STEPS } = window.DotRender;
  const ART_GRID = window.DotArt.GRID;
  const SAVE_KEY = 'dotbreaker.proto.v7';
  const MUTE_KEY = 'dotbreaker.proto.mute';
  const params = new URLSearchParams(location.search);
  const DEBUG = params.has('debug');
  const TIME_SCALE = Math.min(20, Math.max(1, Number(params.get('speed')) || 1));
  const MIN_VIEW_CELLS = 40;  // 自動カメラで映す最小の幅（セル）。始めはここまで寄る

  const $ = (id) => document.getElementById(id);
  const fmt = (n) => Math.floor(n).toLocaleString('ja-JP');
  /** 倍率の表示。小さいうちは、少しの伸びも分かるよう細かく出す */
  const fmtMul = (x) => (x < 10 ? x.toFixed(2) : x < 100 ? x.toFixed(1) : fmtShort(x));
  /** 大きな数を「万・億・兆」で短く表示する（例: 1480137 → 148万） */
  const fmtShort = (n) => {
    n = Math.floor(n);
    for (const [v, u] of [[1e20, '垓'], [1e16, '京'], [1e12, '兆'], [1e8, '億'], [1e4, '万']]) {
      if (n >= 1e24) return n.toExponential(1);
      if (n >= v) {
        const x = n / v;
        return (x < 100 ? Math.floor(x * 10) / 10 : Math.floor(x)).toLocaleString('ja-JP') + u;
      }
    }
    return n.toLocaleString('ja-JP');
  };
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  // ---- 効果音（Web Audio API による合成音） ----
  const PENTA = [523.3, 587.3, 659.3, 784.0, 880.0, 1046.5, 1174.7, 1318.5, 1568.0];
  const Sfx = {
    ctx: null,
    noise: null,
    muted: localStorage.getItem(MUTE_KEY) === '1',
    last: {},

    /** ブラウザの自動再生制限のため、最初のユーザー操作で AudioContext を生成する */
    init() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        const len = Math.floor(this.ctx.sampleRate * 0.3);
        this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const d = this.noise.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
    },

    /** 同じ種類の音を interval ミリ秒以内に重ねて鳴らさない */
    ok(kind, interval = 0) {
      if (!this.ctx || this.muted) return false;
      const now = performance.now();
      if (now - (this.last[kind] || 0) < interval) return false;
      this.last[kind] = now;
      return true;
    },

    tone(freq, dur, type, vol, delay = 0, slideTo = 0) {
      const t = this.ctx.currentTime + delay;
      const o = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(this.ctx.destination);
      o.start(t);
      o.stop(t + dur + 0.02);
    },

    pop() { if (this.ok('pop', 45)) this.tone(PENTA[(Math.random() * PENTA.length) | 0], 0.05, 'square', 0.025); },
    zap() { if (this.ok('zap', 120)) this.tone(1800 + Math.random() * 600, 0.08, 'sawtooth', 0.02, 0, 300); },

    /** 落雷の「バリバリッ」（高い帯域のノイズ＋低いうなり） */
    thunder() {
      if (!this.ok('thunder', 140)) return;
      const t = this.ctx.currentTime;
      const src = this.ctx.createBufferSource();
      src.buffer = this.noise;
      const f = this.ctx.createBiquadFilter();
      f.type = 'highpass';
      f.frequency.value = 1400;
      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0.13, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      src.connect(f).connect(g).connect(this.ctx.destination);
      src.start(t);
      src.stop(t + 0.18);
      this.tone(110, 0.22, 'sine', 0.12, 0, 40);
    },

    buy() {
      if (!this.ok('buy')) return;
      this.tone(988, 0.07, 'square', 0.05);
      this.tone(1319, 0.14, 'square', 0.05, 0.07);
    },

    gold() {
      if (!this.ok('gold', 160)) return;
      this.tone(1568, 0.06, 'triangle', 0.06);
      this.tone(2093, 0.16, 'triangle', 0.06, 0.05);
    },

    milestone() {
      if (!this.ok('ms')) return;
      [784, 988, 1175, 1568].forEach((f, k) => this.tone(f, 0.12, 'triangle', 0.08, k * 0.07));
    },

    fanfare() {
      if (!this.ok('fan')) return;
      const seq = [[523, 0], [523, 0.12], [523, 0.24], [659, 0.36], [784, 0.6], [659, 0.84], [784, 0.96], [1047, 1.2]];
      seq.forEach(([f, d]) => this.tone(f, d === 1.2 ? 0.9 : 0.2, 'square', 0.06, d));
      this.tone(262, 1.3, 'triangle', 0.08, 1.2);
    },
  };
  addEventListener('pointerdown', () => Sfx.init(), { once: true });

  // ---- 保存（gzip ＋ Base64） ----
  async function pipeBytes(bytes, transform) {
    const stream = new Blob([bytes]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  function toB64(bytes) {
    let bin = '';
    for (let k = 0; k < bytes.length; k += 8192) bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 8192));
    return btoa(bin);
  }
  function fromB64(str) {
    const bin = atob(str);
    const out = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k);
    return out;
  }

  async function loadSave(game) {
    if (!window.DecompressionStream) return false;
    try {
      const saved = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null');
      if (!saved) return false;
      const bits = await pipeBytes(fromB64(saved.gz), new DecompressionStream('gzip'));
      return game.restore(saved.meta, bits);
    } catch (e) {
      console.warn('保存データを読み込めませんでした', e);
      return false;
    }
  }

  // ---- 起動 ----
  (async function boot() {
    await nextFrame(); // 「せかいを つくっています…」を先に表示する
    const renderer = createRenderer($('field'));
    if (!renderer) {
      $('loading').textContent = 'このブラウザでは うごきません（WebGL2 が つかえません）';
      return;
    }
    const game = new Game();
    if (!params.has('fresh')) await loadSave(game);
    start(game, renderer);
  })();

  function start(game, renderer) {
    let saving = false, resetting = false;
    async function save() {
      if (saving || resetting || !window.CompressionStream) return;
      saving = true;
      try {
        const { meta, bits } = game.serialize();
        const gz = await pipeBytes(bits, new CompressionStream('gzip'));
        localStorage.setItem(SAVE_KEY, JSON.stringify({ meta, gz: toB64(gz) }));
      } catch (e) {
        console.warn('保存できませんでした', e);
      }
      saving = false;
    }
    setInterval(save, 10000);
    addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });

    // ---- 描画の準備 ----
    const canvas = $('field');
    // 色は RGBA の並び（リトルエンディアンの Int32）で持つ
    const rgba = (r, g, b, a = 1) => Math.round(a * 255) << 24 | b << 16 | g << 8 | r;
    const mix = (a, b, t) => rgba(...[0, 8, 16].map((sh) => Math.round((a >> sh & 255) * (1 - t) + (b >> sh & 255) * t)));
    const VOID = rgba(4, 5, 12);        // 円の外側
    const FLOOR = rgba(11, 14, 26);     // 掘った跡
    const RIM = rgba(44, 52, 88);       // 円の外周
    const BLACK = rgba(0, 0, 0);
    const WHITE = rgba(255, 255, 255);
    const LINE = rgba(246, 239, 219);   // 完成した線画
    const TONES = [[12, 15, 28], [27, 34, 56], [48, 60, 88], [80, 93, 118], [122, 130, 143], [168, 168, 164], [212, 206, 188], [246, 239, 219]].map((c) => rgba(...c));
    const TICK_MS = 16;                 // 残光の時刻の単位
    let tick = 1000;

    // 色の表（行の意味は render.js の LUT を参照）。glowAt(k, t) = 色の番号 t のセルが壊れてから k 単位時間後の色
    const lut = new Int32Array(64 * LUT_ROWS);
    const glowAt = (k, t) => lut[(4 + k) * 64 + t];
    function buildColors() {
      for (let t = 0; t < 64; t++) {
        const c = game.palettes[t >> 4][t & 15];
        const col = rgba(c >> 16 & 255, c >> 8 & 255, c & 255);
        lut[t] = mix(BLACK, col, 0.38);
        lut[64 + t] = mix(BLACK, col, 0.62);
        lut[128 + t] = mix(col, WHITE, 0.1);
        lut[192 + t] = mix(col, WHITE, 0.65);
        for (let k = 0; k < GLOW_STEPS; k++) {
          const a = k / GLOW_STEPS; // 白 → 地層の色 → 掘った跡
          lut[(4 + k) * 64 + t] = a < 0.25 ? mix(WHITE, col, a * 4) : mix(col, FLOOR, Math.sqrt((a - 0.25) / 0.75));
        }
        lut[20 * 64 + t] = mix(col, rgba(20, 235, 70), 0.72);
      }
      [FLOOR, VOID, RIM, LINE, ...TONES].forEach((c, k) => { lut[21 * 64 + k] = c; });
    }

    /** このフレームで変わったセルを描画データへ反映し、壊れたセルから破片を出す */
    function applyChanges() {
      if (game.fullRedraw) {
        game.fullRedraw = false;
        buildColors();
        renderer.rebuild(game, lut, tick);
      } else {
        renderer.apply(game, tick);
        const n = game.cleared.length, every = Math.max(1, n / (160 * detail)); // 1フレームに出す破片の数を抑える
        for (let k = 0; k < n; k += every) {
          const i = game.cleared[k | 0], x = i % W, y = (i / W) | 0;
          if (visible(x, y)) spawnDebris(x + 0.5, y + 0.5, renderer.vis[i] & 63);
        }
      }
      game.cleared.length = 0;
      game.dirty.length = 0;
    }

    // ---- 完成演出：線画だけの状態から、中心から外へ絵の濃淡が浮かび上がる ----
    const REVEAL_WAIT = 1.4, REVEAL_TIME = 2.6; // 秒
    let revealT = 0;
    /** 濃淡が広がった半径（絵の升の単位） */
    const revealFront = () => (revealT - REVEAL_WAIT) / REVEAL_TIME * (ART_GRID * 0.5 + 40);

    // ---- カメラ ----
    // cam.x, y = 画面の中心に映すセル座標、cam.z = 1セルの画面上の大きさ（デバイスピクセル）
    const cam = { x: game.start[0] + 0.5, y: game.start[1] + 0.5, z: 1 };
    let autoCam = true;
    let dpr = 1;
    function resize() {
      dpr = window.devicePixelRatio || 1;
      const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
      if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) { canvas.width = w; canvas.height = h; }
    }
    new ResizeObserver(resize).observe(canvas);
    resize();
    const shortSide = () => Math.min(canvas.width, canvas.height);
    const minZoom = () => shortSide() / (ARENA_R * 2 * 1.02); // 世界全体が収まる倍率
    const maxZoom = () => Math.max(minZoom(), shortSide() / 12);
    const clampZoom = (z) => Math.min(maxZoom(), Math.max(minZoom(), z));
    function autoTarget() {
      if (game.state === 'reveal') return { x: W / 2, y: H / 2, z: minZoom() };
      const d = game.dug;
      // 視野は「掘った面積の平方根」基準で広げる（bbox だけだと散発的な貫通で一気に引いてしまうため）
      const bbox = Math.max(d.x1 - d.x0 + 1, d.y1 - d.y0 + 1) * 1.35;
      const areaBased = Math.sqrt(game.destroyedInWorld) * 1.5;
      const z = clampZoom(shortSide() / Math.max(MIN_VIEW_CELLS, Math.min(bbox, areaBased)));
      // 引くにつれて、掘った範囲の中心から世界の中心へ寄せる
      const t = Math.min(1, Math.log(z / minZoom()) / Math.log(2));
      return { x: W / 2 + ((d.x0 + d.x1 + 1) / 2 - W / 2) * t, y: H / 2 + ((d.y0 + d.y1 + 1) / 2 - H / 2) * t, z };
    }
    cam.z = autoTarget().z;
    function clampCam() {
      cam.x = Math.min(W, Math.max(0, cam.x));
      cam.y = Math.min(H, Math.max(0, cam.y));
    }
    let manual = null; // 手動ズーム中の目標 { z, sx, sy, wx, wy }。画面上の点 (sx, sy) にセル座標 (wx, wy) を固定する
    function setAuto(on) {
      autoCam = on;
      if (on) manual = null;
      $('cam-auto').classList.toggle('on', on);
    }
    /** 画面上の点 (sx, sy)（キャンバス座標）を固定したまま、倍率を factor 倍にする */
    function zoomAt(sx, sy, factor) {
      manual = {
        z: clampZoom((manual ? manual.z : cam.z) * factor), sx, sy,
        wx: cam.x + (sx - canvas.width / 2) / cam.z, wy: cam.y + (sy - canvas.height / 2) / cam.z,
      };
      autoCam = false;
      $('cam-auto').classList.remove('on');
    }
    /** 倍率を target へなめらかに近づけ、十分近づいたらぴったり合わせる */
    function easeZoom(target, k) {
      const diff = Math.log(target / cam.z);
      cam.z = Math.abs(diff) < 0.0005 ? target : cam.z * Math.exp(diff * k);
    }
    function moveCamera(dt) {
      if (autoCam) {
        const t = autoTarget();
        const k = 1 - Math.exp(-dt * 1.2);
        cam.x += (t.x - cam.x) * k;
        cam.y += (t.y - cam.y) * k;
        easeZoom(t.z, 1 - Math.exp(-dt * 2.6));
      } else if (manual) {
        easeZoom(manual.z, 1 - Math.exp(-dt * 14));
        cam.x = manual.wx - (manual.sx - canvas.width / 2) / cam.z;
        cam.y = manual.wy - (manual.sy - canvas.height / 2) / cam.z;
        clampCam();
        if (cam.z === manual.z) manual = null;
      }
    }
    const toCanvas = (e) => {
      const r = canvas.getBoundingClientRect();
      return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height];
    };
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1);
      zoomAt(...toCanvas(e), Math.exp(-Math.max(-300, Math.min(300, px)) * 0.0022));
    }, { passive: false });
    const pointers = new Map();
    let pinchDist = 0;
    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, toCanvas(e));
      if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinchDist = Math.hypot(a[0] - b[0], a[1] - b[1]); }
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      const prev = pointers.get(e.pointerId), cur = toCanvas(e);
      pointers.set(e.pointerId, cur);
      if (pointers.size === 1) {
        if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) < 0.5) return;
        manual = null;
        cam.x -= (cur[0] - prev[0]) / cam.z;
        cam.y -= (cur[1] - prev[1]) / cam.z;
        clampCam();
        setAuto(false);
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinchDist > 0 && d > 0) zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinchDist);
        pinchDist = d;
      }
    });
    const endPointer = (e) => { pointers.delete(e.pointerId); pinchDist = 0; };
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('dblclick', () => setAuto(true));
    $('cam-in').addEventListener('click', () => zoomAt(canvas.width / 2, canvas.height / 2, 1.5));
    $('cam-out').addEventListener('click', () => zoomAt(canvas.width / 2, canvas.height / 2, 1 / 1.5));
    $('cam-auto').addEventListener('click', () => setAuto(!autoCam));

    // ---- 演出（破片・着弾点・稲妻・画面の揺れ・光） ----
    const debris = [];
    const sparks = [];
    const bolts = [];
    const MAX_DEBRIS = 2500;
    const beams = [];
    const MAX_BOLTS = 18;
    const MAX_BOLT_SEGS = 18;
    const MAX_BEAMS = 40;
    const BOLT_COLOR = rgba(190, 240, 255), CRIT_COLOR = rgba(255, 120, 90), GOLD_COLOR = rgba(255, 226, 90), BEAM_COLOR = rgba(205, 160, 255);
    let shake = 0;
    let detail = 1;   // 演出の量（0.25〜1）。1フレームの処理が長い環境では自動で減らす
    let workMs = 0;   // 1フレームの処理時間の移動平均（ミリ秒）
    const WORK_TARGET_MS = 12;
    let flash = 0;    // 世界の完成時の白い光（1→0）
    function visible(x, y, margin = 0) {
      const hw = canvas.width / 2 / cam.z + margin, hh = canvas.height / 2 / cam.z + margin;
      return Math.abs(x - cam.x) <= hw && Math.abs(y - cam.y) <= hh;
    }

    /** 破片。飛ぶ距離が画面上でそろうよう、生成時の倍率で世界座標に換算する */
    function spawnDebris(x, y, tint) {
      if (debris.length >= MAX_DEBRIS) return;
      const a = Math.random() * Math.PI * 2, v = 90 * dpr * (0.3 + Math.random()) / cam.z;
      const life = 0.25 + Math.random() * 0.35;
      debris.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 60 * dpr / cam.z, g: 380 * dpr / cam.z, life, max: life, tint });
    }

    /** きんの ピクセルの獲得額を、その場所に浮かび上がらせる */
    let goldTextAt = 0;
    function goldText(x, y, v) {
      const now = performance.now();
      if (now - goldTextAt < 180) return; // 重なって読めなくなるのを防ぐ
      goldTextAt = now;
      const e = document.createElement('div');
      e.className = 'gold-text';
      e.textContent = `+${fmtShort(v)}`;
      e.style.left = (canvas.width / 2 + (x - cam.x) * cam.z) / dpr + 'px';
      e.style.top = (canvas.height / 2 + (y - cam.y) * cam.z) / dpr + 'px';
      e.addEventListener('animationend', () => e.remove());
      $('field-wrap').appendChild(e);
    }

    /** 破片・着弾点・稲妻・ビームを描く。(ox, oy) = セル (0, 0) の画面上の位置 */
    function drawEffects(ox, oy, dt) {
      const z = cam.z;
      const dot = Math.max(dpr * 1.6, z);  // 点の大きさ（デバイスピクセル）。寄った表示ではセルと同じ
      const step = dot / z;                // 点の間隔（セル）
      // 寄った表示では、点の位置をセルの升目に合わせる
      const put = z >= 2
        ? (x, y, c, k = 1) => renderer.quad(Math.round(ox + (Math.floor(x) + 0.5 - k / 2) * z), Math.round(oy + (Math.floor(y) + 0.5 - k / 2) * z), dot * k, dot * k, c)
        : (x, y, c, k = 1) => renderer.quad(ox + x * z - dot * k / 2, oy + y * z - dot * k / 2, dot * k, dot * k, c);
      for (let k = debris.length - 1; k >= 0; k--) {
        const p = debris[k];
        p.life -= dt;
        if (p.life <= 0) { debris[k] = debris[debris.length - 1]; debris.pop(); continue; }
        p.x += p.vx * dt; p.y += p.vy * dt;
        p.vy += p.g * dt;
        put(p.x, p.y, glowAt(Math.min(GLOW_STEPS - 1, ((1 - p.life / p.max) * GLOW_STEPS * 0.8) | 0), p.tint));
      }
      // 稲妻（点の列。明るさをちらつかせる）。寄るほど周囲も青く照らす。
      // 引いた表示では、照らすと塊になって崩れる様子を隠すため、芯だけをまばらに描く
      const halo = 0.3 * Math.min(1, Math.max(0, (z - 1.2) / 2)), core = Math.min(1, 0.45 + z * 0.3);
      for (let k = bolts.length - 1; k >= 0; k--) {
        const bo = bolts[k];
        bo.life -= dt;
        if (bo.life <= 0) { bolts.splice(k, 1); continue; }
        const a = Math.min(1, bo.life / 0.12) * (0.7 + Math.random() * 0.3);
        const color = a > 0.5 ? WHITE : rgba(150, 220, 255), glow = rgba(90, 190, 255, a * halo);
        for (const pts of bo.lines) {
          for (let st = 1; st < pts.length; st++) {
            const [x0, y0] = pts[st - 1], [x1, y1] = pts[st];
            const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / step));
            for (let q = 0; q < steps; q++) {
              if (!bo.big && Math.random() > core) continue;
              const x = x0 + (x1 - x0) * q / steps, y = y0 + (y1 - y0) * q / steps;
              if (halo > 0) put(x, y, glow, 3);
              put(x, y, color);
            }
          }
        }
      }
      // じゅうじビーム（中心から先端へ向かって短くなりながら消える）
      for (let k = beams.length - 1; k >= 0; k--) {
        const be = beams[k];
        be.life -= dt;
        if (be.life <= 0) { beams.splice(k, 1); continue; }
        const from = 1 - be.life / 0.16;
        for (const [x0, y0, x1, y1] of be.segs) {
          const steps = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) / step));
          for (let q = Math.floor(from * steps); q < steps; q++) put(x0 + (x1 - x0) * q / steps, y0 + (y1 - y0) * q / steps, BEAM_COLOR);
        }
      }
      // 着弾点・かいしん・きんの ピクセル（十字の火花）
      for (let k = sparks.length - 1; k >= 0; k--) {
        const g = sparks[k];
        g.life -= dt;
        if (g.life <= 0) { sparks.splice(k, 1); continue; }
        const d = (1 + Math.max(0, (1 - g.life / 0.2) * 3 | 0)) * step, c = g.color, x = g.x + 0.5, y = g.y + 0.5;
        put(x - d, y, c); put(x + d, y, c); put(x, y - d, c); put(x, y + d, c);
      }
    }

    // ---- UI 要素 ----
    const el = {
      coins: $('coins'), rate: $('rate'), stageNo: $('stage-no'), picName: $('pic-name'),
      bar: $('bar-fill'), pct: $('pct'), destroyed: $('destroyed'), total: $('total'), toast: $('toast'), reveal: $('reveal'),
      revealName: $('reveal-name'), revealArt: $('reveal-art'), next: $('next'), mute: $('mute'), reset: $('reset'), shop: $('shop'),
    };

    let toastTimer = 0;
    function toast(text) {
      el.toast.textContent = text;
      el.toast.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.toast.classList.remove('show'), 1600);
    }

    /** 稲妻の線分をジグザグの折れ線にする（ときどき短い枝分かれを付ける） */
    function jaggedBolt(x0, y0, x1, y1) {
      const len = Math.hypot(x1 - x0, y1 - y0) || 1;
      const nx = -(y1 - y0) / len, ny = (x1 - x0) / len;
      const n = Math.max(3, Math.min(10, Math.round(len / 3)));
      const amp = Math.min(3, len * 0.12);
      const pts = [[x0, y0]];
      const branches = [];
      for (let k = 1; k < n; k++) {
        const t = k / n, j = (Math.random() - 0.5) * 2 * amp;
        const px = x0 + (x1 - x0) * t + nx * j, py = y0 + (y1 - y0) * t + ny * j;
        pts.push([px, py]);
        if (Math.random() < 0.18) {
          const side = Math.random() < 0.5 ? 1 : -1, bl = len * 0.25;
          branches.push([[px, py], [px + ((x1 - x0) / len * 0.6 + nx * side) * bl, py + ((y1 - y0) / len * 0.6 + ny * side) * bl]]);
        }
      }
      pts.push([x1, y1]);
      return [pts, ...branches];
    }

    function showReveal() {
      el.revealName.textContent = game.world.name;
      el.revealArt.textContent = game.world.art;
      el.picName.textContent = game.world.name;
      el.reveal.classList.remove('hidden');
      el.reveal.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    function handleFx() {
      let pops = 0, golds = 0;
      for (const f of game.fx) {
        if (f.t === 'pop') {
          if (!visible(f.x, f.y)) continue;
          pops++;
        } else if (f.t === 'bolt') {
          if (!f.segs.length || !visible(f.x, f.y, 80)) continue;
          if (bolts.length < MAX_BOLTS * detail || (f.big && bolts.length < MAX_BOLTS)) {
            const lines = [];
            const every = Math.max(1, f.segs.length / (MAX_BOLT_SEGS * detail)); // 多すぎる稲妻は間引いて描く（壊れる範囲は変わらない）
            for (let k = 0; k < f.segs.length; k += every) lines.push(...jaggedBolt(...f.segs[k | 0]));
            bolts.push({ lines, life: f.big ? 0.35 : 0.22, big: f.big });
          }
          for (let k = 0; k < f.hits.length && sparks.length < 120; k += Math.max(1, Math.floor(f.hits.length / 12))) {
            sparks.push({ x: f.hits[k][0], y: f.hits[k][1], life: 0.2, color: BOLT_COLOR });
          }
          if (f.n > 0) {
            Sfx.thunder();
            shake = Math.min(3, shake + (f.big ? 1.2 : 0.25 + f.hits.length * 0.02));
          } else {
            Sfx.zap();
          }
        } else if (f.t === 'beam') {
          if (beams.length < MAX_BEAMS && visible(f.x, f.y, 60)) beams.push({ segs: f.segs, life: 0.16 });
        } else if (f.t === 'crit') {
          if (sparks.length < 120 && visible(f.x, f.y)) sparks.push({ x: f.x, y: f.y, life: 0.2, color: CRIT_COLOR });
        } else if (f.t === 'gold') {
          golds++;
          if (visible(f.x, f.y)) {
            if (sparks.length < 160) sparks.push({ x: f.x, y: f.y, life: 0.45, color: GOLD_COLOR });
            goldText(f.x, f.y, f.v);
          }
        } else if (f.t === 'milestone') {
          toast(`🎉 ${fmtShort(f.n)} ピクセル とっぱ！`);
          Sfx.milestone();
        } else if (f.t === 'finale') {
          toast('ラストスパート！！');
          Sfx.milestone();
        } else if (f.t === 'reveal') {
          setAuto(true);
          flash = 1;
          Sfx.fanfare();
          shake = 6;
          revealT = 0;
          setTimeout(showReveal, (REVEAL_WAIT + REVEAL_TIME) * 1000);
        }
      }
      if (pops > 0) Sfx.pop();
      if (golds > 0) Sfx.gold();
      game.fx.length = 0;
    }

    // ---- ショップ（スキルツリーボタン＋ボール購入） ----
    const treeBtn = document.createElement('button');
    treeBtn.className = 'tree-open';
    treeBtn.innerHTML = '🌳 スキルツリー <span class="badge hidden"></span>';
    el.shop.appendChild(treeBtn);
    const treeBadge = treeBtn.querySelector('.badge');

    function tryBuy(id) {
      Sfx.init();
      if (game.buy(id)) {
        Sfx.buy();
        if (BALLS[id] && game.owned[id] % BALL_RANK === 0) {
          toast(`${BALLS[id].icon} ${game.owned[id]}こ！ ちから ${RANK_POWER}ばい！`);
          Sfx.milestone();
        }
        updateUi();
        return true;
      }
      return false;
    }

    /** クリックで1回、押し続けると連続で買えるボタンにする */
    function holdToBuy(button, buyOnce) {
      let timer = 0, repeated = false;
      const stop = () => { clearTimeout(timer); timer = 0; };
      button.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        repeated = false;
        const again = () => { repeated = true; if (buyOnce()) timer = setTimeout(again, 70); else timer = 0; };
        stop();
        timer = setTimeout(again, 350);
      });
      for (const type of ['pointerup', 'pointerleave', 'pointercancel']) button.addEventListener(type, stop);
      button.addEventListener('contextmenu', (e) => e.preventDefault()); // スマホの長押しメニューを出さない
      button.addEventListener('click', () => { if (!repeated) buyOnce(); repeated = false; });
    }

    const shopButtons = {};
    for (const id of BALL_IDS) {
      const item = BALLS[id];
      const b = document.createElement('button');
      b.className = 'shop-btn';
      b.innerHTML = `<span class="ic">${item.icon}</span>
        <span class="tx"><span class="nm">${item.label}</span><br><span class="ds">${item.desc}</span></span>
        <span class="ct"><span class="own"></span><span class="pr"></span></span>`;
      holdToBuy(b, () => tryBuy(id));
      el.shop.appendChild(b);
      shopButtons[id] = { b, own: b.querySelector('.own'), pr: b.querySelector('.pr'), ds: b.querySelector('.ds'), item };
    }

    // ---- スキルツリー ----
    const tree = document.createElement('div');
    tree.className = 'tree-modal hidden';
    tree.innerHTML = `<div class="tree-panel">
        <div class="tree-head"><span>🌳 スキルツリー</span><span class="tree-coins">🪙<b></b></span><button class="icon-btn tree-close">✖</button></div>
        <div class="tree-scroll"><div class="tree-area"><svg class="tree-lines" viewBox="0 0 100 100" preserveAspectRatio="none"></svg></div></div>
        <div class="tree-info">スキルを タップすると かえるよ（おしつづけると まとめがい）</div>
      </div>`;
    document.body.appendChild(tree);
    const treeArea = tree.querySelector('.tree-area');
    const treeSvg = tree.querySelector('.tree-lines');
    const treeCoins = tree.querySelector('.tree-coins b');
    const treeInfo = tree.querySelector('.tree-info');
    const nodes = {};
    /** これまでの強化で効果が何倍になったかと、次の1段で何倍になるか */
    function growthText(k) {
      const level = game.count(k.id), gain = game.stepGain(k.id);
      if (!gain) return '';
      const total = Math.pow(gain, level - (k.first ? 1 : 0)); // first のあるスキルは1段目を基準にする
      const now = gain < 1 ? `いま ${Math.round(total * 100)}%の ねだん` : `いま ${fmtMul(total)}ばい`;
      if (game.isMaxed(k.id)) return `　${now}`;
      return gain < 1 ? `　${now} → つぎ ${Math.round(total * gain * 100)}%` : `　${now} → つぎ ${fmtMul(total * gain)}ばい`;
    }
    for (const k of SKILLS) {
      let line = null;
      if (k.parent) {
        const p = SKILLS.find((q) => q.id === k.parent);
        line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        line.setAttribute('x1', p.x); line.setAttribute('y1', p.y);
        line.setAttribute('x2', k.x); line.setAttribute('y2', k.y);
        treeSvg.appendChild(line);
      }
      const n = document.createElement('button');
      n.className = 'node';
      n.style.left = k.x + '%';
      n.style.top = k.y + '%';
      n.innerHTML = '<span class="n-ic"></span><span class="n-lv"></span><span class="n-pr"></span>';
      holdToBuy(n, () => {
        if (!game.isAvailable(k.id)) { treeInfo.textContent = '🔒 まえの スキルを とると ひらくよ'; return false; }
        const ok = tryBuy(k.id);
        treeInfo.textContent = `${k.icon} ${k.label}：${k.desc}${growthText(k)}` + (ok ? '　✨ゲット！' : game.isMaxed(k.id) ? (k.grow ? '（MAX・つぎの せかいで じょうげんが あがる）' : '（MAX）') : '　🪙たりない');
        if (ok) { n.classList.add('got'); setTimeout(() => n.classList.remove('got'), 300); }
        return ok;
      });
      treeArea.appendChild(n);
      nodes[k.id] = { n, ic: n.querySelector('.n-ic'), lv: n.querySelector('.n-lv'), pr: n.querySelector('.n-pr'), k, line };
    }
    treeBtn.addEventListener('click', () => { Sfx.init(); tree.classList.remove('hidden'); updateUi();
      const sc = tree.querySelector('.tree-scroll'); // 画面が狭いときは中央（はじまり）を映す
      sc.scrollLeft = (sc.scrollWidth - sc.clientWidth) / 2; sc.scrollTop = (sc.scrollHeight - sc.clientHeight) / 2; });
    tree.querySelector('.tree-close').addEventListener('click', () => tree.classList.add('hidden'));
    tree.addEventListener('click', (e) => { if (e.target === tree) tree.classList.add('hidden'); });

    function updateTree() {
      let affordable = 0;
      for (const id in nodes) {
        const { n, ic, lv, pr, k, line } = nodes[id];
        const level = game.count(id);
        const avail = game.isAvailable(id);
        const parentAvail = !k.parent || game.isAvailable(k.parent);
        // 取得済み・取得可能は表示、その次の段は「？」、それより先は隠す
        const shown = level > 0 || avail || parentAvail;
        n.classList.toggle('hidden', !shown);
        if (line) { line.classList.toggle('hidden', !shown); line.classList.toggle('on', level > 0); }
        const can = game.canBuy(id);
        if (can) affordable++;
        n.classList.toggle('mystery', !avail);
        n.classList.toggle('ready', can);
        n.classList.toggle('owned', level > 0);
        n.classList.toggle('maxed', game.isMaxed(id));
        ic.textContent = avail ? k.icon : '？';
        lv.textContent = avail && k.max > 1 ? `${level}/${game.maxLevel(id)}` : '';
        pr.textContent = !avail || id === 'root' ? '' : game.isMaxed(id) ? (k.max > 1 ? 'MAX' : '✔') : fmtShort(game.cost(id));
      }
      treeCoins.textContent = fmtShort(game.coins);
      treeBadge.textContent = affordable;
      treeBadge.classList.toggle('hidden', affordable === 0);
      treeBtn.classList.toggle('ready', affordable > 0);
    }

    let lastCoins = 0;
    const earnHistory = [];
    function updateUi() {
      el.coins.textContent = fmtShort(game.coins);
      if (game.coins > lastCoins) {
        el.coins.classList.add('bump');
        setTimeout(() => el.coins.classList.remove('bump'), 80);
      }
      lastCoins = game.coins;

      // 直近3秒の獲得ペース
      const now = performance.now();
      earnHistory.push([now, game.totalEarned]);
      while (earnHistory.length > 1 && now - earnHistory[0][0] > 3000) earnHistory.shift();
      const [t0, e0] = earnHistory[0];
      const rate = now > t0 ? (game.totalEarned - e0) / ((now - t0) / 1000) : 0;
      el.rate.textContent = `+${fmtShort(rate)}/びょう`;

      el.stageNo.textContent = game.stage + 1;
      const p = Math.min(100, game.progress * 100);
      el.bar.style.width = p + '%';
      el.pct.textContent = p.toFixed(p < 1 ? 3 : p < 10 ? 2 : 1);
      el.destroyed.textContent = fmt(game.destroyedInWorld);
      el.total.textContent = fmt(game.softTotal);

      for (const id in shopButtons) {
        const { b, own, pr, ds, item } = shopButtons[id];
        const avail = game.isAvailable(id);
        b.classList.toggle('locked', !avail);
        ds.textContent = avail ? (game.count(id) ? `あと ${game.toNextRank(id)}こで ちから ${RANK_POWER}ばい` : item.desc) : '🔒 スキルツリーで かいほう';
        own.textContent = avail ? `×${game.count(id)}` : '';
        pr.textContent = !avail ? '' : game.isMaxed(id) ? 'MAX' : `🪙${fmtShort(game.cost(id))}`;
        const can = game.canBuy(id);
        b.classList.toggle('ready', can);
        b.classList.toggle('off', avail && !can);
      }
      updateTree();
    }

    el.next.addEventListener('click', () => {
      Sfx.init();
      el.reveal.classList.add('hidden');
      game.nextStage();
      el.picName.textContent = '？？？';
      debris.length = sparks.length = bolts.length = beams.length = 0;
      cam.x = game.start[0] + 0.5; cam.y = game.start[1] + 0.5;
      setAuto(true);
      cam.z = autoTarget().z;
      save();
    });

    const renderMute = () => { el.mute.textContent = Sfx.muted ? '🔇' : '🔊'; };
    el.mute.addEventListener('click', () => {
      Sfx.init();
      Sfx.muted = !Sfx.muted;
      localStorage.setItem(MUTE_KEY, Sfx.muted ? '1' : '0');
      renderMute();
    });
    renderMute();

    el.reset.addEventListener('click', () => {
      if (!confirm('さいしょから やりなおす？\n（コインも玉も ぜんぶ なくなるよ）')) return;
      resetting = true;
      localStorage.removeItem(SAVE_KEY);
      location.href = location.pathname;
    });

    if (DEBUG) {
      addEventListener('keydown', (e) => {
        if (e.key === 'c') { game.coins += 1e8; game.totalEarned += 1e8; }
        if (e.key === 'f' && game.state === 'play') game.startFinale();
      });
      console.info('デバッグ: C=コイン+1億 / F=残りを一気に消去');
      window.__game = game; // 画面確認スクリプト（tools/qa_shot.py）から操作するため
      window.__cam = cam;
      window.__gl = renderer.gl;
      window.__workMs = () => workMs;
    }

    if (game.state === 'reveal') { revealT = 99; showReveal(); }
    applyChanges();
    $('loading').classList.add('hidden');

    // ---- メインループ ----
    const BALL_STYLE = Object.fromEntries(BALL_IDS.map((id) => {
      const c = parseInt(BALLS[id].color.slice(1), 16);
      return [id, rgba(c >> 16, c >> 8 & 255, c & 255)];
    }));
    let last = performance.now();
    let uiTimer = 0;

    function frame(now) {
      const started = performance.now();
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
      last = now;

      tick = Math.floor(now / TICK_MS);
      game.update(dt * TIME_SCALE);
      moveCamera(dt);
      applyChanges();
      handleFx();

      const cw = canvas.width, chh = canvas.height, z = cam.z;
      let sx = 0, sy = 0;
      if (shake > 0) {
        sx = (Math.random() - 0.5) * shake * 2 * dpr; sy = (Math.random() - 0.5) * shake * 2 * dpr;
        shake = Math.max(0, shake - dt * 25);
      }
      const ox = cw / 2 - cam.x * z + sx, oy = chh / 2 - cam.y * z + sy; // セル (0, 0) の画面上の位置
      const revealing = game.state === 'reveal';
      if (revealing) revealT += dt;
      renderer.drawTerrain(ox, oy, z, tick, revealing ? revealFront() : null);
      drawEffects(ox, oy, dt);
      // ボール（実際の大きさの四角。引いた表示でも最小の1点は見えるようにする）
      if (!revealing) {
        const bs = Math.max(Math.round(dpr), Math.round(z * 0.9));
        for (const b of game.balls) renderer.quad(Math.round(ox + b.x * z - bs / 2), Math.round(oy + b.y * z - bs / 2), bs, bs, BALL_STYLE[b.type]);
      }
      if (flash > 0) {
        renderer.quad(0, 0, cw, chh, rgba(255, 255, 255, flash * 0.6));
        flash = Math.max(0, flash - dt * 0.8);
      }
      renderer.flush();
      uiTimer -= dt;
      if (uiTimer <= 0) { uiTimer = 0.12; updateUi(); }

      workMs += (performance.now() - started - workMs) * 0.05;
      detail = Math.min(1, Math.max(0.25, WORK_TARGET_MS / workMs));

      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  }
})();
