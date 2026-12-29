/*
 * ドット崩し（試作）— WebGL2 レンダラー
 *
 * 世界の全セル（W×H）を「1セル = 1テクセル」のテクスチャとして GPU に置き、毎フレーム、画面の画素ごとに
 * その画素に入るセルを直接読んで色を決める。セルをまとめた縮小版は持たないため、倍率を連続的に変えられる。
 *
 * 1セルのデータ（R32UI）:
 *   bit 0-5   色の番号（地層 << 4 | 0〜15）
 *   bit 6-7   種別（KIND_*）
 *   bit 8-9   表面からの近さ（0 = 奥、1 = 表面の1つ奥、2 = 表面）
 *   bit 10-12 残りの耐久値（0〜7。7 = 無傷）
 *   bit 13    毒に感染している
 *   bit 14-31 最後に壊れた・当たった時刻（tick。18bit で一巡する）
 */
(function () {
  'use strict';

  const { W, H, ART_UNIT, EMPTY, SOFT, WALL } = window.DotCore;
  const ART_GRID = window.DotArt.GRID;

  const KIND_EMPTY = 0, KIND_SOLID = 1, KIND_WALL = 2, KIND_RIM = 3;
  const TICK_MASK = 0x3ffff;       // tick の一巡（18bit）
  const GLOW_STEPS = 16;           // 壊れた跡が光っている時間（tick 単位）
  const HIT_STEPS = 4;             // 当たったセルが光っている時間（tick 単位）
  const POINTS_PER_DRAW = 65536;   // 変化したセルを一度に書き込む数
  const QUAD_BYTES = 20;           // 四角1個のデータ量（x, y, 幅, 高さ: float32 / 色: uint8×4）
  const MAX_QUADS = 32768;

  const CELL_VS = `#version 300 es
layout(location = 0) in uvec2 cell; // (セルの番号, 新しい値)
flat out uint value;
void main() {
  vec2 p = vec2(float(cell.x % ${W}u), float(cell.x / ${W}u)) + 0.5;
  gl_Position = vec4(p / vec2(${W}.0, ${H}.0) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  value = cell.y;
}`;
  const CELL_FS = `#version 300 es
precision highp float;
precision highp int;
flat in uint value;
out uint result;
void main() { result = value; }`;

  const FULLSCREEN_VS = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0); }`;

  // 色の表（LUT）の行: 0-3 = 表面からの近さ（3 = 当たった瞬間）、4-19 = 壊れた跡の光、20 = 毒、21 = 地層によらない色
  const LUT_ROWS = 22;
  const TERRAIN_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D cells;
uniform sampler2D lut;
uniform usampler2D art;
uniform vec2 origin;    // 画面の左上のセル座標
uniform float scale;    // 1画素に入るセルの数（1辺）
uniform float viewH;
uniform uint tick;
uniform float reveal;   // 完成演出で濃淡が広がった半径（絵の升の単位）。負の無限大に近い値は「線画だけ」
uniform bool revealing;
out vec4 color;

vec3 common_(int k) { return texelFetch(lut, ivec2(k, 21), 0).rgb; }

/** 完成演出のセルの色 */
vec3 revealColor(ivec2 c, uint v) {
  if (((v >> 6) & 3u) >= 2u) return common_(1);
  ivec2 a = c / ${ART_UNIT};
  uint t = texelFetch(art, a, 0).r;
  float d = reveal - length(vec2(a) - ${ART_GRID / 2}.0) - float(((a.x * 73 + a.y * 151) ^ (a.x * a.y)) & 31);
  if (d < 0.0) return common_((t & 8u) != 0u ? 3 : 0);
  if (d < 7.0) return texelFetch(lut, ivec2(int(v & 63u), 4 + int(d * 0.6)), 0).rgb;
  return common_(4 + int(t & 7u));
}

/** セルの色と、縮小表示で優先して見せる順位（大きいほど優先） */
vec3 cellColor(uint v, out uint rank) {
  int tint = int(v & 63u);
  uint kind = (v >> 6) & 3u;
  uint age = (tick - (v >> 14)) & ${TICK_MASK}u;
  rank = 0u;
  if (kind == ${KIND_EMPTY}u) {
    if (age >= ${GLOW_STEPS}u) return common_(0);
    rank = age < 8u ? 5u : 2u;
    return texelFetch(lut, ivec2(tint, 4 + int(age)), 0).rgb;
  }
  if (kind == ${KIND_WALL}u) return common_(1);
  if (kind == ${KIND_RIM}u) { rank = 3u; return common_(2); }
  uint shade = (v >> 8) & 3u;
  if ((v & 8192u) != 0u) { rank = 4u; return texelFetch(lut, ivec2(tint, 20), 0).rgb; }
  rank = shade * 2u;
  if (shade == 2u && age < ${HIT_STEPS}u) return texelFetch(lut, ivec2(tint, 3), 0).rgb;
  vec3 c = texelFetch(lut, ivec2(tint, int(shade)), 0).rgb;
  if (shade == 2u) c = mix(common_(0), c, 0.4 + 0.6 * float((v >> 10) & 7u) / 7.0); // 削れたセルは暗くする
  return c;
}

void main() {
  vec2 p = origin + vec2(gl_FragCoord.x, viewH - gl_FragCoord.y) * scale; // 画素の中心のセル座標
  // 拡大時は画素の中心にある1セルだけを読む（セルの境目がにじまない）。縮小時は画素に入る全セルを読む
  float span = scale * smoothstep(0.9, 1.9, scale);
  vec2 lo = p - span * 0.5, hi = p + span * 0.5;
  ivec2 from = ivec2(floor(lo)), to = max(from, ivec2(ceil(hi)) - 1);
  vec3 sum = vec3(0.0), rep = vec3(0.0);
  float total = 0.0;
  uint best = 0u;
  for (int y = from.y; y <= to.y; y++) {
    float wy = span > 0.0 ? min(hi.y, float(y + 1)) - max(lo.y, float(y)) : 1.0;
    for (int x = from.x; x <= to.x; x++) {
      float w = span > 0.0 ? wy * (min(hi.x, float(x + 1)) - max(lo.x, float(x))) : 1.0;
      ivec2 c = ivec2(x, y);
      vec3 col;
      uint rank = 0u;
      if (c.x < 0 || c.y < 0 || c.x >= ${W} || c.y >= ${H}) col = common_(1);
      else {
        uint v = texelFetch(cells, c, 0).r;
        col = revealing ? revealColor(c, v) : cellColor(v, rank);
      }
      sum += col * w;
      total += w;
      // 代表のセル: 順位が最も高いもの。同順位はセルごとに固定の乱数で決め、カメラが動いても入れ替わりにくくする
      uint key = ((rank + 1u) << 16) | (((uint(x) * 73856093u) ^ (uint(y) * 19349663u)) >> 7 & 65535u);
      if (key > best) { best = key; rep = col; }
    }
  }
  vec3 avg = sum / max(total, 1e-6);
  // 平均だけでは境目がぼやけるため、代表のセルの色を強く残す。完成した絵は平均でなめらかに見せる
  color = vec4(revealing ? avg : mix(avg, rep, (best >> 16) > 3u ? 0.9 : 0.6), 1.0);
}`;

  const QUAD_VS = `#version 300 es
layout(location = 0) in vec4 rect;  // 左上の x, y, 幅, 高さ（デバイスピクセル）
layout(location = 1) in vec4 tone;
uniform vec2 view;
out vec4 c;
void main() {
  vec2 p = rect.xy + rect.zw * vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  gl_Position = vec4(p.x / view.x * 2.0 - 1.0, 1.0 - p.y / view.y * 2.0, 0.0, 1.0);
  c = tone;
}`;
  const QUAD_FS = `#version 300 es
precision mediump float;
in vec4 c;
out vec4 color;
void main() { color = vec4(c.rgb * c.a, c.a); }`;

  /**
   * canvas に描くレンダラーを作る。WebGL2 が使えない環境では null を返す。
   * 描く順序: apply()（セルの変化の反映）→ drawTerrain() → quad() を任意の回数 → flush()
   */
  function createRenderer(canvas) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'high-performance' });
    if (!gl || gl.getParameter(gl.MAX_TEXTURE_SIZE) < Math.max(W, H)) return null;

    const vis = new Uint32Array(W * H); // セルのデータの CPU 側の写し
    const points = new Uint32Array(POINTS_PER_DRAW * 2);
    const quadData = new ArrayBuffer(MAX_QUADS * QUAD_BYTES);
    const quadF = new Float32Array(quadData), quadC = new Int32Array(quadData);
    let quads = 0;
    let res = null;           // GPU 側の資源（コンテキストが失われたら作り直す）
    let lutData = null, artData = null;

    function program(vs, fs) {
      const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) {
        throw new Error(`シェーダーを作成できませんでした: ${gl.getProgramInfoLog(p)} ${gl.getAttachedShaders(p).map((s) => gl.getShaderInfoLog(s)).join(' ')}`);
      }
      const u = {};
      for (let k = 0; k < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); k++) {
        const { name } = gl.getActiveUniform(p, k);
        u[name] = gl.getUniformLocation(p, name);
      }
      return { p, u };
    }
    function texture(unit, format, w, h) {
      const t = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
      for (const f of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, f, gl.NEAREST);
      for (const f of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, f, gl.CLAMP_TO_EDGE);
      return t;
    }
    function init() {
      const cell = program(CELL_VS, CELL_FS), terrain = program(FULLSCREEN_VS, TERRAIN_FS), quad = program(QUAD_VS, QUAD_FS);
      const cellTex = texture(0, gl.R32UI, W, H);
      texture(1, gl.RGBA8, 64, LUT_ROWS);
      texture(2, gl.R8UI, ART_GRID, ART_GRID);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cellTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);

      const pointVao = gl.createVertexArray(), pointBuf = gl.createBuffer();
      gl.bindVertexArray(pointVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, pointBuf);
      gl.bufferData(gl.ARRAY_BUFFER, points.byteLength, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribIPointer(0, 2, gl.UNSIGNED_INT, 0, 0);

      const quadVao = gl.createVertexArray(), quadBuf = gl.createBuffer();
      gl.bindVertexArray(quadVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
      gl.bufferData(gl.ARRAY_BUFFER, quadData.byteLength, gl.STREAM_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, QUAD_BYTES, 0);
      gl.vertexAttribDivisor(0, 1);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, QUAD_BYTES, 16);
      gl.vertexAttribDivisor(1, 1);

      const emptyVao = gl.createVertexArray();
      gl.useProgram(terrain.p);
      gl.uniform1i(terrain.u.cells, 0);
      gl.uniform1i(terrain.u.lut, 1);
      gl.uniform1i(terrain.u.art, 2);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      res = { cellTex, cell, terrain, quad, fbo, pointVao, pointBuf, quadVao, quadBuf, emptyVao };
    }

    /** CPU 側の写しと色の表をすべて GPU へ送る */
    function uploadAll() {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.activeTexture(gl.TEXTURE0);
      const ROWS = 256;
      for (let y = 0; y < H; y += ROWS) {
        const n = Math.min(ROWS, H - y);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, W, n, gl.RED_INTEGER, gl.UNSIGNED_INT, vis.subarray(y * W, (y + n) * W));
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, LUT_ROWS, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(lutData.buffer));
      gl.activeTexture(gl.TEXTURE2);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, ART_GRID, ART_GRID, gl.RED_INTEGER, gl.UNSIGNED_BYTE, artData);
    }
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); res = null; });
    canvas.addEventListener('webglcontextrestored', () => { init(); if (lutData) uploadAll(); });
    init();

    // 表面からの近さを調べる相手（隣 = 表面、斜めと2つ隣 = 表面の1つ奥）
    const NEAR = [-1, 1, -W, W];
    const FAR = [-W - 1, -W + 1, W - 1, W + 1, -2, 2, -2 * W, 2 * W];

    /** 世界全体のセルのデータを作り直して送る。lut は色の表（64×LUT_ROWS、RGBA の Int32） */
    function rebuild(game, lut, tick) {
      const { cells, mat, hp, poisoned } = game;
      const old = (tick - 1000 & TICK_MASK) << 14; // 光り終わった時刻
      for (let y = 0, i = 0; y < H; y++) {
        for (let x = 0; x < W; x++, i++) {
          const c = cells[i];
          if (c === WALL) { vis[i] = KIND_WALL << 6 | old; continue; }
          let v = game.tint(x, y) | old;
          if (c !== EMPTY) {
            v |= KIND_SOLID << 6 | 7 << 10;
            if (c === SOFT) {
              const max = game.matHp[mat[i]];
              if (hp[i] < max) v = v & ~(7 << 10) | (hp[i] / max * 7 | 0) << 10;
              if (poisoned[i]) v |= 8192;
            }
          }
          vis[i] = v;
        }
      }
      // 外周の輪と、空きセルの周囲の明るさ
      for (let i = 2 * W; i < W * (H - 2); i++) {
        const c = cells[i];
        if (c === WALL) continue;
        for (const d of NEAR) if (cells[i + d] === WALL) vis[i + d] = KIND_RIM << 6 | old;
        if (c === EMPTY) shadeAround(i, null);
      }
      lutData = lut;
      artData = game.art;
      if (res) uploadAll();
    }

    /** 空きセル i の周囲にある固体セルを明るくする。変えたセルの番号を out に追加する */
    function shadeAround(i, out) {
      for (const d of NEAR) {
        const j = i + d, v = vis[j];
        if ((v >> 6 & 3) === KIND_SOLID && (v >> 8 & 3) < 2) { vis[j] = v & ~768 | 512; if (out) out.push(j); }
      }
      for (const d of FAR) {
        const j = i + d, v = vis[j];
        if ((v >> 6 & 3) === KIND_SOLID && (v >> 8 & 3) < 1) { vis[j] = v | 256; if (out) out.push(j); }
      }
    }

    const changed = [];
    /** このフレームで壊れたセル（game.cleared）と、当たったセル（game.dirty）を反映する */
    function apply(game, tick) {
      const { cells, mat, hp, poisoned } = game;
      const stamp = (tick & TICK_MASK) << 14;
      changed.length = 0;
      for (const i of game.cleared) {
        vis[i] = vis[i] & 63 | stamp;
        changed.push(i);
        shadeAround(i, changed);
      }
      for (const i of game.dirty) {
        if (cells[i] !== SOFT) continue;
        vis[i] = vis[i] & 0x3ff | (hp[i] / game.matHp[mat[i]] * 7 | 0) << 10 | (poisoned[i] ? 8192 : 0) | stamp;
        changed.push(i);
      }
      if (!changed.length || !res) return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, res.fbo);
      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.useProgram(res.cell.p);
      gl.bindVertexArray(res.pointVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, res.pointBuf);
      // 書き込み先と同じテクスチャを読み取り用に結び付けたままにできないため、いったん外す
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      for (let k = 0; k < changed.length;) {
        const n = Math.min(POINTS_PER_DRAW, changed.length - k);
        for (let q = 0; q < n; q++, k++) { points[q * 2] = changed[k]; points[q * 2 + 1] = vis[changed[k]]; }
        gl.bufferData(gl.ARRAY_BUFFER, points.byteLength, gl.STREAM_DRAW);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, points, 0, n * 2);
        gl.drawArrays(gl.POINTS, 0, n);
      }
      gl.bindTexture(gl.TEXTURE_2D, res.cellTex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /** 地形を描く。(ox, oy) = セル (0, 0) の画面上の位置、z = 1セルの大きさ（デバイスピクセル）。reveal は完成演出の半径（演出中でなければ null） */
    function drawTerrain(ox, oy, z, tick, reveal) {
      quads = 0;
      if (!res) return;
      const { u } = res.terrain;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.BLEND);
      gl.useProgram(res.terrain.p);
      gl.bindVertexArray(res.emptyVao);
      gl.uniform2f(u.origin, -ox / z, -oy / z);
      gl.uniform1f(u.scale, 1 / z);
      gl.uniform1f(u.viewH, canvas.height);
      gl.uniform1ui(u.tick, tick & TICK_MASK);
      gl.uniform1i(u.revealing, reveal === null ? 0 : 1);
      gl.uniform1f(u.reveal, reveal === null ? 0 : reveal);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /** 四角を1つ描く（デバイスピクセル）。color は RGBA の Int32（上位8ビットが不透明度） */
    function quad(x, y, w, h, color) {
      if (x >= canvas.width || y >= canvas.height || x + w <= 0 || y + h <= 0) return;
      if (quads === MAX_QUADS) flush();
      const k = quads++ * 5;
      quadF[k] = x; quadF[k + 1] = y; quadF[k + 2] = w; quadF[k + 3] = h; quadC[k + 4] = color;
    }

    /** ためた四角を画面に描く */
    function flush() {
      if (quads && res) {
        gl.enable(gl.BLEND);
        gl.useProgram(res.quad.p);
        gl.uniform2f(res.quad.u.view, canvas.width, canvas.height);
        gl.bindVertexArray(res.quadVao);
        gl.bindBuffer(gl.ARRAY_BUFFER, res.quadBuf);
        gl.bufferData(gl.ARRAY_BUFFER, quadData.byteLength, gl.STREAM_DRAW);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, quadF, 0, quads * 5);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, quads);
      }
      quads = 0;
    }

    return { rebuild, apply, drawTerrain, quad, flush, vis, gl };
  }

  window.DotRender = { createRenderer, LUT_ROWS, GLOW_STEPS };
})();
