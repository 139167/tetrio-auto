// ==UserScript==
// @name         Tetris Solo Bot
// @namespace    https://github.com/139167/tetris-auto
// @version      2.3.0
// @description  Plays endless / line-race solo modes from inside the page: reads the playfield with WebGL readPixels, plans a placement, sends keyboard input.
// @author       MMiter, Rupert Li
// @match        https://tetr.io/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/*
 * How it works
 * ------------
 * 1. The client renders the playfield into the `#pixi` WebGL canvas. The WebGL
 *    context can be re-obtained from the canvas (`getContext` returns the very
 *    context PIXI created), so the board can be read with `gl.readPixels()`.
 *    Reading works only inside a `requestAnimationFrame` callback, because the
 *    drawing buffer is cleared when the frame is composited.
 * 2. Every cell is classified with an alpha model: observed = a*pieceColour +
 *    (1-a)*background. Settled blocks have a≈1, the ghost silhouette has a≈0.2,
 *    empty cells a≈0.
 * 3. The ghost is a silhouette of the falling piece, so its *shape* identifies
 *    the piece and its column. The AI searches reachable SRS moves and soft
 *    drops, clears lines and scores the board (Dellacherie heuristics).
 * 4. Input is synthesised as KeyboardEvents. The client reads the legacy
 *    `event.keyCode`, which is 0 on synthetic events, so it is defined
 *    explicitly on the event object before dispatch.
 *
 * Hotkeys:  F2 = start/stop the bot     F3 = calibrate playfield
 *           F4 = reset statistics
 */

