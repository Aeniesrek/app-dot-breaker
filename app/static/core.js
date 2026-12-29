/*
 * ドット崩し（試作）— ゲームロジック本体
 *
 * DOM に依存しない。ブラウザ（main.js から利用）と Node.js（tools/sim.js のバランス検証）の両方で動作する。
 *
 * フィールドは W×H のセル配列で、中心の円（約1000万セル）の内側だけが遊べる範囲。各セルの状態:
 *   WALL  … 円の外側（描画しない。ボールは反射する）
 *   EMPTY … 空き（ボールが移動できる）
 *   SOFT  … 破壊可能ピクセル。地層（material）ごとに色と耐久値が異なり、外側ほど硬い地層が多い
 *   HARD  … 破壊不能ピクセル。世界全体にまたがる線画になっている（絵の1升 = ART_UNIT×ART_UNIT セル）
 * HARD はその位置の地層と同じ色で描画し、見た目では区別できない。SOFT をすべて破壊すると
 * HARD だけが残って線画が完成し、続けて絵の濃淡（tone）が浮かび上がる（描画は main.js）。
 *
 * インクリメンタルゲームとして「1ピクセルの玉1個・小さな穴」から始め、掘った範囲（dug）に
 * 合わせてカメラが引いていくことで、世界の大きさを段階的に体感させる（カメラは main.js）。
 */
