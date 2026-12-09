/* Demo app: runs the bot's real engine on a simulated board.
 * Loaded after the engine block, which exposes COLS, ROWS, emptyBoard, place,
 * cellsFor, placements and NAMES as script-scope bindings. */
(() => {
  'use strict';

  const PALETTE = {
    1: '#52ceac', // I  (measured from the live client)
    2: '#6652ce', // J
    3: '#ce8152', // L
    4: '#cec552', // O
    5: '#80ce52', // S
    6: '#c352ce', // T
    7: '#ce5259', // Z
    8: '#808080', // garbage
  };
  const CELL = 30;
  const canvas = document.getElementById('board');
  const ctx = canvas.getContext('2d');
  const $ = (id) => document.getElementById(id);

  let board = emptyBoard();
  let queue = [];
  let bag = [];
  let hold = null;
  let pieces = 0;
  let lines = 0;
  let spins = 0;
  let topouts = 0;
  let pending = null; // { name, rot, col, row, cells, spin }
  let flash = null;
  let running = true;
  let speed = 10;
  let scenario = 'empty';
  let timer = 0;

  // ------------------------------------------------------------ scenarios
  const SCENARIOS = {
    empty: { label: 'empty board', setup() {} },
    tspin: {
      label: 'T-spin slot',
      setup() {
        fillRow(17, '....#.....');
        fillRow(19, '#####.####');
      },
    },
    garbage: {
      label: 'garbage + well',
      setup() {
        for (let y = 16; y < 20; y += 1) {
          const hole = (y * 3) % 9;
          for (let x = 0; x < 9; x += 1) if (x !== hole) board[y * COLS + x] = 8;
        }
      },
    },
    high: {
      label: 'tall jagged stack',
      setup() {
        const heights = [6, 9, 4, 11, 8, 3, 10, 7, 5, 9];
        for (let x = 0; x < COLS; x += 1) {
          for (let y = ROWS - heights[x]; y < ROWS; y += 1) board[y * COLS + x] = 8;
        }
      },
    },
    wells: {
      label: 'three wells',
      setup() {
        for (let y = 15; y < 20; y += 1) {
          for (let x = 0; x < COLS; x += 1) {
            if (x === 2 || x === 5 || x === 8) continue;
            board[y * COLS + x] = 8;
          }
        }
      },
    },
  };

  function fillRow(y, pattern) {
    for (let x = 0; x < COLS; x += 1) board[y * COLS + x] = pattern[x] === '#' ? 8 : 0;
  }

  // ---------------------------------------------------------------- pieces
  const bagOf = () => {
    const b = NAMES.slice();
    for (let i = b.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [b[i], b[j]] = [b[j], b[i]];
    }
    return b;
  };

  const draw = () => {
    ctx.fillStyle = '#101018';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.strokeStyle = '#1a1a2a';
    ctx.lineWidth = 1;
    for (let c = 1; c < COLS; c += 1) {
      ctx.beginPath();
      ctx.moveTo(c * CELL + 0.5, 0);
      ctx.lineTo(c * CELL + 0.5, canvas.height);
      ctx.stroke();
    }
    for (let r = 1; r < ROWS; r += 1) {
      ctx.beginPath();
      ctx.moveTo(0, r * CELL + 0.5);
      ctx.lineTo(canvas.width, r * CELL + 0.5);
      ctx.stroke();
    }

    for (let y = 0; y < ROWS; y += 1) {
      for (let x = 0; x < COLS; x += 1) {
        const id = board[y * COLS + x];
        if (id) {
          ctx.fillStyle = PALETTE[id] || '#888';
          ctx.fillRect(x * CELL, y * CELL, CELL, CELL);
          ctx.fillStyle = 'rgba(255,255,255,0.14)';
          ctx.fillRect(x * CELL, y * CELL, CELL, 3);
          ctx.fillStyle = 'rgba(0,0,0,0.22)';
          ctx.fillRect(x * CELL, y * CELL + CELL - 3, CELL, 3);
        }
      }
    }

    if (flash) {
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.fillRect(0, flash * CELL, canvas.width, CELL);
    }

    if (pending) {
      const id = NAMES.indexOf(pending.name) + 1;
      for (const [cx, cy] of pending.cells) {
        const x = (pending.col + cx) * CELL;
        const y = (pending.row + cy) * CELL;
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 4, y + 4, CELL - 8, CELL - 8);
        ctx.globalAlpha = 0.18;
        ctx.fillStyle = PALETTE[id] || '#888';
        ctx.fillRect(x, y, CELL, CELL);
        ctx.globalAlpha = 1;
      }
    }
  };

  // ----------------------------------------------------------------- loop
  const applyPending = () => {
    if (!pending) return;
    const id = NAMES.indexOf(pending.name) + 1;
    const result = place(board, pending.cells, pending.col, pending.row, id);
    const cleared = result.cleared;
    board = result.board;
    if (cleared > 0) {
      lines += cleared;
      flash = pending.row;
      setTimeout(() => {
        flash = null;
        draw();
      }, 140);
    }
    if (pending.spin) spins += 1;
    pieces += 1;
    pending = null;
  };

  const plan = () => {
    while (queue.length < 7) queue.push(...bagOf());
    const name = queue.shift();

    let best = placements(board, name)[0];
    let swap = false;
    if (hold && hold !== name) {
      const alt = placements(board, hold)[0];
      if (alt && best && alt.score > best.score + 12) {
        best = alt;
        swap = true;
      }
    }

    if (!best) {
      topouts += 1;
      applyScenario(scenario);
      return;
    }

    let playing = name;
    if (swap) {
      playing = hold;
      hold = name;
    }

    pending = {
      name: playing,
      rot: best.rot,
      col: best.col,
      row: best.row,
      cells: cellsFor(playing, best.rot),
      spin: best.spin,
    };

    $('plan').textContent = `${playing}${best.spin ? ' T-SPIN' : ''} → rotation ${best.rot}, column ${best.col}${best.cleared ? `, clears ${best.cleared}` : ''}`;
    updateStats();
    draw();
  };

  const stats = () => {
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

  function updateStats() {
    const m = stats();
    $('s-pieces').textContent = String(pieces);
    $('s-lines').textContent = String(lines);
    $('s-lpp').textContent = (lines / Math.max(1, pieces)).toFixed(2);
    $('s-spins').textContent = String(spins);
    $('s-stack').textContent = `${m.height} / ${m.holes}`;
    $('s-topouts').textContent = String(topouts);
  }

  const loop = () => {
    if (!running) return;
    applyPending();
    plan();
    timer = setTimeout(loop, 1000 / speed);
  };

  const restart = () => {
    clearTimeout(timer);
    pending = null;
    flash = null;
    draw();
    timer = setTimeout(loop, 50);
  };

  const applyScenario = (key) => {
    scenario = key;
    board = emptyBoard();
    queue = [];
    bag = [];
    hold = null;
    pieces = 0;
    lines = 0;
    spins = 0;
    topouts = 0;
    pending = null;
    SCENARIOS[key].setup();
    for (const [k, s] of Object.entries(SCENARIOS)) {
      document.querySelector(`[data-scenario="${k}"]`).classList.toggle('on', k === key);
    }
    updateStats();
    draw();
  };

  // ------------------------------------------------------------------- UI
  const grid = $('scenarios');
  for (const [key, scenarioDef] of Object.entries(SCENARIOS)) {
    const button = document.createElement('button');
    button.textContent = scenarioDef.label;
    button.dataset.scenario = key;
    button.addEventListener('click', () => {
      applyScenario(key);
      restart();
    });
    grid.appendChild(button);
  }

  $('play').addEventListener('click', () => {
    running = !running;
    $('play').textContent = running ? 'pause' : 'play';
    $('play').classList.toggle('on', !running);
    if (running) restart();
    else clearTimeout(timer);
  });

  $('step').addEventListener('click', () => {
    if (running) {
      running = false;
      $('play').textContent = 'play';
    }
    clearTimeout(timer);
    applyPending();
    plan();
    draw();
  });

  $('reset').addEventListener('click', () => {
    applyScenario(scenario);
    restart();
  });

  $('speed').addEventListener('input', (e) => {
    speed = Number(e.target.value);
    $('speed-label').textContent = String(speed);
  });

  applyScenario('empty');
  restart();
})();