(function tetrisSoloBot() {
  'use strict';

  if (window.__tetrisSoloBot) return;

  // ---------------------------------------------------------------- settings
  const LS = 'tetrisSoloBot:';

  const DEFAULTS = {
    enabled: false,
    // Playfield box in drawing-buffer pixels. null = guess from canvas layout.
    rect: null,
    // Measured from the live client with the default skin (see docs/client-notes.md).
    palette: {
      1: [82, 206, 172], // I
      2: [102, 82, 206], // J
      3: [206, 129, 82], // L
      4: [206, 197, 82], // O
      5: [128, 206, 82], // S
      6: [195, 82, 206], // T
      7: [206, 82, 89], // Z
      8: [128, 128, 128], // garbage
    },
    background: [0, 0, 0],
    solidMin: 0.55,
    ghostMin: 0.08,
    maxResidual: 30,
    // The client draws the ghost as a hollow outline, so a cell's centre is empty
    // and only its border is lit. 'outline' looks at the cell ring, 'alpha' at
    // the centre (for clients that fill the ghost, like the bundled mock).
    ghostMode: 'outline',
    outlineMin: 135,
    // fraction of the 1..4px inner ring that must be bright for a ghost cell
    outlineRatio: 0.35,
    tickMs: 16,
    tapMs: 16,
    keyGapMs: 0,
    targetPPM: 0,
    wallDAS: true,
    useHold: true,
  };

  const KEYS = {
    left: ['ArrowLeft', 37],
    right: ['ArrowRight', 39],
    softDrop: ['ArrowDown', 40],
    hardDrop: ['Space', 32],
    rotateCW: ['ArrowUp', 38],
    rotateCCW: ['KeyZ', 90],
    hold: ['KeyC', 67],
  };

  const load = (key, fallback) => {
    try {
      const raw = localStorage.getItem(LS + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  };
  const save = (key, value) => {
    try {
      localStorage.setItem(LS + key, JSON.stringify(value));
    } catch {
      /* private mode */
    }
  };

  const settings = {
    ...DEFAULTS,
    enabled: false,
    rect: load('rect', DEFAULTS.rect),
    rectSize: load('rectSize', null),
    palette: load('palette', DEFAULTS.palette),
    background: load('background', DEFAULTS.background),
  };

  // #region engine
  // ------------------------------------------------------------------ pieces
  const COLS = 10;
  const ROWS = 20;
  const NAMES = ['I', 'J', 'L', 'O', 'S', 'T', 'Z'];
  const SPAWN = {
    I: [[0, 1], [1, 1], [2, 1], [3, 1]],
    J: [[0, 0], [0, 1], [1, 1], [2, 1]],
    L: [[2, 0], [0, 1], [1, 1], [2, 1]],
    O: [[1, 0], [2, 0], [1, 1], [2, 1]],
    S: [[1, 0], [2, 0], [0, 1], [1, 1]],
    T: [[1, 0], [0, 1], [1, 1], [2, 1]],
    Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  };

  const normalise = (cells) => {
    const minX = Math.min(...cells.map((c) => c[0]));
    const minY = Math.min(...cells.map((c) => c[1]));
    return cells.map(([x, y]) => [x - minX, y - minY]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  };
  const shapeKey = (cells) => cells.map(([x, y]) => `${x},${y}`).join(';');

  const ROTATIONS = {};
  const OFFSETS = {};
  const REPRESENTATIVE = {};
  for (const name of NAMES) {
    const size = name === 'I' || name === 'O' ? 4 : 3;
    const raw = [SPAWN[name]];
    for (let i = 1; i < 4; i += 1) {
      raw.push(name === 'O' ? raw[0] : raw[i - 1].map(([x, y]) => [size - 1 - y, x]));
    }
    const states = raw.map(normalise);
    OFFSETS[name] = raw.map((cells) => [Math.min(...cells.map(c => c[0])), Math.min(...cells.map(c => c[1]))]);
    ROTATIONS[name] = states;
    REPRESENTATIVE[name] = states.map(s => states.findIndex(other => shapeKey(other) === shapeKey(s)));
  }
  const cellsFor = (name, rot) => ROTATIONS[name][((rot % 4) + 4) % 4];
  const repRot = (name, rot) => REPRESENTATIVE[name][((rot % 4) + 4) % 4];
  const widthOf = (cells) => Math.max(...cells.map((c) => c[0])) + 1;

  // ------------------------------------------------------------------- board
  const emptyBoard = () => new Uint8Array(COLS * ROWS);

  const collides = (board, cells, x, y) => {
    for (const [cx, cy] of cells) {
      const px = x + cx;
      const py = y + cy;
      if (px < 0 || px >= COLS || py >= ROWS) return true;
      if (py >= 0 && board[py * COLS + px]) return true;
    }
    return false;
  };

  const dropY = (board, cells, x) => {
    if (collides(board, cells, x, 0)) return -1;
    let y = 0;
    while (!collides(board, cells, x, y + 1)) y += 1;
    return y;
  };

  const place = (board, cells, x, y, id) => {
    const next = Uint8Array.from(board);
    for (const [cx, cy] of cells) {
      const px = x + cx;
      const py = y + cy;
      if (py >= 0 && py < ROWS) next[py * COLS + px] = id;
    }
    let cleared = 0;
    let eroded = 0;
    const fullRows = new Set();
    for (let row = 0; row < ROWS; row += 1) {
      if (next.subarray(row * COLS, (row + 1) * COLS).every(Boolean)) fullRows.add(row);
    }
    for (const [, cy] of cells) if (fullRows.has(y + cy)) eroded += 1;
    for (let row = ROWS - 1; row >= 0; row -= 1) {
      let full = true;
      for (let col = 0; col < COLS; col += 1) {
        if (!next[row * COLS + col]) {
          full = false;
          break;
        }
      }
      if (full) {
        cleared += 1;
        for (let r = row; r > 0; r -= 1) next.copyWithin(r * COLS, (r - 1) * COLS, r * COLS);
        next.fill(0, 0, COLS);
        row += 1;
      }
    }
    return { board: next, cleared, eroded };
  };

  // --------------------------------------------------------------- evaluator
  // Dellacherie's weights plus bumpiness, a height cap and an explicit T-spin
  // reward. The spin bonus is what makes the bot build and use T-slots instead
  // of only playing flat stacks.
  // El-Tetris weights: they reward *eroding the piece you just placed* rather
  // than counting cleared lines, which keeps the stack flat instead of merely
  // breaking even. This is the combination that survives indefinitely.
  const W = {
    landingHeight: -4.500158825082766,
    erodedPieceCells: 3.4181268101392694,
    rowTransitions: -3.2178882868487753,
    colTransitions: -9.348695305445199,
    holes: -7.899265427351652,
    wellSums: -3.3855972247263626,
    // Extra pressure against building tall/tunnelled boards.
    maxHeight: -2.6,
    bumpiness: -0.30,
    tSpinLine: 45,
    tSpinSetup: 14,
  };

  const evaluate = (board, cleared, eroded, landingRow, spin) => {
    let holes = 0;
    let rowTransitions = 0;
    let colTransitions = 0;
    let wellSums = 0;
    const at = (x, y) => (y < 0 || y >= ROWS || x < 0 || x >= COLS ? 0 : board[y * COLS + x] ? 1 : 0);

    for (let y = 0; y < ROWS; y += 1) {
      let prev = 1;
      for (let x = 0; x < COLS; x += 1) {
        const cur = at(x, y);
        if (cur !== prev) rowTransitions += 1;
        prev = cur;
      }
      if (prev !== 1) rowTransitions += 1;
    }

    for (let x = 0; x < COLS; x += 1) {
      let prev = 0;
      let seenBlock = false;
      for (let y = 0; y < ROWS; y += 1) {
        const cur = at(x, y);
        if (cur !== prev) colTransitions += 1;
        if (cur) seenBlock = true;
        else if (seenBlock) holes += 1;
        prev = cur;
      }
      if (prev !== 1) colTransitions += 1;
    }

    for (let x = 0; x < COLS; x += 1) {
      let depth = 0;
      for (let y = 0; y < ROWS; y += 1) {
        const empty = !at(x, y);
        const leftFilled = x === 0 ? true : !!at(x - 1, y);
        const rightFilled = x === COLS - 1 ? true : !!at(x + 1, y);
        if (empty && leftFilled && rightFilled) {
          depth += 1;
          wellSums += depth;
        } else {
          depth = 0;
        }
      }
    }

    const heights = new Array(COLS).fill(0);
    for (let x = 0; x < COLS; x += 1) {
      for (let y = 0; y < ROWS; y += 1) {
        if (at(x, y)) {
          heights[x] = ROWS - y;
          break;
        }
      }
    }
    let bumpiness = 0;
    for (let x = 0; x + 1 < COLS; x += 1) bumpiness += Math.abs(heights[x] - heights[x + 1]);
    const maxHeight = Math.max(...heights);

    return (
      W.landingHeight * landingRow +
      W.erodedPieceCells * eroded +
      W.rowTransitions * rowTransitions +
      W.colTransitions * colTransitions +
      W.holes * holes +
      W.wellSums * wellSums +
      W.bumpiness * bumpiness +
      W.maxHeight * maxHeight +
      (spin ? (cleared > 0 ? W.tSpinLine * cleared : W.tSpinSetup) : 0)
    );
  };

  /**
   * Classic 3-corner rule: three of the four corners around the T's 3x3 box are
   * occupied (walls and floor count). The client requires this *and* a rotation as
   * the last successful movement, which the executor guarantees by rotating
   * last for spin placements.
   */
  /** The cell of a T that touches the other three (the centre of its 3x3 box). */
  const tCentre = (cells) => {
    for (const [x, y] of cells) {
      let sameRow = 0;
      let sameCol = 0;
      for (const [ox, oy] of cells) {
        if (ox === x && oy === y) continue;
        if (oy === y) sameRow += 1;
        else if (ox === x) sameCol += 1;
      }
      if ((sameRow === 2 && sameCol === 1) || (sameRow === 1 && sameCol === 2)) return [x, y];
    }
    return null;
  };

  const isTSpin = (board, cells, col, row) => {
    const centre = tCentre(cells);
    if (!centre) return false;
    const cx = col + centre[0];
    const cy = row + centre[1];
    const filled = (x, y) => x < 0 || x >= COLS || y >= ROWS || (y >= 0 && !!board[y * COLS + x]);
    let corners = 0;
    if (filled(cx - 1, cy - 1)) corners += 1;
    if (filled(cx + 1, cy - 1)) corners += 1;
    if (filled(cx - 1, cy + 1)) corners += 1;
    if (filled(cx + 1, cy + 1)) corners += 1;
    return corners >= 3;
  };

  // ----------------------------------------------------------- rotation system
  // SRS kicks, offsets in (x, y) with y pointing *up* (the wiki convention);
  // the board uses y down, so the y component is negated when applied.
  // The default is SRS+ : JLSTZ kicks are plain SRS, the I piece gets its
  // own symmetric table.
  const KICKS_JLSTZ = {
    '0>1': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
    '1>0': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
    '1>2': [[0, 0], [1, 0], [1, -1], [0, 2], [1, 2]],
    '2>1': [[0, 0], [-1, 0], [-1, 1], [0, -2], [-1, -2]],
    '2>3': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
    '3>2': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
    '3>0': [[0, 0], [-1, 0], [-1, -1], [0, 2], [-1, 2]],
    '0>3': [[0, 0], [1, 0], [1, 1], [0, -2], [1, -2]],
  };

  const KICKS_I = {
    '0>1': [[0, 0], [1, 0], [-2, 0], [-2, -1], [1, 2]],
    '1>0': [[0, 0], [-1, 0], [2, 0], [-1, -2], [2, 1]],
    '1>2': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
    '2>1': [[0, 0], [-2, 0], [1, 0], [-2, 1], [1, -2]],
    '2>3': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
    '3>2': [[0, 0], [1, 0], [-2, 0], [1, 2], [-2, -1]],
    '3>0': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
    '0>3': [[0, 0], [-1, 0], [2, 0], [2, -1], [-1, 2]],
  };

  const kickTable = (name) => (name === 'I' ? KICKS_I : KICKS_JLSTZ);

  const rotateState = (board, name, st, dir) => {
    const rot = (st.rot + dir + 4) % 4;
    const from = OFFSETS[name][st.rot];
    const to = OFFSETS[name][rot];
    for (const [kx, ky] of kickTable(name)[`${st.rot}>${rot}`] || [[0, 0]]) {
      const x = st.x + to[0] - from[0] + kx;
      const y = st.y + to[1] - from[1] - ky;
      if (y >= -3 && !collides(board, cellsFor(name, rot), x, y)) return { rot, x, y };
    }
    return null;
  };

  /**
   * All placements the piece can actually reach *while it is falling*, found by
   * breadth-first search over (rotation, x, y) with SRS kicks.
   *
   * Plain "drop it in every column" enumeration only ever produces flat drops.
   * A T-spin double lives under an overhang and is only reachable by rotating
   * into the slot, so it can never appear in that enumeration — that is the
   * whole point of doing a reachability search instead.
   *
   * @returns {Array<{rot, col, row, cleared, eroded, spin, score, path}>}
   */
  /** Tallest column, in rows. */
  const maxHeightOf = (board) => {
    for (let y = 0; y < ROWS; y += 1) {
      for (let x = 0; x < COLS; x += 1) if (board[y * COLS + x]) return ROWS - y;
    }
    return 0;
  };

  const placements = (board, name, start = { rot: 0, col: name === 'O' ? 4 : 3, row: 0 }) => {
    const id = NAMES.indexOf(name) + 1;
    const startState = { rot: start.rot, x: start.col, y: start.row, path: [], lastRotate: false };
    const seen = new Set();
    const queue = [startState];
    const landings = new Map();
    const pathCost = (path) => {
      let grounded = false;
      return path.reduce((cost, step) => {
        if (step.drop) grounded = true;
        return cost + (grounded ? 10 : 1);
      }, 0);
    };
    const stateKey = (st) => `${st.rot},${st.x},${st.y},${Number(st.lastRotate)}`;
    const fits = (rot, x, y) => !collides(board, cellsFor(name, rot), x, y);
    if (!fits(startState.rot, startState.x, startState.y)) return [];
    seen.add(stateKey(startState));
    const enqueue = (st, next, step, lastRotate) => {
      const candidate = { ...next, path: st.path.concat(step), lastRotate };
      const key = stateKey(candidate);
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(candidate);
      }
    };

    for (let head = 0; head < queue.length; head += 1) {
      const st = queue[head];
      const cells = cellsFor(name, st.rot);

      // Every reachable state also implies its hard-drop landing.
      if (fits(st.rot, st.x, st.y)) {
        let y = st.y;
        while (!collides(board, cells, st.x, y + 1)) y += 1;
        const spin = name === 'T' && st.lastRotate && y === st.y && isTSpin(board, cells, st.x, y);
        const key = `${st.rot},${st.x},${y},${Number(spin)}`;
        if (!landings.has(key) || pathCost(st.path) < pathCost(landings.get(key).path)) {
          landings.set(key, { rot: st.rot, col: st.x, row: y, path: st.path, spin });
        }
        if (y > st.y) enqueue(st, { rot: st.rot, x: st.x, y }, { drop: true }, false);
      }

      // horizontal moves
      for (const dx of [-1, 1]) {
        const nx = st.x + dx;
        if (nx < -2 || nx > COLS + 1) continue;
        if (!fits(st.rot, nx, st.y)) continue;
        enqueue(st, { rot: st.rot, x: nx, y: st.y }, { move: dx }, false);
      }

      // rotations (with kicks); a kick may push the piece down into a slot
      for (const dir of [1, 3]) {
        if (name === 'O') continue;
        const next = rotateState(board, name, st, dir);
        if (next) enqueue(st, next, { rotate: dir === 1 ? 'cw' : 'ccw' }, true);
      }
    }

    const out = [];
    for (const landing of landings.values()) {
      const cells = cellsFor(name, landing.rot);
      if (landing.row < 0) continue;
      if (collides(board, cells, landing.col, landing.row)) continue;
      const result = place(board, cells, landing.col, landing.row, id);
      // The client counts a spin only if the last movement was a rotation *and* the
      // three-corner rule holds at the final position.
      const spin = landing.spin;
      const pieceHeight = Math.max(...cells.map((c) => c[1])) + 1;
      const landingHeight = ROWS - landing.row - pieceHeight / 2;
      out.push({
        rot: landing.rot,
        col: landing.col,
        row: landing.row,
        cleared: result.cleared,
        eroded: result.eroded,
        spin,
        path: landing.path,
        maxHeight: maxHeightOf(result.board),
        score: evaluate(result.board, result.cleared, result.eroded, landingHeight, spin),
      });
    }

    out.sort((a, b) => b.score - a.score || a.col - b.col || a.rot - b.rot);
    return out;
  };

  const chooseAction = (board, name, hold, start, canHold = true) => {
    const height = maxHeightOf(board);
    const pick = (opts) => {
      if (!opts.length) return null;

      // Danger mode. Survival at the top is not about "not getting taller" — a
      // stack parked at 12 rows never comes down either. Above 10 rows a clear
      // is preferred; above 14 it is mandatory unless nothing clears, in which
      // case take the lowest possible landing.
      if (height >= 14) {
        const clearing = opts.filter((o) => o.cleared > 0);
        if (clearing.length) return clearing.sort((a, b) => b.cleared - a.cleared || b.score - a.score)[0];
        return opts.slice().sort((a, b) => a.maxHeight - b.maxHeight || b.score - a.score)[0];
      }
      if (height >= 10) {
        const clearing = opts.filter((o) => o.cleared > 0);
        if (clearing.length) return clearing.sort((a, b) => b.score - a.score)[0];
        return opts.slice().sort((a, b) => a.maxHeight - b.maxHeight || b.score - a.score)[0];
      }
      return opts[0];
    };

    let best = pick(placements(board, name, start));
    if (!best) return null;
    if (settings.useHold && canHold && hold && hold !== name) {
      const alt = pick(placements(board, hold));
      if (alt && alt.score > best.score + 12) return { ...alt, name: hold, useHold: true };
    }
    return { ...best, name, useHold: false };
  };

  const finessePath = (board, name, start, path) => {
    if (path.some(step => step.drop)) return path;
    let st = { rot: start.rot, x: start.col, y: start.row };
    const out = [];
    for (let i = 0; i < path.length; i += 1) {
      const step = path[i];
      if (step.rotate) {
        st = rotateState(board, name, st, step.rotate === 'cw' ? 1 : 3);
        out.push(step);
        continue;
      }
      let count = 1;
      while (i + count < path.length && path[i + count].move === step.move) count += 1;
      const cells = cellsFor(name, st.rot);
      const wall = step.move < 0 ? 0 : COLS - Math.max(...cells.map(([x]) => x)) - 1;
      const target = st.x + step.move * count;
      const back = Math.abs(wall - target);
      let clear = true;
      for (let x = st.x + step.move; (x - wall) * step.move <= 0; x += step.move) {
        if (collides(board, cells, x, st.y)) { clear = false; break; }
      }
      if (count >= 3 && back + 1 < count && clear) {
        out.push({ move: step.move, das: true, col: wall });
        for (let n = 0; n < back; n += 1) out.push({ move: -step.move });
      } else {
        out.push(...path.slice(i, i + count));
      }
      st = { ...st, x: target };
      i += count - 1;
    }
    return out;
  };

  // #endregion engine

  // ------------------------------------------------------------------ vision
  const canvas = () => document.querySelector('canvas#pixi') || [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];

  const glContext = (cv) => {
    try {
      return cv.getContext('webgl2') || cv.getContext('webgl') || null;
    } catch {
      return null;
    }
  };

  const classifyColor = (r, g, b) => {
    const bg = settings.background;
    let best = { kind: 'empty', id: 0, alpha: 0, residual: Infinity };
    for (const [id, color] of Object.entries(settings.palette)) {
      let num = 0;
      let den = 0;
      for (let i = 0; i < 3; i += 1) {
        const c = color[i] - bg[i];
        num += ([r, g, b][i] - bg[i]) * c;
        den += c * c;
      }
      let alpha = den > 0 ? num / den : 0;
      alpha = Math.min(1, Math.max(0, alpha));
      let sq = 0;
      for (let i = 0; i < 3; i += 1) {
        const predicted = bg[i] + alpha * (color[i] - bg[i]);
        sq += ([r, g, b][i] - predicted) ** 2;
      }
      const residual = Math.sqrt(sq / 3);
      if (residual < best.residual - 1e-6 || (Math.abs(residual - best.residual) <= 1e-6 && alpha > best.alpha)) {
        const kind =
          residual > settings.maxResidual ? 'empty' : alpha >= settings.solidMin ? 'solid' : alpha >= settings.ghostMin ? 'ghost' : 'empty';
        best = { kind, id: kind === 'empty' ? 0 : Number(id), alpha, residual };
      }
    }
    return best;
  };

  /** Read the playfield. Must run inside rAF (the GL buffer is cleared on composite). */
  const readBoard = (cv, gl, rect) =>
    new Promise((resolve) => {
      if (!gl) return resolve(null);
      requestAnimationFrame(() => {
        const { x, y, width, height } = rect;
        const w = Math.max(1, Math.round(width));
        const h = Math.max(1, Math.round(height));
        const glY = cv.height - Math.round(y) - h;
        if (x < 0 || glY < 0 || Math.round(x) + w > cv.width || glY + h > cv.height) return resolve(null);
        const buf = new Uint8Array(w * h * 4);
        try {
          gl.readPixels(Math.round(x), glY, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        } catch {
          return resolve(null);
        }
        if (gl.getError() !== gl.NO_ERROR) return resolve(null);

        const solid = new Uint8Array(COLS * ROWS);
        const ghost = new Uint8Array(COLS * ROWS);
        const useOutline = settings.ghostMode === 'outline';
        const cellW = w / COLS;
        const cellH = h / ROWS;
        const radius = Math.max(1, Math.floor(Math.min(cellW, cellH) * 0.16));

        for (let row = 0; row < ROWS; row += 1) {
          for (let col = 0; col < COLS; col += 1) {
            const cx = Math.round((col + 0.5) * cellW);
            // buffer rows are bottom-up
            const cy = Math.round(h - (row + 0.5) * cellH);
            let sr = 0;
            let sg = 0;
            let sb = 0;
            let n = 0;
            for (let dy = -radius; dy <= radius; dy += 1) {
              for (let dx = -radius; dx <= radius; dx += 1) {
                const px = cx + dx;
                const py = cy + dy;
                if (px < 0 || px >= w || py < 0 || py >= h) continue;
                const i = (py * w + px) * 4;
                sr += buf[i];
                sg += buf[i + 1];
                sb += buf[i + 2];
                n += 1;
              }
            }
            if (!n) continue;
            const result = classifyColor(sr / n, sg / n, sb / n);
            const idx = row * COLS + col;
            if (result.kind === 'solid') {
              solid[idx] = result.id;
              continue;
            }
            if (useOutline) {
              // A ghost cell is a small hollow square drawn just inside the cell
              // border. Sample a 1..4px band along the inside of the cell and
              // require a good fraction of it to be bright; a neighbouring cell
              // only ever catches an edge, never a full ring.
              const x0 = Math.round(col * cellW);
              const x1 = Math.round((col + 1) * cellW) - 1;
              const yTop = Math.round(h - (row + 1) * cellH);
              const yBot = Math.round(h - row * cellH) - 1;
              let hit = 0;
              let total = 0;
              for (let d = 1; d <= 4; d += 1) {
                for (let px = x0 + d; px <= x1 - d; px += 1) {
                  total += 2;
                  if (px >= 0 && px < w && yTop + d - 1 >= 0 && yTop + d - 1 < h) {
                    const i = ((yTop + d - 1) * w + px) * 4;
                    if (buf[i] > settings.outlineMin && buf[i + 1] > settings.outlineMin && buf[i + 2] > settings.outlineMin) hit += 1;
                  }
                  if (px >= 0 && px < w && yBot - d + 1 >= 0 && yBot - d + 1 < h) {
                    const i = ((yBot - d + 1) * w + px) * 4;
                    if (buf[i] > settings.outlineMin && buf[i + 1] > settings.outlineMin && buf[i + 2] > settings.outlineMin) hit += 1;
                  }
                }
                for (let py = yTop + d; py <= yBot - d; py += 1) {
                  total += 2;
                  if (x0 + d - 1 >= 0 && x0 + d - 1 < w && py >= 0 && py < h) {
                    const i = (py * w + x0 + d - 1) * 4;
                    if (buf[i] > settings.outlineMin && buf[i + 1] > settings.outlineMin && buf[i + 2] > settings.outlineMin) hit += 1;
                  }
                  if (x1 - d + 1 >= 0 && x1 - d + 1 < w && py >= 0 && py < h) {
                    const i = (py * w + x1 - d + 1) * 4;
                    if (buf[i] > settings.outlineMin && buf[i + 1] > settings.outlineMin && buf[i + 2] > settings.outlineMin) hit += 1;
                  }
                }
              }
              if (total > 0 && hit / total >= settings.outlineRatio) ghost[idx] = 8;
            } else if (result.kind === 'ghost') {
              ghost[idx] = result.id;
            }
          }
        }
        resolve({ solid, ghost });
      });
    });

  /** Fit the ghost silhouette to a piece, tolerating a few stray pixels. */
  const identifyPiece = (ghost, onlyName) => {
    const cells = [];
    for (let y = 0; y < ROWS; y += 1) for (let x = 0; x < COLS; x += 1) if (ghost[y * COLS + x]) cells.push([x, y]);
    if (cells.length !== 4) return null;

    let best = null;
    for (const name of NAMES) {
      if (onlyName && name !== onlyName) continue;
      for (let rot = 0; rot < 4; rot += 1) {
        const shape = cellsFor(name, rot);
        for (let col = 0; col + widthOf(shape) <= COLS; col += 1) {
          for (let top = 0; top < ROWS; top += 1) {
            let matched = 0;
            const used = new Set();
            for (const [cx, cy] of shape) {
              const x = col + cx;
              const y = top + cy;
              if (y >= ROWS) continue;
              if (ghost[y * COLS + x]) {
                matched += 1;
                used.add(y * COLS + x);
              }
            }
            if (matched < 3) continue;
            const extras = cells.length - used.size;
            const score = matched - 0.5 * extras;
            if (!best || score > best.score) {
              best = { name, rot: repRot(name, rot), col, row: top, matched, extras, score };
            }
          }
        }
      }
    }
    return best && best.matched === 4 && best.extras === 0 ? best : null;
  };

  const activeRow = (solid, piece) => {
    const shape = cellsFor(piece.name, piece.rot);
    const id = NAMES.indexOf(piece.name) + 1;
    let best = null;
    let mostVisible = 0;
    for (let y = -2; y <= piece.row; y += 1) {
      let visible = 0;
      if (shape.every(([cx, cy]) => {
        const py = y + cy;
        if (py < 0) return true;
        visible += 1;
        return py < ROWS && solid[py * COLS + piece.col + cx] === id;
      }) && visible > mostVisible) {
        best = y;
        mostVisible = visible;
        if (visible === 4) break;
      }
    }
    return best;
  };

  /** The active piece is opaque: find the topmost exact shape match at the ghost column. */
  const stripActivePiece = (solid, piece) => {
    const board = Uint8Array.from(solid);
    const y = activeRow(solid, piece);
    if (y !== null) {
      for (const [cx, cy] of cellsFor(piece.name, piece.rot)) {
        if (y + cy >= 0) board[(y + cy) * COLS + piece.col + cx] = 0;
      }
    }
    return board;
  };

  // ------------------------------------------------------------------- input
  const keyFor = (code) => code === 'Space' ? ' ' : code.startsWith('Key') ? code.slice(3).toLowerCase() : code;
  const fireKey = (code, keyCode, key, type) => {
    const event = new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true, composed: true });
    // The client reads the legacy keyCode; synthetic events report 0 unless we force it.
    Object.defineProperty(event, 'keyCode', { get: () => keyCode });
    Object.defineProperty(event, 'which', { get: () => keyCode });
    document.body.dispatchEvent(event);
  };

  // ------------------------------------------------------------------ layout
  /**
   * Default guess: the playfield is a 1:2 box, vertically centred, taking ~51%
   * of the window height. Users can calibrate precisely with F3.
   */
  const guessRect = (cv) => {
    const height = Math.round(cv.height * 0.511);
    const width = Math.round(height / 2);
    return { x: Math.round((cv.width - width) / 2), y: Math.round((cv.height - height) / 2), width, height };
  };

  const startRect = () => settings.rect || (canvas() ? guessRect(canvas()) : null);

  // --------------------------------------------------------------- main loop
  const state = {
    running: false,
    pieces: 0,
    lines: 0,
    spins: 0,
    height: 0,
    holes: 0,
    misses: 0,
    lastLanded: null,
    holds: 0,
    mismatches: 0,
    lastMismatch: 0,
    hold: null,
    readMs: 0,
    tickMs: 0,
    pieceMs: 0,
    pieceStart: 0,
    floating: 0,
    expected: null,
    ghostOverridden: 0,
    nextRaw: null,
    startedAt: 0,
    status: 'idle',
    lastError: null,
    recoveries: 0,
    retries: 0,
    holdMisses: 0,
    replans: 0,
  };

  const stats = () => {
    const seconds = Math.max(0.001, (performance.now() - state.startedAt) / 1000);
    return {
      ...state,
      rect: startRect(),
      ppm: state.startedAt ? (state.pieces / seconds) * 60 : 0,
    };
  };

  let pendingPrediction = null;
  let busy = false;
  let runId = 0;
  let planned = null;
  let execution = null;
  let pendingHold = null;
  let unconfirmedHold = null;
  let landingRecovery = null;
  let lastDropAt = 0;
  let readLatencyMs = 0;
  const pressed = new Set();

  const solidCount = (board) => {
    let n = 0;
    for (let i = 0; i < board.length; i += 1) if (board[i]) n += 1;
    return n;
  };

  /** Stack height and buried holes — the two numbers that say "sustainable". */
  const boardMetrics = (board) => {
    let height = 0;
    let holes = 0;
    for (let x = 0; x < COLS; x += 1) {
      let seen = false;
      for (let y = 0; y < ROWS; y += 1) {
        if (board[y * COLS + x]) {
          if (!seen) height = Math.max(height, ROWS - y);
          seen = true;
        } else if (seen) {
          holes += 1;
        }
      }
    }
    return { height, holes };
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** One key press. The client needs keyCode/which faked on synthetic events. */
  const doTap = async (action, token = runId) => {
      if (!settings.enabled || token !== runId) throw new Error('run cancelled');
      const [code, keyCode] = KEYS[action];
      const key = keyFor(code);
      pressed.add(action);
      fireKey(code, keyCode, key, 'keydown');
      try {
        await sleep(settings.tapMs);
      } finally {
        fireKey(code, keyCode, key, 'keyup');
        pressed.delete(action);
      }
      if (settings.keyGapMs > 0) await sleep(settings.keyGapMs);
      if (!settings.enabled || token !== runId) throw new Error('run cancelled');
  };

  /** Read the board and identify what is falling, in one shot. */
  const observeBoard = (board, fallback, baseline) => {
    let piece = identifyPiece(board.ghost);
    if (!piece && fallback) {
      const y = activeRow(board.solid, fallback);
      const shape = cellsFor(fallback.name, fallback.rot);
      const landing = new Set(shape.map(([x, y]) => (fallback.row + y) * COLS + fallback.col + x));
      const active = new Set(shape.filter(([, cy]) => y !== null && y + cy >= 0)
        .map(([cx, cy]) => (y + cy) * COLS + fallback.col + cx));
      const ghostFits = board.ghost.every((cell, i) => !cell || landing.has(i));
      if (y !== null && ghostFits && [...landing].every(i => board.ghost[i] || active.has(i))) piece = fallback;
    }
    if (!piece && baseline) {
      const extras = new Uint8Array(COLS * ROWS);
      let unchanged = true, id = 0;
      for (let i = 0; i < baseline.length; i += 1) {
        if (baseline[i] && baseline[i] !== board.solid[i]) unchanged = false;
        if (!baseline[i] && board.solid[i]) {
          if (id && id !== board.solid[i]) unchanged = false;
          id = board.solid[i];
          extras[i] = 1;
        }
      }
      const activePiece = unchanged && id >= 1 && id <= NAMES.length ?
        identifyPiece(extras, NAMES[id - 1]) : null;
      if (activePiece) {
        const shape = cellsFor(activePiece.name, activePiece.rot);
        const row = dropY(baseline, shape, activePiece.col, activePiece.row);
        const landing = new Set(shape.map(([x, y]) => (row + y) * COLS + activePiece.col + x));
        // A grounded opaque shape alone could already be locked.
        if (row > activePiece.row && board.ghost.every((cell, i) => !cell || landing.has(i))) {
          piece = { ...activePiece, row };
        }
      }
    }
    let active = piece ? activeRow(board.solid, piece) : null;
    let settled = piece ? stripActivePiece(board.solid, piece) : null;
    if (piece && baseline && !sameGrid(settled, baseline)) {
      const id = NAMES.indexOf(piece.name) + 1;
      const extras = [];
      let unchanged = true;
      for (let i = 0; i < baseline.length; i += 1) {
        if (baseline[i] && board.solid[i] !== baseline[i]) unchanged = false;
        if (!baseline[i] && board.solid[i]) {
          if (board.solid[i] !== id) unchanged = false;
          extras.push(i);
        }
      }
      // Fractional gravity can sample only part of a piece between two rows.
      // Never remove known stack cells or unrelated pixels to explain it.
      const shape = cellsFor(piece.name, piece.rot);
      if (unchanged && extras.length <= 4) {
        let fractional = false;
        for (let y = -2; y <= piece.row; y += 1) {
          const exact = shape.filter(([, cy]) => y + cy >= 0)
            .map(([cx, cy]) => (y + cy) * COLS + piece.col + cx);
          if (extras.length && exact.length === extras.length && exact.every(i => extras.includes(i))) {
            settled = Uint8Array.from(baseline);
            active = y;
            fractional = false;
            break;
          }
          const footprint = new Set();
          for (const [cx, cy] of shape) {
            for (const dy of [0, 1]) if (y + cy + dy >= 0) {
              footprint.add((y + cy + dy) * COLS + piece.col + cx);
            }
          }
          if (extras.every(i => footprint.has(i))) {
            fractional = true;
          }
        }
        if (fractional) {
          settled = Uint8Array.from(baseline);
          active = null;
        }
      }
    }
    return { board, piece, active, settled };
  };

  const readState = async (cv, gl, rect, fallback, baseline) => {
    const started = performance.now();
    const board = await readBoard(cv, gl, rect);
    const current = board ? observeBoard(board, fallback, baseline) : null;
    readLatencyMs = performance.now() - started;
    return current;
  };

  /**
   * Two reads that agree, or nothing.
   *
   * A single read can catch a frame from the middle of a lock/line-clear, and
   * planning on that frame places a piece into a hole that is not there. Waiting
   * for a stable frame is cheap and removes that entire class of blunder.
   */
  const readStable = async (cv, gl, rect, fallback, previous, baseline) => {
    let prev = previous || await readState(cv, gl, rect, fallback, baseline);
    for (let i = 0; i < 6; i += 1) {
      const next = await readState(cv, gl, rect, fallback, baseline);
      if (prev && next && prev.settled && next.settled) {
        let same = true;
        for (let k = 0; k < prev.settled.length; k += 1) {
          if (prev.settled[k] !== next.settled[k]) {
            same = false;
            break;
          }
        }
        if (same && prev.piece.name === next.piece.name && prev.piece.rot === next.piece.rot &&
            prev.piece.col === next.piece.col && prev.piece.row === next.piece.row) return next;
      }
      prev = next;
    }
    return null;
  };

  const boardDiff = (a, b) => {
    let n = 0;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) n += 1;
    return n;
  };

  const sameGrid = (a, b) => {
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  };

  const matchesLanding = (current, expected, settled) =>
    current && current.piece && current.piece.name === expected.name &&
    current.piece.rot === expected.rot && current.piece.col === expected.col &&
    current.piece.row === expected.row && sameGrid(current.settled, settled);

  const placementResult = (action, settled) =>
    place(settled, cellsFor(action.name, action.rot), action.col, action.row, NAMES.indexOf(action.name) + 1);

  const expectLock = (action, result, spin = action.spin) => {
    pendingPrediction = { board: result.board, cleared: result.cleared, spin,
      deadline: performance.now() + 1500 };
  };

  /** Retain the target unless the observed position cannot safely reach it. */
  const repairRoute = (current) => {
    if (!current || !current.piece || !execution || current.piece.name !== planned.name ||
        !sameGrid(current.settled, execution.settled)) return false;
    const pending = execution.pending;
    const knownRot = pending && repRot(planned.name, pending.next.rot) === current.piece.rot ?
      pending.next.rot : execution.st.rot;
    const rot = repRot(planned.name, knownRot) === current.piece.rot ? knownRot : current.piece.rot;
    if (current.active === null) {
      if (!execution.repairSince) execution.repairSince = performance.now();
      if (performance.now() - execution.repairSince < 500) {
        state.status = 'confirming fractional vision before route recovery';
        return false;
      }
      const cells = cellsFor(planned.name, rot);
      if (collides(execution.settled, cells, current.piece.col, current.piece.row) ||
          !collides(execution.settled, cells, current.piece.col, current.piece.row + 1)) {
        state.status = 'waiting for a legal supported ghost landing';
        return false;
      }
      planned = { ...planned, rot, col: current.piece.col, row: current.piece.row,
        path: [], spin: false, useHold: false };
      execution.st = { ...execution.st, rot, x: current.piece.col };
      execution.index = 0;
      execution.pending = null;
      execution.repairSince = 0;
      state.replans += 1;
      state.status = 'fractional vision recovered: verifying the observed landing';
      console.warn('[Tetris Solo Bot] Persistent fractional vision; adopting the verified supported ghost landing');
      return true;
    }
    execution.repairSince = 0;
    const start = { rot,
      col: current.piece.col, row: current.active };
    const route = placements(execution.settled, planned.name, start).find(option =>
      option.col === planned.col && option.row === planned.row &&
      option.rot === planned.rot && (!planned.spin || option.spin));
    if (!route) {
      const replacement = chooseAction(execution.settled, planned.name, null, start, false);
      if (!replacement) {
        state.status = 'no reachable landing / check visual settings';
        return false;
      }
      planned = replacement;
      state.replans += 1;
      state.status = 'original target unreachable: using a verified reachable landing';
      console.warn('[Tetris Solo Bot] Original target unreachable; replanning from observed position', start);
    } else {
      planned = { ...planned, path: route.path };
      state.status = 'input recovered: continuing the same target';
    }
    if (settings.wallDAS) planned.path = finessePath(execution.settled, planned.name, start, planned.path);
    execution.st = { rot: start.rot, x: start.col, y: start.row };
    execution.index = 0;
    execution.pending = null;
    return true;
  };

  const naturalLock = (current, action, settled, start) => {
    const target = placementResult(action, settled);
    if (sameGrid(current.settled, target.board)) {
      expectLock(action, target, false);
      return true;
    }
    const landing = placements(settled, action.name, start).find(option =>
      sameGrid(current.settled, placementResult({ ...option, name: action.name }, settled).board));
    if (!landing) return false;
    const actual = { ...landing, name: action.name };
    expectLock(actual, placementResult(actual, settled), false);
    state.recoveries += 1;
    state.status = 'verifying an unexpected natural lock; continuing with the next piece';
    console.warn('[Tetris Solo Bot] Verified natural lock at a different landing', actual.col, actual.row);
    return true;
  };

  const inputPending = (current) => {
    const pending = execution.pending;
    state.lastInput = { step: pending.step, expected: pending.expected, actual: current && current.piece,
      ghostCells: current && solidCount(current.board.ghost), active: current && current.active,
      boardDiff: current && current.settled && boardDiff(current.settled, execution.settled) };
    state.status = 'waiting for input / rendered-piece confirmation';
    if (!pending.reported) {
      pending.reported = true;
      state.misses += 1;
      state.recoveries += 1;
      console.warn('[Tetris Solo Bot] Input not yet confirmed; retaining target', state.lastInput);
    }
  };

  /** Keep the target fixed while soft-dropping through an unstable landing. */
  const recoverLanding = async (cv, gl, rect, recovery, token) => {
    const [code, keyCode] = KEYS.softDrop;
    if (!settings.enabled || token !== runId) return null;
    let previous = await readState(cv, gl, rect, recovery.expected, recovery.settled);
    const initial = await readState(cv, gl, rect, recovery.expected, recovery.settled);
    if (!settings.enabled || token !== runId) return null;
    if (initial && previous && initial.settled && previous.settled &&
        sameGrid(initial.settled, recovery.result.board) &&
        sameGrid(previous.settled, recovery.result.board)) return { locked: true };
    if (initial && previous && previous.piece &&
        matchesLanding(initial, previous.piece, previous.settled) &&
        !matchesLanding(initial, recovery.expected, recovery.settled)) return { reroute: true, current: initial };
    if (initial && initial.piece && !matchesLanding(initial, recovery.expected, recovery.settled)) return null;
    pressed.add('softDrop');
    fireKey(code, keyCode, code, 'keydown');
    previous = initial;
    try {
      const deadline = performance.now() + 1200;
      do {
        const current = await readState(cv, gl, rect, recovery.expected, recovery.settled);
        if (!settings.enabled || token !== runId) return null;
        if (current && previous && current.settled && previous.settled) {
          if (sameGrid(current.settled, recovery.result.board) &&
              sameGrid(previous.settled, recovery.result.board)) return { locked: true };
          if (matchesLanding(current, recovery.expected, recovery.settled) &&
              matchesLanding(previous, recovery.expected, recovery.settled)) return { current };
          if (previous.piece && matchesLanding(current, previous.piece, previous.settled) &&
              !matchesLanding(current, recovery.expected, recovery.settled)) return { reroute: true, current };
        }
        previous = current;
      } while (performance.now() < deadline);
      return null;
    } finally {
      fireKey(code, keyCode, code, 'keyup');
      pressed.delete('softDrop');
    }
  };

  /** Diagnostic only: locked HOLD previews can be gray, so play tracks swaps. */
  const readHold = (cv, gl, rect) =>
    new Promise((resolve) => {
      requestAnimationFrame(() => {
        // The HOLD panel is the box immediately left of the playfield. These
        // offsets are relative to the calibrated playfield, so they survive a
        // resize.
        const x = Math.round(rect.x - rect.width * 0.51);
        const y = Math.round(rect.y + rect.height * 0.03);
        const w = Math.round(rect.width * 0.46);
        const h = Math.round(rect.height * 0.17);
        if (x < 0 || y < 0 || w < 8 || h < 8 || x + w > cv.width || y + h > cv.height) return resolve(null);
        const buf = new Uint8Array(w * h * 4);
        try {
          gl.readPixels(x, cv.height - y - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        } catch {
          return resolve(null);
        }

        // The preview is drawn dim and shaded, so exact colours repeat rarely.
        // Average the strongly coloured pixels instead and match that colour by
        // direction (hue), which is brightness invariant.
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let n = 0;
        for (let i = 0; i < buf.length; i += 4) {
          const r = buf[i];
          const g = buf[i + 1];
          const b = buf[i + 2];
          const mx = Math.max(r, g, b);
          const sat = mx - Math.min(r, g, b);
          if (mx < 35 || sat < 30) continue;
          sr += r;
          sg += g;
          sb += b;
          n += 1;
        }
        if (n < 120) {
          state.holdRaw = { n };
          return resolve(null);
        }

        const mean = [sr / n, sg / n, sb / n];
        const len = Math.hypot(...mean) || 1;
        let bestName = null;
        let bestCos = 0;
        for (const [id, colour] of Object.entries(settings.palette)) {
          const cLen = Math.hypot(...colour) || 1;
          const cos = (mean[0] * colour[0] + mean[1] * colour[1] + mean[2] * colour[2]) / (len * cLen);
          if (cos > bestCos) {
            bestCos = cos;
            bestName = NAMES[Number(id) - 1] || null;
          }
        }

        state.holdRaw = { n, mean: mean.map((v) => Math.round(v)), cos: +bestCos.toFixed(4) };
        resolve(bestCos >= 0.99 ? bestName : null);
      });
    });

  const tick = async () => {
    if (!settings.enabled || busy) return;
    const cv = canvas();
    if (!cv) return;
    const gl = glContext(cv);
    if (!gl) {
      state.status = 'no webgl';
      return;
    }
    const rect = startRect();
    if (!rect) return;
    if (settings.rectSize && (settings.rectSize.width !== cv.width || settings.rectSize.height !== cv.height)) {
      state.status = 'canvas resized: recalibrate (F3)';
      return;
    }

    busy = true;
    const token = runId;
    const started = performance.now();
    try {
      if (landingRecovery) {
        state.status = 'unstable landing: soft-drop recovery';
        const recovery = landingRecovery;
        const recovered = await recoverLanding(cv, gl, rect, recovery, token);
        if (!settings.enabled || token !== runId) return;
        if (!recovered) return;
        if (recovered.reroute) {
          landingRecovery = null;
          repairRoute(recovered.current);
          return;
        }
        if (!recovered.locked) {
          if (recovery.action.spin && recovered.current.active !== recovery.action.row) return;
          lastDropAt = performance.now();
          await doTap('hardDrop', token);
        }
        expectLock(recovery.action, recovery.result);
        landingRecovery = null;
        state.pieceMs = Math.round(performance.now() - state.pieceStart);
        return;
      }
      const readStart = performance.now();
      const baseline = pendingPrediction ? pendingPrediction.board :
        (execution ? execution.settled : pendingHold && pendingHold.settled);
      const fallback = pendingPrediction ? null :
        (execution && execution.pending ? execution.pending.expected : pendingHold && pendingHold.before);
      let current = await readStable(cv, gl, rect, fallback, undefined, baseline);
      state.readMs = Math.round(performance.now() - readStart);
      if (!settings.enabled || token !== runId) return;
      if (!current) {
        state.status = pendingHold ? 'waiting for HOLD respawn / readable frames' :
          (execution ? 'waiting for rendered-piece confirmation' : 'waiting for stable piece / check visual settings');
        return;
      }
      const { piece, settled } = current;
      if (pendingPrediction) {
        const diff = boardDiff(settled, pendingPrediction.board);
        if (diff) {
          if (performance.now() < pendingPrediction.deadline) {
            state.status = 'waiting for verified lock';
            return;
          }
          state.mismatches += 1;
          state.lastMismatch = diff;
          throw new Error(`lock mismatch: ${diff} cells; stopped for recalibration`);
        }
        state.pieces += 1;
        state.lines += pendingPrediction.cleared;
        if (pendingPrediction.spin) state.spins += 1;
        pendingPrediction = null;
        planned = null;
        execution = null;
        unconfirmedHold = null;
        state.holdAvailable = true;
      }
      if (pendingHold) {
        const hold = pendingHold;
        if (!sameGrid(settled, hold.settled)) {
          const landing = { ...hold.before, spin: false };
          const result = placementResult(landing, hold.settled);
          if (sameGrid(settled, result.board) || naturalLock(current, landing, hold.settled,
            { rot: hold.before.rot, col: hold.before.col, row: hold.active === null ? -2 : hold.active })) {
            if (!pendingPrediction) expectLock(landing, result);
            pendingHold = null;
            state.holdMisses += 1;
            state.status = 'verifying natural lock while hold was pending';
            console.warn('[Tetris Solo Bot] Piece locked while hold was pending; verifying before continuing');
            return;
          }
          if (performance.now() >= hold.deadline + 1000) {
            state.mismatches += 1;
            throw new Error('unrecognized stack change during HOLD: check calibration / restart the solo game');
          }
          state.status = 'waiting for stack / hold animation to settle';
          return;
        }
        const changed = piece.name !== hold.before.name ||
          (current.active !== null && hold.active !== null && current.active < hold.active - 1) ||
          piece.col !== hold.before.col || piece.rot !== hold.before.rot;
        if (changed) {
          state.hold = hold.before.name;
          state.seeded = true;
          state.holds += 1;
          pendingHold = null;
        } else if (performance.now() >= hold.deadline) {
          state.holdMisses += 1;
          state.status = 'hold unconfirmed: playing this piece without another hold';
          console.warn('[Tetris Solo Bot] Hold unconfirmed; skipping further hold attempts for this piece');
          pendingHold = null;
          unconfirmedHold = hold;
        } else {
          state.status = 'waiting for hold / respawn confirmation';
          return;
        }
      }
      if (execution) {
        const result = placementResult(planned, execution.settled);
        if (sameGrid(settled, result.board)) {
          const pending = execution.pending;
          const last = planned.path[planned.path.length - 1];
          const spin = planned.spin && last && last.rotate &&
            ((execution.index === planned.path.length && execution.st.y === planned.row) ||
              (pending && pending.step.rotate && execution.index === planned.path.length - 1 &&
                pending.next.y === planned.row));
          expectLock(planned, result, !!spin);
          return;
        }
        if (!sameGrid(settled, execution.settled)) {
          if (naturalLock(current, planned, execution.settled, execution.origin)) return;
          if (!execution.changedAt) execution.changedAt = performance.now();
          if (performance.now() - execution.changedAt >= 1500) {
            state.mismatches += 1;
            throw new Error('unrecognized stack change: check calibration / restart the solo game');
          }
          state.status = 'checking a stack change for a natural lock';
          return;
        }
        execution.changedAt = 0;
        if (piece.name !== planned.name) {
          if (unconfirmedHold && unconfirmedHold.before.name === planned.name &&
              sameGrid(settled, unconfirmedHold.settled)) {
            state.hold = unconfirmedHold.before.name;
            state.seeded = true;
            state.holds += 1;
          } else {
            state.hold = null;
            state.seeded = false;
          }
          state.holdAvailable = false;
          state.recoveries += 1;
          console.warn('[Tetris Solo Bot] Active piece changed on an unchanged stack; discarding stale execution');
          unconfirmedHold = null;
          execution = null;
          planned = null;
        } else if (execution.pending) {
          const pending = execution.pending;
          if (matchesLanding(current, pending.expected, settled) &&
              (!pending.step.drop || current.active === pending.next.y)) {
            execution.st = { ...pending.next, y: current.active === null ? pending.next.y : current.active };
            execution.index += 1;
            execution.pending = null;
          } else if (matchesLanding(current, pending.before, settled)) {
            if (performance.now() - pending.sentAt < 80) {
              state.status = 'waiting before retrying the unacknowledged input';
              return;
            }
            // Two stable reads prove the previous tap was not applied.
            state.retries += 1;
            execution.pending = null;
            if (current.active !== null) execution.st.y = current.active;
          } else {
            repairRoute(current);
            return;
          }
        }
      }
      const metrics = boardMetrics(settled);
      state.height = metrics.height;
      state.holes = metrics.holes;
      if (!execution) state.pieceStart = performance.now();
      // Spawn cells can be entirely above the visible field. Their ghost still
      // identifies them; low-stack paths are verified again after every input.
      const startRow = current.active === null ? -2 : current.active;
      if (!planned) {
        if (settings.useHold && state.holdAvailable && state.hold === null && !state.seeded && state.pieces >= 1) {
          pendingHold = { before: piece, active: current.active, settled, deadline: performance.now() + 500 };
          state.holdAvailable = false;
          await doTap('hold', token);
          return;
        }
        planned = chooseAction(settled, piece.name, state.hold,
          { rot: piece.rot, col: piece.col, row: startRow }, state.holdAvailable);
      }
      const action = planned;
      if (!action) {
        state.status = 'waiting for a visible, reachable starting position';
        return;
      }
      if (action.useHold) {
        pendingHold = { before: piece, active: current.active, settled, deadline: performance.now() + 500 };
        state.holdAvailable = false;
        planned = null;
        await doTap('hold', token);
        return;
      }
      if (!execution) {
        execution = { index: 0, st: { rot: piece.rot, x: piece.col, y: startRow },
          origin: { rot: piece.rot, col: piece.col, row: startRow }, settled, pending: null };
        if (settings.wallDAS) action.path = finessePath(settled, piece.name, execution.origin, action.path);
      }
      state.status = `${piece.name}${action.spin ? ' T-SPIN' : ''} → r${action.rot} c${action.col}`;
      let st = execution.st;
      for (; execution.index < action.path.length; execution.index += 1) {
        const step = action.path[execution.index];
        if (!settings.enabled || token !== runId) return;
        let next;
        if (step.move) next = { ...st, x: step.das ? step.col : st.x + step.move };
        else if (step.rotate) next = rotateState(settled, piece.name, st, step.rotate === 'cw' ? 1 : 3);
        else {
          let y = st.y;
          while (!collides(settled, cellsFor(piece.name, st.rot), st.x, y + 1)) y += 1;
          next = { ...st, y };
        }
        if (!next) {
          repairRoute(current);
          return;
        }
        let row = next.y;
        while (!collides(settled, cellsFor(piece.name, next.rot), next.x, row + 1)) row += 1;
        const expected = { name: piece.name, rot: repRot(piece.name, next.rot), col: next.x, row };
        execution.pending = { step, next, expected, before: current.piece, sentAt: performance.now() };
        if (step.drop) {
          const [code, keyCode] = KEYS.softDrop;
          pressed.add('softDrop');
          fireKey(code, keyCode, code, 'keydown');
          try {
            const deadline = performance.now() + 1200;
            do {
              current = await readState(cv, gl, rect, expected, settled);
              if (!settings.enabled || token !== runId) return;
              if (current && current.active === next.y) break;
            } while (performance.now() < deadline);
          } finally {
            fireKey(code, keyCode, code, 'keyup');
            pressed.delete('softDrop');
          }
          if (!settings.enabled || token !== runId) return;
          if (!current || current.active !== next.y) {
            inputPending(current);
            return;
          }
          if (settings.keyGapMs > 0) await sleep(settings.keyGapMs);
        } else {
          const input = step.move ? (step.move > 0 ? 'right' : 'left') :
            (step.rotate === 'cw' ? 'rotateCW' : 'rotateCCW');
          const [code, keyCode] = KEYS[input];
          pressed.add(input);
          fireKey(code, keyCode, keyFor(code), 'keydown');
          try {
            const deadline = performance.now() + (step.das ? 1000 : 100);
            for (let attempt = 0; step.das ? performance.now() < deadline : attempt < 3; attempt += 1) {
              current = await readState(cv, gl, rect, expected, settled);
              if (!settings.enabled || token !== runId) return;
              if (matchesLanding(current, expected, settled)) break;
              if (current && current.settled && !sameGrid(current.settled, settled)) break;
            }
          } finally {
            fireKey(code, keyCode, keyFor(code), 'keyup');
            pressed.delete(input);
          }
          if (settings.keyGapMs > 0) await sleep(settings.keyGapMs);
        }
        if (!current || !current.piece || current.piece.name !== expected.name || current.piece.rot !== expected.rot ||
            current.piece.col !== expected.col || current.piece.row !== expected.row ||
            !sameGrid(current.settled, settled)) {
          inputPending(current);
          return;
        }
        st = { ...next, y: current.active === null ? next.y : current.active };
        execution.st = st;
        execution.pending = null;
      }
      const expected = { name: piece.name, rot: repRot(piece.name, action.rot),
        col: action.col, row: action.row };
      const result = placementResult(action, settled);
      let confirmed = await readStable(cv, gl, rect, expected, current, settled);
      if (!settings.enabled || token !== runId) return;
      if (settings.targetPPM > 0 && matchesLanding(confirmed, expected, settled) && !action.path.some(step => step.drop)) {
        // Reserve the measured time for the final rendered acknowledgement.
        const delay = 60000 / settings.targetPPM - (performance.now() - lastDropAt) - readLatencyMs;
        if (lastDropAt && delay > 0) {
          await sleep(delay);
          if (!settings.enabled || token !== runId) return;
          confirmed = await readState(cv, gl, rect, expected, settled);
          if (!matchesLanding(confirmed, expected, settled)) confirmed = null;
        }
      }
      if (!settings.enabled || token !== runId) return;
      if (!confirmed || !sameGrid(confirmed.settled, settled)) {
        landingRecovery = { expected, settled, result, action };
        state.recoveries += 1;
        state.status = 'unstable landing: soft-drop recovery';
        console.warn('[Tetris Solo Bot] Unstable landing; keeping target and recovering with soft drop');
        return;
      }
      current = confirmed;
      if (!matchesLanding(current, expected, settled)) {
        repairRoute(current);
        return;
      }
      if (action.spin && current.active !== action.row) {
        landingRecovery = { expected, settled, result, action };
        state.status = 'confirming grounded spin with soft drop';
        return;
      }
      expectLock(action, result);
      lastDropAt = performance.now();
      await doTap('hardDrop', token);
      state.pieceMs = Math.round(performance.now() - state.pieceStart);
    } catch (err) {
      if (token !== runId || !settings.enabled) return;
      settings.enabled = false;
      state.running = false;
      state.status = 'stopped: error';
      state.lastError = String(err && err.message ? err.message : err);
      state.status = state.lastError;
      console.error('[Tetris Solo Bot]', err);
    } finally {
      if (token === runId) state.tickMs = Math.round(performance.now() - started);
      busy = false;
    }
  };

  // --------------------------------------------------------------------- UI
  let panel;
  let calibration;

  const style = document.createElement('style');
  style.textContent = `
    #tsb-panel{position:fixed;right:12px;bottom:12px;z-index:2147483646;font:12px/1.5 ui-monospace,Menlo,monospace;
      background:rgba(10,10,18,.92);color:#dfe3f0;border:1px solid #2b2b45;border-radius:8px;padding:10px 12px;
      min-width:210px;box-shadow:0 6px 22px rgba(0,0,0,.5);user-select:none}
    #tsb-panel h1{margin:0 0 6px;font-size:12px;letter-spacing:.12em;color:#8b8fb0;font-weight:600}
    #tsb-panel .row{display:flex;justify-content:space-between;gap:10px}
    #tsb-panel button{margin-top:8px;width:100%;padding:6px 8px;border-radius:5px;border:1px solid #3a3a5c;
      background:#1b1b2c;color:#dfe3f0;font:inherit;cursor:pointer}
    #tsb-panel button:hover{background:#25253c}
    #tsb-panel .on{background:#1f4d33;border-color:#2f7a4f}
    #tsb-cal{position:fixed;inset:0;z-index:2147483645;display:none;cursor:crosshair;background:rgba(0,0,0,.35)}
    #tsb-cal .box{position:absolute;border:2px solid #7fd1ff;background:rgba(127,209,255,.12);display:none}
    #tsb-cal .hint{position:fixed;left:50%;top:16px;transform:translateX(-50%);color:#cfe8ff;
      font:13px ui-monospace,monospace;background:rgba(0,0,0,.7);padding:6px 12px;border-radius:6px}
  `;
  document.head ? document.head.appendChild(style) : document.addEventListener('DOMContentLoaded', () => document.head.appendChild(style), { once: true });

  const ensurePanel = () => {
    if (panel || !document.body) return;
    panel = document.createElement('div');
    panel.id = 'tsb-panel';
    panel.innerHTML = `
      <h1>TETRIS SOLO BOT</h1>
      <div class="row"><span>status</span><b id="tsb-status">idle</b></div>
      <div class="row"><span>pieces</span><b id="tsb-pieces">0</b></div>
      <div class="row"><span>lines</span><b id="tsb-lines">0</b></div>
      <div class="row"><span>t-spins</span><b id="tsb-spins">0</b></div>
      <div class="row"><span>stack / holes</span><b id="tsb-stack">0 / 0</b></div>
      <div class="row"><span>input waits / retries</span><b id="tsb-miss">0 / 0</b></div>
      <div class="row"><span>hold</span><b id="tsb-hold">–</b></div>
      <div class="row"><span>hold skips</span><b id="tsb-hold-miss">0</b></div>
      <div class="row"><span>verified replans</span><b id="tsb-replans">0</b></div>
      <div class="row"><span>board errors</span><b id="tsb-err">0</b></div>
      <div class="row"><span>read / tick</span><b id="tsb-perf">0 / 0 ms</b></div>
      <div class="row"><span>piece → drop</span><b id="tsb-pms">0 ms</b></div>
      <div class="row"><span>pieces/min</span><b id="tsb-ppm">0</b></div>
      <button id="tsb-toggle">start (F2)</button>
      <button id="tsb-calibrate">calibrate playfield (F3)</button>
      <button id="tsb-visual">apply visual settings</button>
    `;
    document.body.appendChild(panel);
    panel.querySelector('#tsb-toggle').addEventListener('click', toggle);
    panel.querySelector('#tsb-calibrate').addEventListener('click', startCalibration);
    panel.querySelector('#tsb-visual').addEventListener('click', applyVisualSettings);
  };

  const refreshPanel = () => {
    if (!panel) return;
    const s = stats();
    panel.querySelector('#tsb-status').textContent = s.status;
    panel.querySelector('#tsb-pieces').textContent = String(s.pieces);
    panel.querySelector('#tsb-lines').textContent = String(s.lines);
    panel.querySelector('#tsb-spins').textContent = String(s.spins);
    panel.querySelector('#tsb-stack').textContent = `${s.height} / ${s.holes}`;
    panel.querySelector('#tsb-miss').textContent = `${s.misses} / ${s.retries}`;
    panel.querySelector('#tsb-hold').textContent = s.hold || '–';
    panel.querySelector('#tsb-hold-miss').textContent = String(s.holdMisses);
    panel.querySelector('#tsb-replans').textContent = String(s.replans);
    panel.querySelector('#tsb-err').textContent = `${s.mismatches}${s.lastMismatch ? ` (${s.lastMismatch})` : ''}`;
    panel.querySelector('#tsb-perf').textContent = `${s.readMs} / ${s.tickMs} ms`;
    panel.querySelector('#tsb-pms').textContent = `${s.pieceMs} ms`;
    panel.querySelector('#tsb-ppm').textContent = s.ppm.toFixed(1);
    const button = panel.querySelector('#tsb-toggle');
    button.textContent = settings.enabled ? 'stop (F2)' : 'start (F2)';
    button.classList.toggle('on', settings.enabled);
  };

  function toggle() {
    settings.enabled = !settings.enabled;
    state.running = settings.enabled;
    runId += 1;
    for (const action of pressed) {
      const [code, keyCode] = KEYS[action];
      fireKey(code, keyCode, keyFor(code), 'keyup');
    }
    pressed.clear();
    planned = null;
    execution = null;
    pendingHold = null;
    unconfirmedHold = null;
    pendingPrediction = null;
    landingRecovery = null;
    lastDropAt = 0;
    if (settings.enabled) {
      state.startedAt = performance.now();
      state.pieces = 0;
      state.lines = 0;
      state.spins = 0;
      state.holds = 0;
      state.misses = 0;
      state.mismatches = 0;
      state.lastMismatch = 0;
      state.lastError = null;
      state.lastInput = null;
      state.recoveries = 0;
      state.retries = 0;
      state.holdMisses = 0;
      state.replans = 0;
      state.hold = null;
      state.holdAvailable = false;
      state.seeded = false;
      state.status = 'starting';
    } else {
      state.status = 'stopped';
    }
    refreshPanel();
  }

  /**
   * The bot reads the board with pixels, so the client must render it plainly:
   * opaque board, no grid lines (they are as bright as the ghost outline), and a
   * strong ghost. These are the game's own CONFIG sliders.
   */
  function applyVisualSettings() {
    const set = (id, value) => {
      const el = document.querySelector('#' + id);
      if (!el) return false;
      el.value = String(value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    const ok = [
      set('video_boardopacity', 1),
      set('video_gridopacity', 0),
      set('video_shadowopacity', 1),
    ].filter(Boolean).length;
    state.status = ok ? 'visual settings applied' : 'open CONFIG first, then retry';
    refreshPanel();
  }

  function startCalibration() {
    if (settings.enabled) toggle();
    if (calibration) {
      calibration.remove();
      calibration = null;
      return;
    }
    calibration = document.createElement('div');
    calibration.id = 'tsb-cal';
    calibration.innerHTML = '<div class="box"></div><div class="hint">drag a box around the 10x20 playfield · Esc to cancel</div>';
    document.body.appendChild(calibration);
    calibration.style.display = 'block';
    const box = calibration.querySelector('.box');

    let sx = 0;
    let sy = 0;
    let dragging = false;
    const onDown = (e) => {
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      box.style.display = 'block';
      box.style.left = `${sx}px`;
      box.style.top = `${sy}px`;
      box.style.width = '0px';
      box.style.height = '0px';
    };
    const onMove = (e) => {
      if (!dragging) return;
      const x = Math.min(sx, e.clientX);
      const y = Math.min(sy, e.clientY);
      const w = Math.abs(e.clientX - sx);
      const h = Math.abs(e.clientY - sy);
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
    };
    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      const x = Math.min(sx, e.clientX);
      const y = Math.min(sy, e.clientY);
      const w = Math.abs(e.clientX - sx);
      const h = Math.abs(e.clientY - sy);
      if (w > 40 && h > 80) {
        // Snap to the canvas coordinate space (the canvas may be offset/scaled).
        const cv = canvas();
        const bounds = cv && cv.getBoundingClientRect();
        const scaleX = cv ? cv.width / bounds.width : 1;
        const scaleY = cv ? cv.height / bounds.height : 1;
        const rect = { x: Math.round((x - (bounds ? bounds.left : 0)) * scaleX), y: Math.round((y - (bounds ? bounds.top : 0)) * scaleY), width: Math.round(w * scaleX), height: Math.round(h * scaleY) };
        settings.rect = rect;
        save('rect', rect);
        settings.rectSize = cv ? { width: cv.width, height: cv.height } : null;
        save('rectSize', settings.rectSize);
        state.status = `calibrated ${rect.width}x${rect.height}`;
      }
      cleanup();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') cleanup();
    };
    const cleanup = () => {
      calibration.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', finish);
      window.removeEventListener('keydown', onKey, true);
      if (calibration) calibration.remove();
      calibration = null;
      refreshPanel();
    };

    calibration.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', finish);
    window.addEventListener('keydown', onKey, true);
  }

  // ---------------------------------------------------------------- hotkeys
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'F2') {
        e.preventDefault();
        toggle();
      } else if (e.key === 'F3') {
        e.preventDefault();
        startCalibration();
      } else if (e.key === 'F4') {
        e.preventDefault();
        state.startedAt = performance.now();
        state.pieces = 0;
        refreshPanel();
      }
    },
    true,
  );

  // ------------------------------------------------------------------- boot
  const boot = () => {
    ensurePanel();
    refreshPanel();
    setInterval(() => {
      tick();
      refreshPanel();
    }, settings.tickMs);
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  // Exposed for debugging and for the automated end-to-end test.
  /** Read the board once, for troubleshooting: ghost/solid cell counts. */
  const probe = async () => {
    const cv = canvas();
    const gl = cv && glContext(cv);
    const rect = startRect();
    if (!cv || !gl || !rect) return { error: 'no canvas/webgl/rect' };
    const board = await readBoard(cv, gl, rect);
    if (!board) return { error: 'read failed' };
    let solid = 0;
    for (let i = 0; i < board.solid.length; i += 1) if (board.solid[i]) solid += 1;
    let ghost = 0;
    for (let i = 0; i < board.ghost.length; i += 1) if (board.ghost[i]) ghost += 1;
    const rows = [];
    for (let y = 0; y < ROWS; y += 1) {
      let line = '';
      for (let x = 0; x < COLS; x += 1) {
        const solidCell = board.solid[y * COLS + x];
        const ghostCell = board.ghost[y * COLS + x];
        line += solidCell ? '#' : ghostCell ? 'o' : '.';
      }
      rows.push(line);
    }
    const piece = identifyPiece(board.ghost);
    const stripped = piece ? solid - (() => { let n = 0; const b = stripActivePiece(board.solid, piece); for (let i = 0; i < b.length; i += 1) if (b[i]) n += 1; return n; })() : 0;
    const holdPreview = await readHold(cv, gl, rect);
    return { solid, ghost, piece, stripped, rect, rows, hold: state.hold, holdPreview, holdRaw: state.holdRaw || null };
  };

  window.__tetrisSoloBot = {
    settings,
    stats,
    toggle,
    probe,
    applyVisualSettings,
    engine: { placements, chooseAction, finessePath, evaluate, isTSpin, cellsFor, repRot, place, dropY, emptyBoard, rotateState },
    vision: { identifyPiece, stripActivePiece, activeRow, readStable, observeBoard },
    startCalibration,
    get rect() {
      return startRect();
    },
  };
})();