(function (root) {
  'use strict';

  // 絵のデータ（static/art.js。tools/make_art.py が生成する）
  const ART = typeof module !== 'undefined' && module.exports ? require('./art.js') : root.DotArt;

  const TARGET_PIXELS = 10000000;
  const ARENA_R = Math.sqrt(TARGET_PIXELS / Math.PI); // 円の半径（セル）≒ 1784
  const ART_UNIT = 12;        // 絵の1升 = 12×12 セル
  const W = ART.GRID * ART_UNIT;
  const H = W;
  const EMPTY = 0, SOFT = 1, HARD = 2, WALL = 3;

  const START_HOLE_RADIUS = 3; // 開始時の空洞の半径（セル）

  // 残りの SOFT がこの割合以下になったら残りを自動で消去する（終盤の退屈対策）
  const FINALE_RATIO = 0.03;
  const FINALE_DURATION = 3.0; // 秒
  // この秒数のあいだ1つも壊れなければ、届かない場所だけが残ったとみなして自動消去する
  const STALL_SECONDS = 20;

  const BASE_SPEED = 25;       // セル/秒
  const MAX_BALL_SPEED = 2000; // ボールの速さの上限（セル/秒）。処理量を抑えるため、超えた分はそのボールの威力に上乗せする
  // 掘った量が増えるほど玉を速くする（カメラが引いても画面上の速さがおおむね一定に見えるように）。
  // 倍率 = (sqrt(破壊数) / TRAVEL_REF) ^ TRAVEL_EXP（1 未満にはしない）。TRAVEL_REF は main.js の自動カメラが引き始める破壊数の平方根に合わせる
  const TRAVEL_REF = 27;
  const TRAVEL_EXP = 0.45;
  const START_BALLS = 1;
  const BALL_RANK = 10;        // 同じ種類の玉をこの数だけ集めるごとに、その種類の威力が RANK_POWER 倍になる
  const RANK_POWER = 1.5;
  const STAGE2_HP = 1.5e6;    // 世界2の耐久値の倍率（世界1で強化が進んでいるぶん大きく上げる）
  const LATER_TOUGH_EXP = 0.5; // 世界2以降、tough に掛ける指数
  const STAGE_HP_GROWTH = 3000; // 世界3以降、世界ごとに掛かる耐久値の倍率
  const REWARD_EXP = 0.5;       // 報酬 = 地層の hp^REWARD_EXP × 世界ごとの倍率
  const STAGE2_REWARD = 40;    // 世界2の報酬の倍率
  const STAGE_REWARD_GROWTH = 40; // 世界3以降、世界ごとに掛かる報酬の倍率
  const MAX_BALLS_PER_TYPE = 1500;

  // 地層。hp=報酬の基準、tough=耐久値の追加倍率（報酬は増えない）、h/s/l=色の基準（HSL）、turn=明るい色と暗い色の色相のずれ。
  // 耐久値 = hp * tough * ステージ倍率。ノイズ＋中心からの距離の値が小さい順に割り当てる
  const MATERIALS = [
    { name: 'すな', hp: 1, tough: 1, h: 38, turn: 8, s: 0.60, l: 0.64, until: 0.42 },
    { name: 'ねんど', hp: 4, tough: 150, h: 14, turn: 8, s: 0.66, l: 0.51, until: 0.66 },
    { name: 'いし', hp: 12, tough: 5000, h: 204, turn: -10, s: 0.45, l: 0.47, until: 0.86 },
    { name: 'けっしょう', hp: 40, tough: 25000, h: 286, turn: 10, s: 0.60, l: 0.59, until: 9 },
  ];

  // ボールの種類。radius=当たった周囲を壊す半径（セル。強化で大きくはならない）。価格 = base * mul^所持数
  const BALLS = {
    normal: { icon: '⚪', label: 'ふつうの玉', desc: 'ポンポン はねる', color: '#ffffff', speed: 1.0, radius: 0.6, base: 8, mul: 1.21, unlock: null },
    pierce: { icon: '⭐', label: 'つらぬき玉', desc: 'ピクセルを ずぶずぶ つらぬく', color: '#ffe14d', speed: 1.1, radius: 0.6, base: 300, mul: 1.23, unlock: 'u_pierce' },
    line: { icon: '➕', label: 'まっすぐ玉', desc: 'たて・よこに まっすぐ ほりすすむ', color: '#c08cff', speed: 1.5, radius: 0.6, base: 300, mul: 1.23, unlock: 'u_line' },
    thunder: { icon: '⚡', label: 'かみなり玉', desc: 'あたると いなずまが はしって まわりを こわす', color: '#7fd8ff', speed: 1.0, radius: 0.6, base: 6000, mul: 1.26, unlock: 'u_thunder' },
    poison: { icon: '🧪', label: 'どく玉', desc: 'どくが じわじわ ひろがって けずる', color: '#5cff7a', speed: 0.95, radius: 0.6, base: 25000, mul: 1.28, unlock: 'u_poison' },
  };
  const BALL_IDS = Object.keys(BALLS);

  /*
   * スキルツリー。parent のスキルを1以上にすると取得できる。x, y はツリー画面上の位置（0〜100）。
   * 価格 = base * mul^現在レベル。max = 上限、grow = 世界を1つクリアするごとに増える上限
   * 効果 = 1段ごとに必ず step 倍になる（値段だけが上がって伸びが小さくなるのを防ぐため、足し算にはしない）。
   *   first なし：0段で1倍、n段で step^n 倍
   *   first あり：0段では効果なし、1段目が first、以降 step 倍ずつ（確率・回数・頻度）
   */
  const SKILLS = [
    { id: 'root', parent: null, x: 50, y: 50, icon: '🌱', label: 'はじまり', desc: 'ここから スキルが のびていく', max: 1, base: 0, mul: 1 },
    // 上：はやさ
    { id: 'spd', parent: 'root', x: 50, y: 36, icon: '💨', label: 'スピードUP', desc: 'ぜんぶの玉が 10% はやくなる', max: 20, grow: 6, step: 1.1, base: 40, mul: 1.59 },
    { id: 'homing', parent: 'spd', x: 54, y: 22, icon: '🎯', label: 'ねらいうち', desc: 'せんや かべに はねかえると ピクセルの ほうへ むかう', max: 10, step: 1.28, first: 0.08, base: 1500, mul: 1.7 },
    { id: 'accel', parent: 'spd', x: 41, y: 22, icon: '🔥', label: 'れんぞくヒット', desc: 'ふつうの玉が こわすたびに どんどん はやくなる', max: 15, grow: 6, step: 1.07, base: 600, mul: 1.56 },
    { id: 'split', parent: 'accel', x: 41, y: 8, icon: '🫧', label: 'ぶんれつ', desc: 'ふつうの玉が こわしたとき ときどき ぶんしんが とびだす', max: 15, grow: 5, step: 1.22, first: 0.004, base: 4000, mul: 1.59 },
    // 左：コイン
    { id: 'income', parent: 'root', x: 35, y: 50, icon: '🪙', label: 'コインUP', desc: 'もらえる コインが 10% ふえる', max: 40, grow: 15, step: 1.1, base: 200, mul: 1.53 },
    { id: 'gold', parent: 'income', x: 21, y: 42, icon: '✨', label: 'きんの ピクセル', desc: 'コイン 100ばいの ピクセルが でる。だんだん ふえて ねうちも あがる', max: 20, grow: 8, step: 1.21, first: 1, base: 1500, mul: 1.53 },
    { id: 'discount', parent: 'income', x: 21, y: 58, icon: '🏷️', label: 'おとくいさま', desc: 'ぜんぶの玉の ねだんが 8% やすくなる', max: 15, grow: 5, step: 0.92, base: 2500, mul: 1.56 },
    // 右下：パワーとどく
    { id: 'power', parent: 'root', x: 60, y: 64, icon: '💪', label: 'パワーUP', desc: 'ぜんぶの玉の ちからが 30% つよくなる', max: 80, grow: 30, step: 1.3, base: 100, mul: 1.6 },
    { id: 'crit', parent: 'power', x: 60, y: 80, icon: '💢', label: 'かいしんの いちげき', desc: 'ときどき 5ばいの ちからで まわりごと こわす', max: 15, grow: 5, step: 1.22, first: 0.01, base: 3000, mul: 1.6 },
    { id: 'u_poison', parent: 'power', x: 74, y: 64, icon: '🧪', label: 'どく玉', desc: 'どく玉が かえるように なる', max: 1, base: 25000, mul: 1 },
    { id: 'poison_spread', parent: 'u_poison', x: 88, y: 56, icon: '🦠', label: 'どくの ひろがりUP', desc: 'どくが もっと ひろがる', max: 20, grow: 5, step: 1.13, base: 30000, mul: 1.53 },
    { id: 'poison_speed', parent: 'u_poison', x: 88, y: 71, icon: '⏩', label: 'どくの はやさUP', desc: 'どくが はやく けずる', max: 20, grow: 6, step: 1.08, base: 30000, mul: 1.53 },
    { id: 'poison_power', parent: 'u_poison', x: 74, y: 80, icon: '☠️', label: 'もうどく', desc: 'どくの ちからが 15% つよくなる', max: 20, grow: 12, step: 1.15, base: 30000, mul: 1.53 },
    { id: 'poison_spore', parent: 'poison_speed', x: 88, y: 87, icon: '🍄', label: 'どくの ほうし', desc: 'どくが はなれた ところへ とびうつる', max: 10, step: 1.29, first: 0.015, base: 80000, mul: 1.63 },
    // 右上：つらぬき玉とかみなり玉
    { id: 'u_pierce', parent: 'spd', x: 65, y: 36, icon: '⭐', label: 'つらぬき玉', desc: 'つらぬき玉が かえるように なる', max: 1, base: 200, mul: 1 },
    { id: 'pierce_len', parent: 'u_pierce', x: 66, y: 22, icon: '📏', label: 'つらぬく ながさUP', desc: 'つらぬき玉が もっと ながく すすむ', max: 25, grow: 5, step: 1.12, base: 1200, mul: 1.5 },
    { id: 'pierce_ghost', parent: 'pierce_len', x: 66, y: 8, icon: '👻', label: 'せんぬけ', desc: 'つらぬき玉が こわせない せんを すりぬける ことがある', max: 5, step: 1.5, first: 0.2, base: 8000, mul: 2.26 },
    { id: 'u_thunder', parent: 'u_pierce', x: 78, y: 36, icon: '⚡', label: 'かみなり玉', desc: 'かみなり玉が かえるように なる', max: 1, base: 5000, mul: 1 },
    { id: 'thunder_r', parent: 'u_thunder', x: 91, y: 38, icon: '💥', label: 'らくらいの はんいUP', desc: 'いなずまが おちたところを ひろく こわす', max: 20, grow: 6, step: 1.06, base: 9000, mul: 1.56 },
    { id: 'thunder_n', parent: 'u_thunder', x: 91, y: 22, icon: '🌩️', label: 'いなずまの かずUP', desc: 'いなずまが ふえる', max: 20, grow: 6, step: 1.1, base: 8000, mul: 1.56 },
    { id: 'thunder_chain', parent: 'thunder_n', x: 91, y: 8, icon: '🔗', label: 'れんさ いなずま', desc: 'いなずまが つぎつぎ とびうつる', max: 10, step: 1.25, first: 1, base: 30000, mul: 1.84 },
    { id: 'thunder_cd', parent: 'u_thunder', x: 78, y: 22, icon: '🔋', label: 'かみなり れんぱつ', desc: 'かみなり玉が つづけて ほうでん できる', max: 15, grow: 5, step: 1.08, base: 12000, mul: 1.56 },
    { id: 'storm', parent: 'thunder_cd', x: 78, y: 8, icon: '⛈️', label: 'てんらい', desc: 'そらから おおきな かみなりが おちてくる', max: 15, grow: 5, step: 1.2, first: 1, base: 25000, mul: 1.63 },
    // 左下：まっすぐ玉
    { id: 'u_line', parent: 'root', x: 41, y: 64, icon: '➕', label: 'まっすぐ玉', desc: 'まっすぐ玉が かえるように なる', max: 1, base: 200, mul: 1 },
    { id: 'line_speed', parent: 'u_line', x: 27, y: 73, icon: '🚀', label: 'まっすぐ玉 スピードUP', desc: 'まっすぐ玉が もっと はやくなる', max: 20, grow: 6, step: 1.08, base: 1200, mul: 1.5 },
    { id: 'line_beam', parent: 'u_line', x: 41, y: 80, icon: '✴️', label: 'じゅうじビーム', desc: 'まっすぐ玉が ときどき たてよこに ビームを だす', max: 15, grow: 5, step: 1.18, first: 0.02, base: 5000, mul: 1.59 },
  ];
  const SKILL_BY_ID = Object.fromEntries(SKILLS.map((k) => [k.id, k]));
  // 段数ごとの効果量を前計算した表
  const EFFECT_TABLE = Object.fromEntries(SKILLS.filter((k) => k.step).map((k) => [k.id,
    Float64Array.from({ length: 1000 }, (_, n) => (k.first ? (n ? k.first * Math.pow(k.step, n - 1) : 0) : Math.pow(k.step, n)))]));

  // どく：感染したセルは一定間隔でダメージを受け、世代（gen）が残っていれば隣へ広がる
  const POISON_MAX = 40000;    // 同時に感染できるセル数の上限

  // かみなり：1個の玉が放電してから次に放電できるまでの秒数（処理量の上限にもなる）
  const THUNDER_COOLDOWN = 0.2;

  const MAX_THUNDER_COUNT = 24; // 1回の放電で飛ぶ稲妻の本数の上限
  const MAX_THUNDER_RADIUS = 6; // 落雷点の破壊半径の上限（セル）
  const THUNDER_PER_SEC = 120;  // かみなり玉の放電回数の上限（全体で毎秒）。超える分は1回あたりの威力に上乗せする
  const STORM_INTERVAL = 4;     // てんらい：レベル1での落雷の間隔（秒）
  const BEAM_COOLDOWN = 1;   // じゅうじビーム：1個の玉が次に撃てるまでの秒数
  const CRIT_RADIUS = 1.6, CRIT_DAMAGE = 5;
  const GOLD_VALUE = 100;       // きんの ピクセルの報酬の倍率（レベル1）
  const SPLIT_LIFE = 4;         // ぶんしんが消えるまでの秒数
  const MAX_SPLIT = 150;        // 同時に出せるぶんしんの数
  const RECENT = 64;            // 最近壊れた場所を覚えておく数（ねらいうち・てんらいの行き先）

  // こわしたピクセル数の節目（お祝いの表示）
  const MILESTONES = [100, 1000, 10000, 50000, 100000, 500000, 1000000, 2000000, 5000000, 8000000];

  // ---------------------------------------------------------------------------
  // 絵。題材はすべてパブリックドメインの美術作品（画像はメトロポリタン美術館の CC0 公開データ）
  // ---------------------------------------------------------------------------

  // key = art.js のデータ名、hue = 地層の色相をずらす角度、art = 完成時に表示する作品名
  const WORLDS = [
    { name: 'おおなみの せかい', key: 'great_wave', hue: 0, art: '葛飾北斎『冨嶽三十六景 神奈川沖浪裏』（1830〜32年ごろ）' },
    { name: 'やくしゃの せかい', key: 'sharaku', hue: 160, art: '東洲斎写楽『三代目大谷鬼次の江戸兵衛』（1794年）' },
    { name: 'いとすぎの せかい', key: 'cypresses', hue: 215, art: 'フィンセント・ファン・ゴッホ『糸杉のある麦畑』（1889年）' },
  ];

  /** 絵のデータを展開する。1升 = 下位3ビットが濃淡（0〜7）、8 のビットが線 */
  function decodeArt(key) {
    const bin = atob(ART[key]);
    const out = new Uint8Array(ART.GRID * ART.GRID);
    for (let k = 0; k < bin.length; k++) {
      const v = bin.charCodeAt(k);
      out[k * 2] = v & 15;
      out[k * 2 + 1] = v >> 4;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // 色・ノイズ
  // ---------------------------------------------------------------------------

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = (t) => {
      if (t < 0) t += 1; if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return (Math.round(f(h + 1 / 3) * 255) << 16) | (Math.round(f(h) * 255) << 8) | Math.round(f(h - 1 / 3) * 255);
  }

  /** 決定的な疑似乱数（整数座標から 0〜1 の値を得る） */
  function hash2(x, y, seed = 0) {
    let n = (x * 374761393 + y * 668265263 + seed * 1442695041) | 0;
    n = (n ^ (n >>> 13)) * 1274126177 | 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }

  /** 値ノイズ（格子点の乱数を滑らかに補間） */
  function valueNoise(x, y, seed) {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const fx = x - x0, fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = hash2(x0, y0, seed), b = hash2(x0 + 1, y0, seed);
    const c = hash2(x0, y0 + 1, seed), d = hash2(x0 + 1, y0 + 1, seed);
    return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
  }

  // ---------------------------------------------------------------------------
  // ゲーム本体
  // ---------------------------------------------------------------------------

  class Game {
    /**
     * @param {object} [opts]
     * @param {boolean} [opts.fx=true] 演出イベント（fx 配列）を生成するか。シミュレーションでは false
     * @param {function} [opts.random=Math.random]
     */
    constructor(opts = {}) {
      this.fxEnabled = opts.fx !== false;
      this.random = opts.random || Math.random;

      this.coins = 0;
      this.totalEarned = 0;
      this.totalDestroyed = 0;
      this.stage = 0;
      this.owned = Object.fromEntries(BALL_IDS.map((id) => [id, id === 'normal' ? START_BALLS : 0]));
      this.skill = Object.fromEntries(SKILLS.map((k) => [k.id, k.id === 'root' ? 1 : 0]));

      this.cells = new Uint8Array(W * H);
      this.mat = new Uint8Array(W * H);
      this.hp = new Float32Array(W * H);
      this.poisoned = new Uint8Array(W * H);
      this.pIdx = new Int32Array(POISON_MAX);
      this.pGen = new Uint8Array(POISON_MAX);
      this.pCount = 0;
      this.poisonBudget = 0;  // このフレームで処理する感染セルの数（端数は次へ持ち越す）
      this.poisonAt = 0;      // 次に処理するリストの位置

      this.balls = [];
      this.cleared = [];      // 破壊されたセルのインデックス（main.js が毎フレーム取り出す）
      this.dirty = [];        // 破壊されずに状態だけ変わったセルのインデックス（同上）
      this.fullRedraw = true; // 描画用データの作り直しが必要（世界の切り替え・復元時）
      this.fx = [];           // 演出イベント（main.js が取り出して消費する）
      this.state = 'play';    // play / finale / reveal
      this.finaleQueue = null;
      this.finaleTimer = 0;

      this.buildStage();
      this.respawnBalls();
    }

    get world() { return WORLDS[this.stage % WORLDS.length]; }
    get progress() { return this.softTotal ? 1 - this.softLeft / this.softTotal : 1; }
    get destroyedInWorld() { return this.softTotal - this.softLeft; }
    /** スキルの現在の効果量（level を渡すと、その段での値） */
    effect(id, level = this.skill[id]) { return EFFECT_TABLE[id][level]; }
    /** 1段買うと効果が何倍になるか（画面表示用）。まだ持っていないスキルや、段のないスキルは null */
    stepGain(id) {
      const { step, first } = SKILL_BY_ID[id];
      if (!step || (first && !this.skill[id])) return null;
      return step;
    }
    /** 集めた数による、その種類の玉の威力の倍率 */
    rankPower(type) { return Math.pow(RANK_POWER, Math.floor(this.owned[type] / BALL_RANK)); }
    /** 次に威力が上がるまでに必要な玉の数 */
    toNextRank(type) { return BALL_RANK - this.owned[type] % BALL_RANK; }
    /** 個数の端数を確率で切り上げる（平均が v になる） */
    roll(v) { return Math.floor(v + this.random()); }

    get speedMul() { return this.effect('spd') * this.travelMul; }
    get travelMul() { return Math.pow(Math.max(1, Math.sqrt(this.destroyedInWorld) / TRAVEL_REF), TRAVEL_EXP); }
    get stageHp() { return this.stage === 0 ? 1 : STAGE2_HP * Math.pow(STAGE_HP_GROWTH, this.stage - 1); }
    get stageReward() { return this.stage === 0 ? 1 : STAGE2_REWARD * Math.pow(STAGE_REWARD_GROWTH, this.stage - 1); }
    damage(type) { return this.effect('power') * this.rankPower(type); }
    get pierceMax() { return 8 * this.effect('pierce_len'); }
    // 稲妻の本数と範囲は処理量のため上限があり、超えた分は thunderDamage に回す
    get thunderCount() { return Math.min(MAX_THUNDER_COUNT, 3 * this.effect('thunder_n')); } // 1回の放電で飛ぶ稲妻の本数
    get thunderReach() { return Math.min(60, 12 * Math.pow(this.effect('thunder_n'), 0.6)); } // 稲妻の届く距離（セル）
    get thunderRadius() { return Math.min(MAX_THUNDER_RADIUS, 1.8 * this.effect('thunder_r')); } // 落雷点の破壊半径（セル）
    get thunderChain() { return this.effect('thunder_chain'); }              // 落雷点から次へ飛び移る回数の平均
    get thunderDamage() {
      const over = 3 * this.effect('thunder_n') / this.thunderCount * Math.pow(1.8 * this.effect('thunder_r') / this.thunderRadius, 2);
      return this.damage('thunder') * 2 * this.thunderOverflow * over;
    }
    /** かみなり玉が多く、放電回数が上限に届くときに威力へ掛ける倍率（1以上） */
    get thunderOverflow() { return Math.max(1, this.owned.thunder / this.thunderCooldown / THUNDER_PER_SEC); }
    get poisonGen() { return Math.min(250, 4 * this.effect('poison_spread')); }
    get poisonTick() { return 0.3 / this.effect('poison_speed'); }
    get thunderCooldown() { return THUNDER_COOLDOWN / this.effect('thunder_cd'); }
    get poisonDamage() { return this.damage('poison') * 0.5 * this.effect('poison_power'); }
    get critChance() { return Math.min(0.5, this.effect('crit')); }
    get splitChance() { return this.effect('split'); }
    get homingChance() { return this.effect('homing'); }
    get ghostChance() { return this.effect('pierce_ghost'); }
    get beamChance() { return Math.min(0.8, this.effect('line_beam')); }
    get beamLength() { return Math.min(80, 8 * Math.pow(1.06, this.skill.line_beam)); } // ビームの届く距離（セル）
    // きんの ピクセル：効果を「出やすさ」と「価値」に半分ずつ割り振る
    get goldChance() { return 0.0005 * Math.sqrt(this.effect('gold')); }
    get goldValue() { return GOLD_VALUE * Math.sqrt(this.effect('gold')); }
    get accelMax() { return this.effect('accel'); }                          // れんぞくヒットで上がる速さの上限（倍）
    get incomeMul() { return this.effect('income'); }

    ballRadius(type) { return BALLS[type].radius; }
    ballSpeed(type) { return BALLS[type].speed * (type === 'line' ? this.effect('line_speed') : 1); }
    maxHp(i) { return this.matHp[this.mat[i]]; }
    value(i) { return Math.max(1, Math.round(Math.pow(MATERIALS[this.mat[i]].hp, REWARD_EXP) * this.stageReward)); }

    buildStage() {
      this.art = decodeArt(this.world.key);
      this.dugBits = new Uint8Array(Math.ceil(W * H / 8)); // 掘ったセルのビット列（保存用。壊すたびに更新する）
      // 地層ごとの耐久値。世界2以降は、柔らかい地層がすぐ終わり硬い地層だけが残るのを避けるため、地層どうしの差を縮める
      const spread = this.stage === 0 ? 1 : LATER_TOUGH_EXP;
      this.matHp = MATERIALS.map((m) => m.hp * Math.pow(m.tough, spread) * this.stageHp);
      const seed = this.stage * 7919 + 17;
      const R2 = ARENA_R * ARENA_R, C = W / 2;
      let soft = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * W + x;
          const dx = x + 0.5 - C, dy = y + 0.5 - C;
          const d2 = dx * dx + dy * dy;
          if (d2 > R2) { this.cells[i] = WALL; continue; }
          // ノイズで地層を決める。中心から離れるほど硬い地層が増える
          const n = valueNoise(x / 90, y / 90, seed) * 0.6 + valueNoise(x / 26, y / 26, seed + 1) * 0.25
            + Math.sqrt(d2) / ARENA_R * 0.35 - 0.1;
          let m = 0;
          while (n >= MATERIALS[m].until) m++;
          this.mat[i] = m;
          this.poisoned[i] = 0;
          if (this.art[((y / ART_UNIT) | 0) * ART.GRID + ((x / ART_UNIT) | 0)] & 8) {
            this.cells[i] = HARD;
          } else {
            this.cells[i] = SOFT;
            this.hp[i] = this.matHp[m];
            soft++;
          }
        }
      }
      this.buildPalettes();
      this.softLeft = soft;
      this.dug = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      this.start = this.findStartCell();
      const [sx, sy] = this.start;
      const r = START_HOLE_RADIUS;
      for (let y = sy - r; y <= sy + r; y++) {
        for (let x = sx - r; x <= sx + r; x++) {
          if ((x - sx) ** 2 + (y - sy) ** 2 <= r * r) this.clearCell(y * W + x, false);
        }
      }
      this.softTotal = this.softLeft;
      this.state = 'play';
      this.finaleQueue = null;
      this.stall = 0;
      this.lastSoftLeft = this.softLeft;
      this.recent = [];       // 最近壊れたセルのインデックス（RECENT 個を上書きしながら使う）
      this.recentAt = 0;
      this.stormTimer = 0;
      this.thunderTokens = 8;
      this.fullRedraw = true;
    }

    /**
     * 地層ごとの色の候補（16色）を前計算する。引いた表示でも1粒ずつ見分けられるよう明暗の差を大きく取り、
     * 明るさに合わせて色相も turn 度ずらす
     */
    buildPalettes() {
      const hueShift = this.world.hue;
      this.palettes = MATERIALS.map((m) => {
        const arr = new Int32Array(16);
        for (let k = 0; k < 16; k++) {
          const t = (k - 7.5) / 7.5; // -1（暗い）〜 1（明るい）
          arr[k] = hslToRgb(m.h + hueShift + t * m.turn, m.s, Math.min(0.9, m.l + t * 0.17 + (k === 15 ? 0.08 : 0)));
        }
        return arr;
      });
      this.seed = this.stage * 7919 + 17;
    }

    /** 開始位置：中心に最も近い、周囲に HARD がないセル（中心から外へ正方形の輪を広げて探す） */
    findStartCell() {
      const C = W >> 1, CLEAR = 8;
      const free = (x, y) => {
        for (let yy = y - CLEAR; yy <= y + CLEAR; yy++) {
          for (let xx = x - CLEAR; xx <= x + CLEAR; xx++) if (this.cells[yy * W + xx] !== SOFT) return false;
        }
        return true;
      };
      for (let r = 0; r < C - CLEAR - 1; r++) {
        for (let k = -r; k <= r; k++) {
          for (const [x, y] of [[C + k, C - r], [C + k, C + r], [C - r, C + k], [C + r, C + k]]) {
            if (free(x, y)) return [x, y];
          }
        }
      }
      return [C, C];
    }

    // ---- セル操作 ----

    /** SOFT を EMPTY にし、報酬を加算する。破壊したら true */
    clearCell(i, reward = true) {
      if (this.cells[i] !== SOFT) return false;
      this.cells[i] = EMPTY;
      this.dugBits[i >> 3] |= 1 << (i & 7);
      this.poisoned[i] = 0;
      this.softLeft--;
      this.cleared.push(i);
      // 掘った範囲（カメラの自動追従に使う）
      const x = i % W, y = (i / W) | 0, d = this.dug;
      if (x < d.x0) d.x0 = x; if (x > d.x1) d.x1 = x;
      if (y < d.y0) d.y0 = y; if (y > d.y1) d.y1 = y;
      if (reward) {
        let v = this.value(i) * this.incomeMul;
        if (this.skill.gold > 0 && this.random() < this.goldChance) {
          v *= this.goldValue;
          if (this.fxEnabled) this.fx.push({ t: 'gold', x, y, v });
        }
        this.recent[this.recentAt] = i;
        this.recentAt = (this.recentAt + 1) % RECENT;
        this.coins += v;
        this.totalEarned += v;
        this.totalDestroyed++;
      }
      return true;
    }

    /** SOFT に dmg のダメージを与える。破壊したら true */
    damageCell(i, dmg) {
      if (this.cells[i] !== SOFT) return false;
      if (this.hp[i] > dmg) {
        this.hp[i] -= dmg;
        this.dirty.push(i);
        return false;
      }
      return this.clearCell(i);
    }

    /** 円内の SOFT に dmg のダメージを与え、破壊数を返す */
    blast(cx, cy, r, dmg) {
      let n = 0;
      const r2 = r * r;
      for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++) {
        for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy <= r2 && this.damageCell(y * W + x, dmg)) n++;
        }
      }
      return n;
    }

    /** セルの色の番号（地層 × 16 + 0〜15）。palettes[番号 >> 4][番号 & 15] が実際の色 */
    tint(x, y) { return this.mat[y * W + x] << 4 | (hash2(x, y, this.seed) * 16) | 0; }

    isSolid(x, y) {
      if (x < 0 || y < 0 || x >= W || y >= H) return true;
      return this.cells[y * W + x] !== EMPTY;
    }

    // ---- ボール ----

    /** 掘った範囲の中からランダムに空きセルを選ぶ（見つからなければ開始位置） */
    randomEmptyCell() {
      const d = this.dug;
      for (let k = 0; k < 40; k++) {
        const x = (d.x0 + this.random() * (d.x1 - d.x0 + 1)) | 0, y = (d.y0 + this.random() * (d.y1 - d.y0 + 1)) | 0;
        if (this.cells[y * W + x] === EMPTY) return [x, y];
      }
      return this.start;
    }

    addBall(type) {
      const [cx, cy] = this.randomEmptyCell();
      const a = this.random() * Math.PI * 2;
      const b = { type, x: cx + 0.5, y: cy + 0.5, dx: Math.cos(a), dy: Math.sin(a), pierce: this.pierceMax, cd: 0, boost: 1, over: 1, life: Infinity };
      if (type === 'line') {
        // まっすぐ玉は上下左右のいずれかにだけ進む
        const d = (this.random() * 4) | 0;
        b.dx = [1, -1, 0, 0][d]; b.dy = [0, 0, 1, -1][d];
      } else {
        this.fixAngle(b);
      }
      this.balls.push(b);
      return b;
    }

    respawnBalls() {
      this.balls = [];
      this.splitCount = 0;
      this.pCount = 0;
      this.poisoned.fill(0);
      for (const type of BALL_IDS) {
        for (let k = 0; k < this.owned[type]; k++) this.addBall(type);
      }
    }

    /** 反射時に角度をわずかに揺らし、水平・垂直に近い軌道を避ける（同じ軌道の無限ループ防止） */
    fixAngle(b) {
      const a = Math.atan2(b.dy, b.dx) + (this.random() - 0.5) * 0.12;
      b.dx = Math.cos(a); b.dy = Math.sin(a);
      const MIN = 0.2;
      if (Math.abs(b.dx) < MIN) { b.dx = MIN * (b.dx < 0 ? -1 : 1); b.dy = Math.sign(b.dy || 1) * Math.sqrt(1 - MIN * MIN); }
      if (Math.abs(b.dy) < MIN) { b.dy = MIN * (b.dy < 0 ? -1 : 1); b.dx = Math.sign(b.dx || 1) * Math.sqrt(1 - MIN * MIN); }
    }

    /** ボールが (x, y) のセルに衝突したときの処理。破壊数を返す */
    hit(b, x, y) {
      if (x < 0 || y < 0 || x >= W || y >= H || this.cells[y * W + x] === WALL) return 0;
      const r = this.ballRadius(b.type);
      if (b.type === 'poison') this.infect(x + 0.5, y + 0.5, r + 1);
      const dmg = this.damage(b.type) * b.over;
      let n = this.blast(x + 0.5, y + 0.5, r, dmg);
      if (this.skill.crit > 0 && this.random() < this.critChance) {
        n += this.blast(x + 0.5, y + 0.5, CRIT_RADIUS, dmg * CRIT_DAMAGE);
        if (this.fxEnabled) this.fx.push({ t: 'crit', x: x + 0.5, y: y + 0.5 });
      }
      if (b.type === 'normal' && n > 0) {
        b.boost = Math.min(this.accelMax, b.boost + 0.08);
        if (b.life === Infinity && this.splitCount < MAX_SPLIT && this.random() < this.splitChance) this.split(b);
      }
      if (this.fxEnabled && n > 0) this.fx.push({ t: 'pop', x: x + 0.5, y: y + 0.5 });
      if (b.type === 'thunder' && b.cd <= 0 && this.thunderTokens >= 1) {
        this.thunderTokens--;
        b.cd = this.thunderCooldown;
        this.thunder(x + 0.5, y + 0.5);
      }
      if (b.type === 'line' && this.skill.line_beam > 0 && b.cd <= 0 && this.random() < this.beamChance) {
        b.cd = BEAM_COOLDOWN;
        this.beam(x, y);
      }
      return n;
    }

    /** ぶんれつ：同じ場所から、一定時間で消えるふつうの玉を出す */
    split(b) {
      const c = this.addBall('normal');
      c.x = b.x; c.y = b.y; c.life = SPLIT_LIFE; c.boost = b.boost;
      this.splitCount++;
    }

    /** じゅうじビーム：上下左右の SOFT に、線（HARD）を通り抜けてダメージを与える */
    beam(x, y) {
      const len = this.beamLength, dmg = this.damage('line') * 2, segs = [];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        let k = 1;
        for (; k <= len; k++) {
          const cx = x + dx * k, cy = y + dy * k;
          if (cx < 0 || cy < 0 || cx >= W || cy >= H || this.cells[cy * W + cx] === WALL) break;
          this.damageCell(cy * W + cx, dmg);
        }
        segs.push([x + 0.5, y + 0.5, x + 0.5 + dx * k, y + 0.5 + dy * k]);
      }
      if (this.fxEnabled) this.fx.push({ t: 'beam', x, y, segs });
    }

    /** 最近壊れた場所を1つ返す（なければ null） */
    recentCell() {
      if (!this.recent.length) return null;
      const i = this.recent[(this.random() * this.recent.length) | 0];
      return [i % W + 0.5, ((i / W) | 0) + 0.5];
    }

    /** てんらい：最近壊れた場所の近くへ、空から大きな稲妻を落とす */
    storm() {
      const t = this.recentCell();
      if (!t) return;
      const h = Math.max(20, (this.dug.y1 - this.dug.y0) * 0.3);
      this.thunder(t[0], t[1], 2, [t[0] + (this.random() - 0.5) * h * 0.4, t[1] - h]);
    }

    /**
     * 稲妻の着弾点を探す。(x, y) から角度 a の方向へ reach セルまで進み、最初に当たった
     * ピクセル（SOFT / HARD）の位置を返す。円の外側（WALL）に当たった場合は null
     */
    boltTarget(x, y, a, reach) {
      const dx = Math.cos(a), dy = Math.sin(a);
      for (let d = 1.5; d <= reach; d += 1) {
        const tx = x + dx * d, ty = y + dy * d;
        const cx = Math.floor(tx), cy = Math.floor(ty);
        if (cx < 0 || cy < 0 || cx >= W || cy >= H) return null;
        const cell = this.cells[cy * W + cx];
        if (cell === WALL) return null;
        if (cell !== EMPTY) return [tx, ty];
      }
      return [x + dx * reach, y + dy * reach];
    }

    /**
     * かみなり：衝突点から thunderCount 本の稲妻を放射状に飛ばし、最初に当たったピクセルの周囲を破壊する。
     * thunderChain が 1 以上なら、着弾点からさらに別の方向へ稲妻が飛び移る（連鎖）
     * @param {number} [scale=1] 本数・距離・威力の倍率
     * @param {number[]} [sky] 空からの落雷として描く場合の始点 [x, y]
     */
    thunder(x, y, scale = 1, sky = null) {
      const segs = [];   // 演出用の線分 [x0, y0, x1, y1]
      const hits = [];   // 演出用の着弾点 [x, y]
      const reach = this.thunderReach * scale, r = this.thunderRadius * (scale > 1 ? 1.4 : 1), dmg = this.thunderDamage * scale;
      const count = this.roll(this.thunderCount * scale), chainMean = this.thunderChain;
      let n = 0;
      if (sky) { segs.push([...sky, x, y]); n += this.blast(x, y, r * 2, dmg); }
      for (let k = 0; k < count; k++) {
        let sx = x, sy = y;
        let a = (k + this.random()) / count * Math.PI * 2;
        const chain = chainMean > 0 ? this.roll(chainMean) : 0;
        for (let j = 0; j <= chain; j++) {
          const t = this.boltTarget(sx, sy, a, j === 0 ? reach : reach * 0.8);
          if (!t) break;
          n += this.blast(t[0], t[1], r, dmg);
          segs.push([sx, sy, t[0], t[1]]);
          hits.push(t);
          [sx, sy] = t;
          a += (this.random() - 0.5) * Math.PI * 1.2; // 連鎖は少し向きを変えて進む
        }
      }
      if (this.fxEnabled) this.fx.push({ t: 'bolt', x, y, segs, hits, r, n, big: !!sky });
    }

    /** どく：円内の SOFT を感染させる */
    infect(cx, cy, r) {
      const r2 = r * r;
      for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++) {
        for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy <= r2) this.addPoison(y * W + x, this.roll(this.poisonGen));
        }
      }
    }

    addPoison(i, gen) {
      if (this.cells[i] !== SOFT || this.poisoned[i] || this.pCount >= POISON_MAX) return;
      this.poisoned[i] = 1;
      this.pIdx[this.pCount] = i;
      this.pGen[this.pCount] = gen;
      this.pCount++;
      this.dirty.push(i);
    }

    /**
     * 毒の進行：感染セルにダメージを与え、世代が残っていれば隣のセルへ広げる。
     * 全体を一度に処理すると画面が止まるため、poisonTick 秒でリストを一巡するよう毎フレーム少しずつ進める
     */
    advancePoison(dt) {
      if (!this.pCount) return;
      const dmg = this.poisonDamage, spore = this.effect('poison_spore');
      this.poisonBudget = Math.min(this.pCount, this.poisonBudget + this.pCount * dt / this.poisonTick);
      for (; this.poisonBudget >= 1 && this.pCount > 0; this.poisonBudget--) {
        if (this.poisonAt >= this.pCount) this.poisonAt = 0;
        const k = this.poisonAt, i = this.pIdx[k], gen = this.pGen[k];
        if (this.cells[i] === SOFT) {
          if (gen > 0 && this.random() < 0.6) {
            const x = i % W, y = (i / W) | 0;
            const dir = (this.random() * 4) | 0;
            const nb = dir === 0 ? (x > 0 ? i - 1 : -1) : dir === 1 ? (x < W - 1 ? i + 1 : -1)
              : dir === 2 ? (y > 0 ? i - W : -1) : (y < H - 1 ? i + W : -1);
            if (nb >= 0) this.addPoison(nb, gen - 1);
          }
          if (!this.damageCell(i, dmg)) { this.poisonAt++; continue; }
          if (spore > 0 && this.random() < spore) {
            // どくの ほうし：少し離れたセルへ飛び移る
            const a = this.random() * Math.PI * 2, d = 4 + this.random() * 16;
            const sx = Math.round(i % W + Math.cos(a) * d), sy = Math.round(((i / W) | 0) + Math.sin(a) * d);
            if (sx >= 0 && sy >= 0 && sx < W && sy < H) this.addPoison(sy * W + sx, this.roll(this.poisonGen));
          }
        }
        // 壊れたセルはリストから外し、末尾の要素で穴を埋める（次に同じ位置を処理する）
        this.poisoned[i] = 0;
        this.pCount--;
        this.pIdx[k] = this.pIdx[this.pCount];
        this.pGen[k] = this.pGen[this.pCount];
      }
    }

    stepBall(b, dist) {
      const nx = b.x + b.dx * dist, ny = b.y + b.dy * dist;
      const cx = Math.floor(nx), cy = Math.floor(ny);
      if (!this.isSolid(cx, cy)) { b.x = nx; b.y = ny; return; }

      // つらぬき玉は SOFT を壊せる限り直進する（残り回数を消費）
      if (b.type === 'pierce' && b.pierce > 0 && this.cells[cy * W + cx] === SOFT) {
        this.hit(b, cx, cy);
        if (this.cells[cy * W + cx] === EMPTY) {
          b.pierce--;
          b.x = nx; b.y = ny;
          return;
        }
      }

      const ox = Math.floor(b.x), oy = Math.floor(b.y);
      // せんぬけ：つらぬき玉が HARD へ入る。いったん入ったら出るまで通り抜ける
      if (b.type === 'pierce' && this.skill.pierce_ghost > 0 && this.cells[cy * W + cx] === HARD
        && (this.cells[oy * W + ox] === HARD || this.random() < this.ghostChance)) {
        b.x = nx; b.y = ny;
        return;
      }

      const blocked = this.cells[cy * W + cx] !== SOFT; // 壊せないもの（線・外周）に当たった
      const hitX = this.isSolid(cx, oy);
      const hitY = this.isSolid(ox, cy);
      if (hitX) { this.hit(b, cx, oy); b.dx = -b.dx; }
      if (hitY) { this.hit(b, ox, cy); b.dy = -b.dy; }
      if (!hitX && !hitY) { this.hit(b, cx, cy); b.dx = -b.dx; b.dy = -b.dy; }
      b.pierce = this.pierceMax;
      if (b.type === 'line') {
        // ときどき90度曲がり、迷路のように掘り進む
        if (this.random() < 0.3) { const t = b.dx; b.dx = b.dy * (this.random() < 0.5 ? 1 : -1); b.dy = t * (this.random() < 0.5 ? 1 : -1); }
        if (b.dx === 0 && b.dy === 0) b.dx = 1;
      } else {
        if (blocked && this.skill.homing > 0 && this.random() < this.homingChance) {
          // ねらいうち：最近壊れた場所へ向きを変える
          const t = this.recentCell();
          const d = t ? Math.hypot(t[0] - b.x, t[1] - b.y) : 0;
          if (d > 2) { b.dx = (t[0] - b.x) / d; b.dy = (t[1] - b.y) / d; }
        }
        this.fixAngle(b);
      }
    }

    // ---- 進行 ----

    update(dt) {
      if (this.state === 'reveal') return;
      if (this.state === 'play') {
        const base = BASE_SPEED * this.speedMul * dt;
        for (const b of this.balls) {
          if (b.cd > 0) b.cd -= dt;
          b.life -= dt;
          if (b.boost > 1) b.boost = Math.max(1, b.boost - dt * 0.25); // 当たらない間は少しずつ元の速さへ戻る
          const want = base * this.ballSpeed(b.type) * b.boost, dist = Math.min(want, MAX_BALL_SPEED * dt);
          b.over = want / dist;
          const steps = Math.max(1, Math.ceil(dist / 0.7));
          const d = dist / steps;
          for (let s = 0; s < steps; s++) this.stepBall(b, d);
        }
        if (this.splitCount > 0) {
          this.balls = this.balls.filter((b) => b.life > 0);
          this.splitCount = this.balls.reduce((n, b) => n + (b.life !== Infinity), 0);
        }
        if (this.skill.storm > 0) {
          this.stormTimer += dt;
          const every = STORM_INTERVAL / this.effect('storm');
          while (this.stormTimer >= every) { this.stormTimer -= every; this.storm(); }
        }
        this.thunderTokens = Math.min(8, this.thunderTokens + THUNDER_PER_SEC * dt);
        this.advancePoison(dt);
        this.checkMilestone();
        // 届かない場所だけが残ると減らなくなるので、一定時間変化がなければ自動消去へ進む
        if (this.softLeft === this.lastSoftLeft) this.stall += dt; else { this.stall = 0; this.lastSoftLeft = this.softLeft; }
        if (this.softLeft <= this.softTotal * FINALE_RATIO || this.stall > STALL_SECONDS) this.startFinale();
      } else if (this.state === 'finale') {
        this.finaleTimer += dt;
        const target = Math.floor(this.finaleQueue.length * Math.min(1, this.finaleTimer / FINALE_DURATION));
        while (this.finaleDone < target) this.clearCell(this.finaleQueue[this.finaleDone++]);
        if (this.finaleDone >= this.finaleQueue.length) {
          this.state = 'reveal';
          if (this.fxEnabled) this.fx.push({ t: 'reveal' });
        }
      }
    }

    checkMilestone() {
      while (this.nextMilestone < MILESTONES.length && this.destroyedInWorld >= MILESTONES[this.nextMilestone]) {
        if (this.fxEnabled) this.fx.push({ t: 'milestone', n: MILESTONES[this.nextMilestone] });
        this.nextMilestone++;
      }
    }

    startFinale() {
      const q = [];
      for (let i = 0; i < W * H; i++) if (this.cells[i] === SOFT) q.push(i);
      // 外側から中心へ向かって消していく
      const c = W / 2;
      const d = (i) => -(((i % W) - c) ** 2 + (((i / W) | 0) - c) ** 2);
      q.sort((a, b) => d(a) - d(b));
      this.finaleQueue = q;
      this.finaleDone = 0;
      this.finaleTimer = 0;
      this.state = 'finale';
      if (this.fxEnabled) this.fx.push({ t: 'finale' });
    }

    nextStage() {
      this.stage++;
      this.buildStage();
      this.nextMilestone = 0;
      this.respawnBalls();
    }

    // ---- 購入（ボールとスキル） ----
    // id はボールの種類（'normal' など）またはスキル ID（'spd' など）

    isBall(id) { return id in BALLS; }
    def(id) { return this.isBall(id) ? BALLS[id] : SKILL_BY_ID[id]; }

    count(id) { return this.isBall(id) ? this.owned[id] : this.skill[id]; }

    cost(id) {
      const d = this.def(id);
      const off = this.isBall(id) ? this.effect('discount') : 1; // おとくいさま
      return Math.floor(d.base * off * Math.pow(d.mul, this.count(id) - (id === 'normal' ? START_BALLS : 0)));
    }

    /** ボールは解放済みか、スキルは親スキルを取得済みか */
    isAvailable(id) {
      if (this.isBall(id)) return !BALLS[id].unlock || this.skill[BALLS[id].unlock] > 0;
      const p = SKILL_BY_ID[id].parent;
      return !p || this.skill[p] > 0;
    }

    isMaxed(id) {
      if (this.isBall(id)) return this.owned[id] >= MAX_BALLS_PER_TYPE;
      return this.skill[id] >= this.maxLevel(id);
    }

    /** スキルの上限。grow を持つスキルは、世界を1つクリアするごとに上限が上がる */
    maxLevel(id) { const k = SKILL_BY_ID[id]; return k.max + (k.grow || 0) * this.stage; }

    canBuy(id) { return this.isAvailable(id) && !this.isMaxed(id) && this.coins >= this.cost(id); }

    /** いま買えるもの（解放済み・上限未満）の ID 一覧 */
    offers() { return [...BALL_IDS, ...SKILLS.map((k) => k.id)].filter((id) => this.isAvailable(id) && !this.isMaxed(id)); }

    buy(id) {
      if (!this.canBuy(id)) return false;
      this.coins -= this.cost(id);
      if (this.isBall(id)) {
        this.owned[id]++;
        if (this.state === 'play') this.addBall(id);
      } else {
        this.skill[id]++;
      }
      return true;
    }

    // ---- 保存と復元 ----
    // 掘った状態は EMPTY のビット列（Uint8Array）で返す。圧縮と保存は main.js が行う

    serialize() {
      return {
        meta: {
          v: 7, coins: this.coins, totalEarned: this.totalEarned, totalDestroyed: this.totalDestroyed,
          stage: this.stage, owned: this.owned, skill: this.skill, revealed: this.state === 'reveal',
        },
        bits: this.dugBits.slice(),
      };
    }

    restore(meta, bits) {
      if (!meta || meta.v !== 7 || !bits || bits.length !== Math.ceil(W * H / 8)) return false;
      this.coins = meta.coins; this.totalEarned = meta.totalEarned; this.totalDestroyed = meta.totalDestroyed;
      this.stage = meta.stage;
      Object.assign(this.owned, meta.owned); Object.assign(this.skill, meta.skill);
      this.buildStage();
      for (let i = 0; i < W * H; i++) {
        if (bits[i >> 3] & (1 << (i & 7))) this.clearCell(i, false);
      }
      this.nextMilestone = 0;
      while (this.nextMilestone < MILESTONES.length && this.destroyedInWorld >= MILESTONES[this.nextMilestone]) this.nextMilestone++;
      if (meta.revealed) { this.state = 'reveal'; for (let i = 0; i < W * H; i++) this.clearCell(i, false); }
      this.respawnBalls();
      this.cleared = [];
      this.dirty = [];
      this.fullRedraw = true;
      return true;
    }
  }

  // nextMilestone はコンストラクタ内の buildStage より後で初期化する必要があるため、プロトタイプに既定値を置く
  Game.prototype.nextMilestone = 0;

  const api = { Game, BALLS, BALL_IDS, BALL_RANK, RANK_POWER, SKILLS, WORLDS, MATERIALS, W, H, ARENA_R, ART_UNIT, EMPTY, SOFT, HARD, WALL };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DotCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
