/**
 * Minimal but honest tetris implementation used by mock/index.html.
 *
 * Rendering deliberately mirrors the defaults the bot is tuned for:
 *   - 10x20 playfield, 30px cells, opaque blocks with a thin bevel
 *   - ghost piece at 25% alpha
 *   - hold slot rendered in a separate canvas
 *
 * It also exposes window.__mock so the mock target adapter can ask the page
 * about its state instead of guessing from pixels.
 */
(() => {
  const COLS = 10;
  const ROWS = 20;
  const CELL = 30;
  const GRAVITY_MS = 650;
  const LOCK_DELAY_MS = 380;

  const COLORS = {
    I: '#00f0f0',
    J: '#0000f0',
    L: '#f0a000',
    O: '#f0f000',
    S: '#00f000',
    T: '#a000f0',
    Z: '#f00000',
    G: '#808080',
  };

  const SPAWN = {
    I: [[0, 1], [1, 1], [2, 1], [3, 1]],
    J: [[0, 0], [0, 1], [1, 1], [2, 1]],
    L: [[2, 0], [0, 1], [1, 1], [2, 1]],
    O: [[1, 0], [2, 0], [1, 1], [2, 1]],
    S: [[1, 0], [2, 0], [0, 1], [1, 1]],
    T: [[1, 0], [0, 1], [1, 1], [2, 1]],
    Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
  };

  const NAMES = Object.keys(SPAWN);

  const normalise = (cells) => {
    const minX = Math.min(...cells.map((c) => c[0]));
    const minY = Math.min(...cells.map((c) => c[1]));
    return cells.map(([x, y]) => [x - minX, y - minY]);
  };

  const rotateCW = (cells) => normalise(cells.map(([x, y]) => [3 - y, x]));

  const ROTATIONS = {};
  for (const name of NAMES) {
    const states = [normalise(SPAWN[name])];
    for (let i = 1; i < 4; i += 1) states.push(rotateCW(states[i - 1]));
    ROTATIONS[name] = states;
  }

  const shapeWidth = (cells) => Math.max(...cells.map((c) => c[0])) + 1;

  const boardCanvas = document.getElementById('board');
  const holdCanvas = document.getElementById('hold');
  const statusEl = document.getElementById('status');
  const overlayEl = document.getElementById('overlay');
  const boardCtx = boardCanvas.getContext('2d');
  const holdCtx = holdCanvas.getContext('2d');

  /** @type {{state: string, board: (string|null)[], piece: any, hold: string|null, canHold: boolean, bag: string[], games: number, lines: number, pieces: number, startedAt: number}} */
  const g = {
    state: 'menu',
    board: new Array(COLS * ROWS).fill(null),
    piece: null,
    hold: null,
    canHold: true,
    bag: [],
    games: 0,
    lines: 0,
    pieces: 0,
    startedAt: 0,
    lastFall: 0,
    lockedAt: 0,
    lockQueued: false,
  };

  const at = (x, y) => (x < 0 || x >= COLS || y < 0 || y >= ROWS ? null : g.board[y * COLS + x]);

  function collides(cells, x, y) {
    for (const [cx, cy] of cells) {
      const px = x + cx;
      const py = y + cy;
      if (px < 0 || px >= COLS || py >= ROWS) return true;
      if (py >= 0 && at(px, py)) return true;
    }
    return false;
  }

  function refillBag() {
    const bag = NAMES.slice();
    for (let i = bag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [bag[i], bag[j]] = [bag[j], bag[i]];
    }
    g.bag.push(...bag);
  }

  function spawn(name) {
    if (!name) {
      if (g.bag.length === 0) refillBag();
      name = g.bag.shift();
    }
    const cells = ROTATIONS[name][0];
    const x = Math.floor((COLS - shapeWidth(cells)) / 2);
    const piece = { name, rot: 0, x, y: 0 };
    if (collides(cells, piece.x, piece.y)) {
      gameOver();
      return;
    }
    g.piece = piece;
    g.lockedAt = 0;
  }

  function gameOver() {
    g.state = 'over';
    g.piece = null;
    overlayEl.textContent = `GAME OVER\n${g.pieces} pieces · ${g.lines} lines\npress ENTER to play again`;
    overlayEl.classList.add('show');
    updateStatus();
  }

  /** ?die=N forces a game over after N locked pieces (test knob for the restart loop). */
  const DIE_AFTER = Math.max(0, Number(new URLSearchParams(location.search).get('die') || 0));

  /** ?stack=N pre-fills N rows of garbage with a single hole, so test runs end quickly. */
  const STACK_ROWS = Math.max(0, Math.min(ROWS - 2, Number(new URLSearchParams(location.search).get('stack') || 0)));

  function prefill(rows) {
    const hole = Math.floor(Math.random() * COLS);
    for (let y = ROWS - rows; y < ROWS; y += 1) {
      const miss = y === ROWS - 1 ? hole : (hole + (y % 3)) % COLS;
      for (let x = 0; x < COLS; x += 1) {
        if (x !== miss) g.board[y * COLS + x] = COLORS.G;
      }
    }
  }

  function start() {
    g.state = 'playing';
    g.board.fill(null);
    g.piece = null;
    g.hold = null;
    g.canHold = true;
    g.bag = [];
    g.pieces = 0;
    g.lines = 0;
    g.games += 1;
    g.startedAt = performance.now();
    g.lastFall = performance.now();
    g.lockedAt = 0;
    overlayEl.classList.remove('show');
    if (STACK_ROWS > 0) prefill(STACK_ROWS);
    spawn();
    updateStatus();
  }

  function clearLines() {
    let cleared = 0;
    for (let row = ROWS - 1; row >= 0; row -= 1) {
      let full = true;
      for (let col = 0; col < COLS; col += 1) {
        if (!g.board[row * COLS + col]) {
          full = false;
          break;
        }
      }
      if (full) {
        g.board.splice(row * COLS, COLS);
        g.board.unshift(...new Array(COLS).fill(null));
        cleared += 1;
        row += 1;
      }
    }
    if (cleared) {
      g.lines += cleared;
      updateStatus();
    }
  }

  function lock() {
    if (!g.piece) return;
    const cells = ROTATIONS[g.piece.name][g.piece.rot];
    const color = COLORS[g.piece.name];
    for (const [cx, cy] of cells) {
      const px = g.piece.x + cx;
      const py = g.piece.y + cy;
      if (py >= 0 && py < ROWS && px >= 0 && px < COLS) g.board[py * COLS + px] = color;
    }
    g.pieces += 1;
    if (DIE_AFTER && g.pieces >= DIE_AFTER) {
      clearLines();
      gameOver();
      return;
    }
    clearLines();
    g.piece = null;
    g.canHold = true;
    g.lockedAt = 0;
    g.lockQueued = false;
    spawn();
    updateStatus();
  }

  function move(dx) {
    if (!g.piece) return;
    const cells = ROTATIONS[g.piece.name][g.piece.rot];
    if (!collides(cells, g.piece.x + dx, g.piece.y)) g.piece.x += dx;
  }

  function rotate(dir) {
    if (!g.piece) return;
    const next = (g.piece.rot + dir + 4) % 4;
    const cells = ROTATIONS[g.piece.name][next];
    for (const kick of [0, -1, 1, -2, 2]) {
      if (!collides(cells, g.piece.x + kick, g.piece.y)) {
        g.piece.rot = next;
        g.piece.x += kick;
        return;
      }
    }
  }

  function softDrop() {
    if (!g.piece) return;
    const cells = ROTATIONS[g.piece.name][g.piece.rot];
    if (!collides(cells, g.piece.x, g.piece.y + 1)) g.piece.y += 1;
    g.lastFall = performance.now();
  }

  function hardDrop() {
    if (!g.piece) return;
    const cells = ROTATIONS[g.piece.name][g.piece.rot];
    while (!collides(cells, g.piece.x, g.piece.y + 1)) g.piece.y += 1;
    lock();
  }

  function hold() {
    if (!g.piece || !g.canHold) return;
    const current = g.piece.name;
    if (g.hold) {
      const swap = g.hold;
      g.hold = current;
      spawn(swap);
    } else {
      g.hold = current;
      g.piece = null;
      spawn();
    }
    g.canHold = false;
  }

  function fall() {
    if (!g.piece) return;
    const cells = ROTATIONS[g.piece.name][g.piece.rot];
    if (!collides(cells, g.piece.x, g.piece.y + 1)) {
      g.piece.y += 1;
      g.lockedAt = 0;
    } else if (!g.lockedAt) {
      g.lockedAt = performance.now();
    }
  }

  function ghostY(piece) {
    const cells = ROTATIONS[piece.name][piece.rot];
    let y = piece.y;
    while (!collides(cells, piece.x, y + 1)) y += 1;
    return y;
  }

  function drawCell(ctx, col, row, color, alpha = 1, cell = CELL, originX = 0, originY = 0) {
    const x = originX + col * cell;
    const y = originY + row * cell;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x, y, cell, cell);
    if (alpha > 0.6) {
      const b = Math.max(2, Math.round(cell * 0.09));
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(x, y, cell, b);
      ctx.fillRect(x, y, b, cell);
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(x, y + cell - b, cell, b);
      ctx.fillRect(x + cell - b, y, b, cell);
    }
    ctx.globalAlpha = 1;
  }

  function render() {
    const w = boardCanvas.width;
    const h = boardCanvas.height;
    boardCtx.fillStyle = '#101018';
    boardCtx.fillRect(0, 0, w, h);

    boardCtx.strokeStyle = '#1a1a2a';
    boardCtx.lineWidth = 1;
    for (let c = 1; c < COLS; c += 1) {
      boardCtx.beginPath();
      boardCtx.moveTo(c * CELL + 0.5, 0);
      boardCtx.lineTo(c * CELL + 0.5, h);
      boardCtx.stroke();
    }
    for (let r = 1; r < ROWS; r += 1) {
      boardCtx.beginPath();
      boardCtx.moveTo(0, r * CELL + 0.5);
      boardCtx.lineTo(w, r * CELL + 0.5);
      boardCtx.stroke();
    }

    for (let row = 0; row < ROWS; row += 1) {
      for (let col = 0; col < COLS; col += 1) {
        const color = g.board[row * COLS + col];
        if (color) drawCell(boardCtx, col, row, color, 1);
      }
    }

    if (g.piece && g.state === 'playing') {
      const cells = ROTATIONS[g.piece.name][g.piece.rot];
      const color = COLORS[g.piece.name];
      const gy = ghostY(g.piece);
      for (const [cx, cy] of cells) {
        const px = g.piece.x + cx;
        const py = gy + cy;
        if (py >= 0 && py < ROWS) drawCell(boardCtx, px, py, color, 0.25);
      }
      for (const [cx, cy] of cells) {
        const px = g.piece.x + cx;
        const py = g.piece.y + cy;
        if (py >= 0 && py < ROWS) drawCell(boardCtx, px, py, color, 1);
      }
    }

    holdCtx.fillStyle = '#12121c';
    holdCtx.fillRect(0, 0, holdCanvas.width, holdCanvas.height);
    if (g.hold) {
      const cells = ROTATIONS[g.hold][0];
      const color = COLORS[g.hold];
      const size = 20;
      const offX = Math.floor((holdCanvas.width - shapeWidth(cells) * size) / 2);
      const offY = Math.floor((holdCanvas.height - 2 * size) / 2);
      for (const [cx, cy] of cells) drawCell(holdCtx, cx, cy, color, 1, size, offX, offY);
    }
  }

  function updateStatus() {
    if (g.state === 'menu') {
      statusEl.textContent = 'press ENTER to start';
      return;
    }
    statusEl.innerHTML =
      `game   ${g.games}<br />pieces ${g.pieces}<br />lines  ${g.lines}` +
      (g.state === 'over' ? '<br /><b>game over</b>' : '');
  }

  const KEYS = new Set([
    'ArrowLeft',
    'ArrowRight',
    'ArrowDown',
    'ArrowUp',
    'Space',
    'KeyZ',
    'KeyX',
    'KeyC',
    'KeyG',
    'Enter',
    'ShiftLeft',
    'ShiftRight',
    'ControlLeft',
    'ControlRight',
  ]);

  window.addEventListener('keydown', (event) => {
    if (!KEYS.has(event.code)) return;
    event.preventDefault();
    if (event.repeat) return;

    if (event.code === 'Enter') {
      if (g.state === 'menu' || g.state === 'over') start();
      return;
    }
    if (g.state !== 'playing') return;

    switch (event.code) {
      case 'ArrowLeft':
        move(-1);
        break;
      case 'ArrowRight':
        move(1);
        break;
      case 'ArrowDown':
        softDrop();
        break;
      case 'ArrowUp':
      case 'KeyX':
        rotate(1);
        break;
      case 'KeyZ':
      case 'ControlLeft':
      case 'ControlRight':
        rotate(-1);
        break;
      case 'Space':
        hardDrop();
        break;
      case 'KeyC':
      case 'ShiftLeft':
      case 'ShiftRight':
        hold();
        break;
      default:
        break;
    }
  });

  let lastFrame = performance.now();
  function frame(now) {
    lastFrame = now;

    if (g.state === 'playing' && g.piece) {
      if (!g.lockedAt) {
        if (now - g.lastFall >= GRAVITY_MS) {
          g.lastFall = now;
          fall();
        }
      } else if (now - g.lockedAt >= LOCK_DELAY_MS) {
        lock();
      }
    } else if (g.state === 'playing' && !g.piece) {
      spawn();
    }

    render();
    requestAnimationFrame(frame);
  }

  window.__mock = {
    get state() {
      return g.state;
    },
    get hold() {
      return g.hold;
    },
    get games() {
      return g.games;
    },
    get stats() {
      return { games: g.games, pieces: g.pieces, lines: g.lines, state: g.state };
    },
    ready: true,
  };

  updateStatus();
  render();
  requestAnimationFrame(frame);
})();
