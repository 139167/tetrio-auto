// ==UserScript==
// @name         Tetris Solo Bot
// @namespace    https://github.com/139167/tetris-auto
// @version      1.4.1
// @description  Plays endless / line-race solo modes from inside the page: reads the playfield with WebGL readPixels, plans a placement, sends keyboard input.
// @author       MMiter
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
 *    the piece and its column. The AI enumerates every rotation × column, drops
 *    the piece, clears lines and scores the board (Dellacherie heuristics).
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
    // Playfield box in CSS pixels. null = auto-detect from the canvas layout.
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
    tapMs: 12,
    keyGapMs: 12,
    useHold: true,
    // experimental: read the NEXT queue to cross-check the ghost
    useQueue: false,
    holdDelayMs: 30,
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
    enabled: load('enabled', DEFAULTS.enabled),
    rect: load('rect', DEFAULTS.rect),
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
  const rotateCW = (cells) => normalise(cells.map(([x, y]) => [3 - y, x]));
  const shapeKey = (cells) => cells.map(([x, y]) => `${x},${y}`).join(';');

  const ROTATIONS = {};
  const REPRESENTATIVE = {};
  const SHAPE_INDEX = new Map();
  for (const name of NAMES) {
    const states = [normalise(SPAWN[name])];
    for (let i = 1; i < 4; i += 1) states.push(rotateCW(states[i - 1]));
    ROTATIONS[name] = states;
    REPRESENTATIVE[name] = states.map((s, rot) => {
      const k = shapeKey(s);
      if (!SHAPE_INDEX.has(k)) SHAPE_INDEX.set(k, rot);
      return SHAPE_INDEX.get(k);
    });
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
        // how much of the piece we just placed disappears with this line
        for (const [cx, cy] of cells) {
          if (y + cy === row) eroded += 1;
        }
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
    '0>1': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
    '1>0': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
    '1>2': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
    '2>1': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
    '2>3': [[0, 0], [2, 0], [-1, 0], [2, 1], [-1, -2]],
    '3>2': [[0, 0], [-2, 0], [1, 0], [-2, -1], [1, 2]],
    '3>0': [[0, 0], [1, 0], [-2, 0], [1, -2], [-2, 1]],
    '0>3': [[0, 0], [-1, 0], [2, 0], [-1, 2], [2, -1]],
  };

  const kickTable = (name) => (name === 'I' ? KICKS_I : KICKS_JLSTZ);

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

  const placements = (board, name) => {
    const id = NAMES.indexOf(name) + 1;
    const kicks = kickTable(name);

    const startState = { rot: 0, x: 3, y: 0, path: [], lastRotate: false };
    const seen = new Set();
    const queue = [startState];
    seen.add(`0,3,0`);

    const landings = new Map();

    const stateKey = (st) => `${st.rot},${st.x},${st.y}`;
    const fits = (rot, x, y) => !collides(board, cellsFor(name, rot), x, y);

    while (queue.length) {
      const st = queue.shift();
      const cells = cellsFor(name, st.rot);

      // Every reachable state also implies its hard-drop landing.
      if (fits(st.rot, st.x, st.y)) {
        let y = st.y;
        while (!collides(board, cells, st.x, y + 1)) y += 1;
        const key = `${st.rot},${st.x},${y}`;
        if (!landings.has(key)) {
          landings.set(key, { rot: st.rot, col: st.x, row: y, path: st.path, lastRotate: st.lastRotate });
        }
      }

      // horizontal moves
      for (const dx of [-1, 1]) {
        const nx = st.x + dx;
        if (nx < -2 || nx > COLS + 1) continue;
        if (!fits(st.rot, nx, st.y)) continue;
        const key = `${st.rot},${nx},${st.y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        queue.push({ rot: st.rot, x: nx, y: st.y, path: st.path.concat({ move: dx }), lastRotate: false });
      }

      // rotations (with kicks); a kick may push the piece down into a slot
      for (const dir of [1, 3]) {
        const toRot = (st.rot + dir) % 4;
        const table = kicks[`${st.rot}>${toRot}`] || [[0, 0]];
        for (const [kx, ky] of table) {
          const nx = st.x + kx;
          const ny = st.y - ky; // wiki y is up, board y is down
          if (ny < -2 || ny > ROWS - 1) continue;
          if (nx < -2 || nx > COLS + 1) continue;
          if (!fits(toRot, nx, ny)) continue;
          const key = `${toRot},${nx},${ny}`;
          if (seen.has(key)) continue;
          seen.add(key);
          queue.push({
            rot: toRot,
            x: nx,
            y: ny,
            path: st.path.concat({ rotate: dir === 1 ? 'cw' : 'ccw' }),
            lastRotate: true,
          });
        }
      }
    }

    const out = [];
    for (const landing of landings.values()) {
      const cells = cellsFor(name, landing.rot);
      if (collides(board, cells, landing.col, landing.row)) continue;
      const result = place(board, cells, landing.col, landing.row, id);
      // The client counts a spin only if the last movement was a rotation *and* the
      // three-corner rule holds at the final position.
      const spin = name === 'T' && landing.lastRotate && isTSpin(board, cells, landing.col, landing.row);
      const pieceHeight = Math.max(...cells.map((c) => c[1])) + 1;
      const landingHeight = ROWS - landing.row - pieceHeight / 2;
      out.push({
        rot: repRot(name, landing.rot),
        col: landing.col,
        row: landing.row,
        cleared: result.cleared,
        eroded: result.eroded,
        spin,
        path: landing.path,
        score: evaluate(result.board, result.cleared, result.eroded, landingHeight, spin),
      });
    }

    out.sort((a, b) => b.score - a.score || a.col - b.col || a.rot - b.rot);
    return out;
  };

  const chooseAction = (board, name, hold) => {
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

    let best = pick(placements(board, name));
    if (!best) return null;
    if (settings.useHold && hold && hold !== name) {
      const alt = pick(placements(board, hold));
      if (alt && alt.score > best.score + 12) return { ...alt, name: hold, useHold: true };
    }
    return { ...best, name, useHold: false };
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
        const buf = new Uint8Array(w * h * 4);
        try {
          gl.readPixels(Math.round(x), glY, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        } catch {
          return resolve(null);
        }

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
    if (cells.length < 3) return null;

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
    return best && best.matched >= 3 ? best : null;
  };

  /** The active piece is opaque: find the topmost exact shape match at the ghost column. */
  const stripActivePiece = (solid, piece) => {
    const board = Uint8Array.from(solid);
    const shape = cellsFor(piece.name, piece.rot);
    const id = NAMES.indexOf(piece.name) + 1;
    outer: for (let y = 0; y < ROWS; y += 1) {
      for (const [cx, cy] of shape) {
        const px = piece.col + cx;
        const py = y + cy;
        if (px < 0 || px >= COLS || py >= ROWS || solid[py * COLS + px] !== id) continue outer;
      }
      for (const [cx, cy] of shape) board[(y + cy) * COLS + (piece.col + cx)] = 0;
      return board;
    }
    return board;
  };

  // ------------------------------------------------------------------- input
  const fireKey = (code, keyCode, key, type) => {
    const event = new KeyboardEvent(type, { code, key, bubbles: true, cancelable: true, composed: true });
    // The client reads the legacy keyCode; synthetic events report 0 unless we force it.
    Object.defineProperty(event, 'keyCode', { get: () => keyCode });
    Object.defineProperty(event, 'which', { get: () => keyCode });
    document.body.dispatchEvent(event);
  };

  const tap = (action) => {
    const [code, keyCode] = KEYS[action];
    fireKey(code, keyCode, code === 'Space' ? ' ' : code, 'keydown');
    setTimeout(() => fireKey(code, keyCode, code === 'Space' ? ' ' : code, 'keyup'), settings.keyGapMs);
  };

  const tapMany = (action, count) => {
    for (let i = 0; i < count; i += 1) setTimeout(() => tap(action), i * (settings.keyGapMs + 4));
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
  let dropPending = false;
  let dropPendingCount = 0;
  let lastSolid = -1;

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
  const doTap = (action) =>
    new Promise((resolve) => {
      const [code, keyCode] = KEYS[action];
      const key = code === 'Space' ? ' ' : code;
      fireKey(code, keyCode, key, 'keydown');
      setTimeout(() => {
        fireKey(code, keyCode, key, 'keyup');
        setTimeout(resolve, 1);
      }, settings.tapMs);
    });

  /** Read the board and identify what is falling, in one shot. */
  const readState = async (cv, gl, rect) => {
    const board = await readBoard(cv, gl, rect);
    if (!board) return null;
    const piece = identifyPiece(board.ghost);
    return { board, piece, settled: piece ? stripActivePiece(board.solid, piece) : null };
  };

  /**
   * Two reads that agree, or nothing.
   *
   * A single read can catch a frame from the middle of a lock/line-clear, and
   * planning on that frame places a piece into a hole that is not there. Waiting
   * for a stable frame is cheap and removes that entire class of blunder.
   */
  const readStable = async (cv, gl, rect) => {
    let prev = await readState(cv, gl, rect);
    for (let i = 0; i < 4; i += 1) {
      await sleep(12);
      const next = await readState(cv, gl, rect);
      if (prev && next && prev.settled && next.settled) {
        let same = true;
        for (let k = 0; k < prev.settled.length; k += 1) {
          if (prev.settled[k] !== next.settled[k]) {
            same = false;
            break;
          }
        }
        if (same) return next;
      }
      prev = next;
    }
    return prev && prev.piece ? prev : null;
  };

  /** Wait until the locked piece shows up on the board (hard drop landed). */
  const waitForLock = async (cv, gl, rect, before) => {
    const deadline = performance.now() + 500;
    while (performance.now() < deadline) {
      await sleep(12);
      const board = await readBoard(cv, gl, rect);
      if (board && solidCount(board.solid) !== before) return true;
    }
    return false;
  };

  /**
   * What the board must look like after this drop.
   *
   * The bot knows the piece, its rotation, its column and where it lands, so the
   * next board is fully determined. Comparing it with what is actually on screen
   * afterwards is the difference between "it played a piece" and "it played the
   * piece it intended to".
   */
  const predictBoard = (settled, pieceName, action) => {
    const cells = cellsFor(pieceName, action.rot);
    const id = NAMES.indexOf(pieceName) + 1;
    return place(settled, cells, action.col, action.row, id).board;
  };

  const boardDiff = (a, b) => {
    let n = 0;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) n += 1;
    return n;
  };

  /**
   * Remove cells that cannot exist: a settled block always hangs off the floor
   * through other blocks. A cell that is not reachable from the bottom row is a
   * misread — usually the playfield border or the background art bleeding into
   * the top row, which used to read as a full row and make the bot think it had
   * topped out.
   */
  const dropFloating = (board) => {
    const keep = new Uint8Array(board.length);
    const stack = [];
    for (let x = 0; x < COLS; x += 1) {
      const idx = (ROWS - 1) * COLS + x;
      if (board[idx]) {
        keep[idx] = 1;
        stack.push([x, ROWS - 1]);
      }
    }
    while (stack.length) {
      const [x, y] = stack.pop();
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || nx >= COLS || ny < 0 || ny >= ROWS) continue;
        const idx = ny * COLS + nx;
        if (!board[idx] || keep[idx]) continue;
        keep[idx] = 1;
        stack.push([nx, ny]);
      }
    }
    let removed = 0;
    const out = new Uint8Array(board.length);
    for (let i = 0; i < board.length; i += 1) {
      if (board[i] && keep[i]) out[i] = board[i];
      else if (board[i]) removed += 1;
    }
    return { board: out, removed };
  };

  const sameGrid = (a, b) => {
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  };

  /** Compress a BFS path: consecutive same-direction moves / rotations merge. */
  const compressPath = (path) => {
    const out = [];
    for (const step of path || []) {
      const last = out[out.length - 1];
      if (step.move) {
        if (last && last.move && Math.sign(last.move) === Math.sign(step.move)) last.move += step.move;
        else out.push({ move: step.move });
      } else if (step.rotate) {
        if (last && last.rotate === step.rotate) last.count += 1;
        else out.push({ rotate: step.rotate, count: 1 });
      }
    }
    return out;
  };

  const tapMove = async (delta) => {
    const n = Math.min(9, Math.abs(delta));
    for (let i = 0; i < n; i += 1) await doTap(delta > 0 ? 'right' : 'left');
    return n;
  };

  const tapRotateSteps = async (key, count) => {
    for (let i = 0; i < count; i += 1) await doTap(key);
    return count;
  };

  /**
   * Read the hold slot by colour.
   *
   * The hold preview is a solid piece in one of the seven palette colours, so the
   * colour alone identifies it — no shape fitting needed. The box sits just left
   * of the playfield and is derived from the calibrated playfield rect.
   */
  /**
   * Read the first NEXT preview.
   *
   * The previews are bright solid colours, so the colour identifies the piece.
   * Knowing the next piece lets the bot (a) check that the ghost it just
   * identified is plausible and (b) prefer the queue over the ghost when they
   * disagree — the ghost can be partly hidden behind a tall stack, the queue
   * never is.
   */
  const readNext = (cv, gl, rect) =>
    new Promise((resolve) => {
      requestAnimationFrame(() => {
        const x = Math.round(rect.x + rect.width * 1.08);
        const y = Math.round(rect.y + rect.height * 0.02);
        const w = Math.round(rect.width * 0.55);
        const h = Math.round(rect.height * 0.16);
        if (x < 0 || y < 0 || w < 8 || h < 8 || x + w > cv.width || y + h > cv.height) return resolve(null);
        const buf = new Uint8Array(w * h * 4);
        try {
          gl.readPixels(x, cv.height - y - h, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        } catch {
          return resolve(null);
        }

        let sr = 0;
        let sg = 0;
        let sb = 0;
        let n = 0;
        for (let i = 0; i < buf.length; i += 4) {
          const r = buf[i];
          const g = buf[i + 1];
          const b = buf[i + 2];
          const mx = Math.max(r, g, b);
          if (mx < 60 || mx - Math.min(r, g, b) < 45) continue;
          sr += r;
          sg += g;
          sb += b;
          n += 1;
        }
        if (n < 120) return resolve(null);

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
        state.nextRaw = { n, mean: mean.map((v) => Math.round(v)), cos: +bestCos.toFixed(4) };
        resolve(bestCos >= 0.99 ? bestName : null);
      });
    });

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

    busy = true;
    const started = performance.now();
    try {
      const readStart = performance.now();
      let board = await readBoard(cv, gl, rect);
      if (!board) {
        state.status = 'read failed';
        return;
      }
      // A frame taken mid line-clear is a half-erased board. Require two reads
      // that agree before believing it (speed is not the goal here).
      for (let i = 0; i < 2; i += 1) {
        await sleep(16);
        const next = await readBoard(cv, gl, rect);
        if (!next) break;
        if (!sameGrid(board.solid, next.solid)) {
          board = next;
          continue;
        }
        board = next;
        break;
      }
      state.readMs = Math.round(performance.now() - readStart);
      if (!state.startedAt) state.startedAt = performance.now();

      // The previous hard drop may still be in the air. One compare replaces the
      // old "poll the board until it changes" loop, which cost 100ms+ per piece.
      if (dropPending) {
        if (solidCount(board.solid) === dropPendingCount) {
          state.status = 'waiting for lock';
          return;
        }
        dropPending = false;
      }

      let piece = identifyPiece(board.ghost);
      // The queue says which piece is about to spawn. If the ghost disagrees it
      // is because the silhouette is partly hidden behind a tall stack, so trust
      // the queue and refit the ghost restricted to that piece.
      if (settings.useQueue && state.expected && (!piece || piece.name !== state.expected)) {
        const forced = identifyPiece(board.ghost, state.expected);
        if (forced) {
          piece = forced;
          state.ghostOverridden = (state.ghostOverridden || 0) + 1;
        }
      }
      if (!piece) {
        state.status = 'waiting for a piece';
        state.pieceStart = 0;
        return;
      }
      if (!state.pieceStart) state.pieceStart = performance.now();

      const stripped = stripActivePiece(board.solid, piece);
      const cleaned = dropFloating(stripped);
      const settled = cleaned.board;
      state.floating = cleaned.removed;
      if (state.pieces === 0 && solidCount(settled) === 0) state.hold = null;

      // Did the previous piece land exactly where it was aimed?
      if (pendingPrediction) {
        // Only look at the rows the piece landed in: the spawn area legitimately
        // differs (the next piece is already sitting there).
        const from = Math.max(0, (pendingPrediction.from - 1) * COLS);
        let diff = 0;
        for (let i = from; i < settled.length; i += 1) {
          if (settled[i] !== pendingPrediction.board[i]) diff += 1;
        }
        if (diff > 0) {
          state.mismatches += 1;
          state.lastMismatch = diff;
        }
        pendingPrediction = null;
      }

      const metrics = boardMetrics(settled);
      state.height = metrics.height;
      state.holes = metrics.holes;

      if (lastSolid >= 0) {
        const cleared = Math.max(0, Math.round((lastSolid + 4 - solidCount(settled)) / 10));
        if (cleared > 0) state.lines += cleared;
        lastSolid = -1;
      }

      // The hold slot is tracked, not read: the bot owns every hold, so the slot
      // content is exactly the last piece it put there. Reading it from pixels
      // was both slow (an extra frame per tick) and unreliable (the preview is
      // dim and sits on top of the background art).
      const hold = settings.useHold ? state.hold : null;

      const action = chooseAction(settled, piece.name, hold);
      if (!action) {
        state.status = 'no placement';
        return;
      }

      // An empty slot means the first hold is a gamble on an unknown next piece.
      // Seed it once so the planner knows what is in there from then on.
      if (settings.useHold && !state.hold && !state.seeded && state.pieces >= 1) {
        state.seeded = true;
        state.status = `seed hold with ${piece.name}`;
        await doTap('hold');
        state.holds += 1;
        state.hold = piece.name;
        await sleep(settings.holdDelayMs);
        return;
      }

      if (action.useHold) {
        state.status = `hold ${piece.name} → ${action.name}`;
        await doTap('hold');
        state.holds += 1;
        // Swapping puts the current piece into the slot.
        state.hold = piece.name;
        await sleep(settings.holdDelayMs);
        return;
      }

      state.status = `${piece.name}${action.spin ? ' T-SPIN' : ''} → r${action.rot} c${action.col}`;

      // While the piece is still at spawn the planner's own path is exact (it
      // includes the kicks), so replay it instead of measuring after every key.
      const atSpawn = piece.rot === 0 && piece.col === 3;
      const path = action.spin && atSpawn && action.path && action.path.length ? compressPath(action.path) : null;

      if (path) {
        for (const step of path) {
          if (step.move) await tapMove(step.move);
          else await tapRotateSteps(step.rotate === 'cw' ? 'rotateCW' : 'rotateCCW', step.count);
        }
      } else {
        const cw = (action.rot - piece.rot + 4) % 4;
        await tapRotateSteps(cw <= 2 ? 'rotateCW' : 'rotateCCW', cw <= 2 ? cw : 4 - cw);
        await tapMove(action.col - piece.col);
      }

      // Accuracy gate: read back, correct, read again. The drop is only issued
      // once the ghost confirms the piece is on the planned rotation and column.
      // If it never lines up, the piece is left to fall on its own rather than
      // being slammed into a column nobody asked for.
      let aligned = false;
      let confirmed = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const check = await readBoard(cv, gl, rect);
        const now = check && identifyPiece(check.ghost);
        if (!now || now.name !== piece.name) {
          state.status = 'piece vanished';
          return;
        }
        const rotOk = now.rot === action.rot;
        const colOk = now.col === action.col;
        if (rotOk && colOk) {
          aligned = true;
          confirmed = now;
          break;
        }
        if (!rotOk) {
          const cw = (action.rot - now.rot + 4) % 4;
          await tapRotateSteps(cw <= 2 ? 'rotateCW' : 'rotateCCW', cw <= 2 ? cw : 4 - cw);
        }
        if (!colOk) await tapMove(action.col - now.col);
        await sleep(8);
      }
      if (!aligned) {
        state.misses += 1;
        state.status = 'not aligned — left to fall';
        return;
      }

      // Read the queue *before* the drop: at this moment its first preview is
      // exactly the piece that will spawn next.
      if (settings.useQueue) {
        const upcoming = await readNext(cv, gl, rect);
        if (upcoming) state.expected = upcoming;
      }

      const before = solidCount(settled);
      try {
        const landingRow = confirmed && typeof confirmed.row === 'number' ? confirmed.row : action.row;
        pendingPrediction = {
          board: predictBoard(settled, piece.name, { rot: action.rot, col: action.col, row: landingRow }),
          from: landingRow,
        };
      } catch {
        pendingPrediction = null;
      }
      state.pieces += 1;
      if (action.spin) state.spins += 1;
      await doTap('hardDrop');
      if (state.pieceStart) {
        state.pieceMs = Math.round(performance.now() - state.pieceStart);
        state.pieceStart = 0;
      }
      lastSolid = before;
      dropPending = true;
      dropPendingCount = before;
    } catch (err) {
      state.status = 'error';
      state.lastError = String(err && err.message ? err.message : err);
    } finally {
      state.tickMs = Math.round(performance.now() - started);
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
      <div class="row"><span>misplaced</span><b id="tsb-miss">0</b></div>
      <div class="row"><span>hold</span><b id="tsb-hold">–</b></div>
      <div class="row"><span>board errors</span><b id="tsb-err">0</b></div>
      <div class="row"><span>read / tick</span><b id="tsb-perf">0 / 0 ms</b></div>
      <div class="row"><span>piece → drop</span><b id="tsb-pms">0 ms</b></div>
      <div class="row"><span>orphan cells</span><b id="tsb-float">0</b></div>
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
    panel.querySelector('#tsb-miss').textContent = String(s.misses);
    panel.querySelector('#tsb-hold').textContent = s.hold || '–';
    panel.querySelector('#tsb-err').textContent = `${s.mismatches}${s.lastMismatch ? ` (${s.lastMismatch})` : ''}`;
    panel.querySelector('#tsb-perf').textContent = `${s.readMs} / ${s.tickMs} ms`;
    panel.querySelector('#tsb-pms').textContent = `${s.pieceMs} ms`;
    panel.querySelector('#tsb-float').textContent = String(s.floating);
    panel.querySelector('#tsb-ppm').textContent = s.ppm.toFixed(1);
    const button = panel.querySelector('#tsb-toggle');
    button.textContent = settings.enabled ? 'stop (F2)' : 'start (F2)';
    button.classList.toggle('on', settings.enabled);
  };

  function toggle() {
    settings.enabled = !settings.enabled;
    save('enabled', settings.enabled);
    if (settings.enabled) {
      state.startedAt = performance.now();
      state.pieces = 0;
      state.lines = 0;
      state.hold = null;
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
        const scaleX = cv ? cv.width / cv.clientWidth : 1;
        const scaleY = cv ? cv.height / cv.clientHeight : 1;
        const rect = { x: Math.round(x * scaleX), y: Math.round(y * scaleY), width: Math.round(w * scaleX), height: Math.round(h * scaleY) };
        settings.rect = rect;
        save('rect', rect);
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
    return { solid, ghost, piece, stripped, rect, rows, hold: state.hold, holdRaw: state.holdRaw || null };
  };

  window.__tetrisSoloBot = {
    settings,
    stats,
    toggle,
    probe,
    applyVisualSettings,
    engine: { placements, chooseAction, evaluate, isTSpin, cellsFor, repRot, place, dropY, emptyBoard },
    startCalibration,
    get rect() {
      return startRect();
    },
  };
})();
