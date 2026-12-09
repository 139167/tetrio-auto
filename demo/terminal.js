#!/usr/bin/env node
/**
 * Terminal demo: the bot's engine playing a few scenarios, live, in the console.
 *
 *   node demo/terminal.js                # run the reel
 *   node demo/terminal.js --scenario tspin --speed 6
 *   node demo/terminal.js --all --max 80 # every scenario, 80 pieces each
 *
 * No dependencies, no browser: this is the same planner the userscript uses
 * (demo/engine.js is generated from the userscript by scripts/build-demo.mjs).
 */
import process from 'node:process';
import {
  COLS,
  NAMES,
  ROWS,
  cellsFor,
  emptyBoard,
  place,
  placements,
} from './engine.js';

// --------------------------------------------------------------- arguments
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const SPEED = Math.max(1, Number(arg('speed', 8))); // pieces per second
const MAX_PIECES = Number(arg('max', 60));
const ONLY = arg('scenario', null);
const ALL = flag('all');

// ------------------------------------------------------------------ theme
const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const CYAN = '\x1b[36m';
const GREY = '\x1b[90m';

const COLOURS = {
  1: '\x1b[38;2;82;206;172m', // I
  2: '\x1b[38;2;102;82;206m', // J
  3: '\x1b[38;2;206;129;82m', // L
  4: '\x1b[38;2;206;197;82m', // O
  5: '\x1b[38;2;128;206;82m', // S
  6: '\x1b[38;2;195;82;206m', // T
  7: '\x1b[38;2;206;82;89m', // Z
  8: '\x1b[38;2;128;128;128m', // garbage
};

// -------------------------------------------------------------- scenarios
const SCENARIOS = [
  {
    key: 'empty',
    name: 'empty board',
    note: 'plain stacking: keeps the surface flat',
    setup() {},
  },
  {
    key: 'tspin',
    name: 'T-spin slot',
    note: 'a piece under an overhang — only reachable by rotating into it',
    firstPiece: 'T',
    setup(board) {
      fill(board, 17, '....#.....');
      fill(board, 19, '#####.####');
    },
  },
  {
    key: 'garbage',
    name: 'garbage + well',
    note: 'digging out of a garbage dump',
    setup(board) {
      for (let y = 15; y < ROWS; y += 1) {
        const hole = (y * 3) % 9;
        for (let x = 0; x < 9; x += 1) if (x !== hole) board[y * COLS + x] = 8;
      }
    },
  },
  {
    key: 'high',
    name: 'tall jagged stack',
    note: 'recovery: smoothing a bad surface without topping out',
    setup(board) {
      const heights = [6, 9, 4, 11, 8, 3, 10, 7, 5, 9];
      for (let x = 0; x < COLS; x += 1) {
        for (let y = ROWS - heights[x]; y < ROWS; y += 1) board[y * COLS + x] = 8;
      }
    },
  },
  {
    key: 'wells',
    name: 'three wells',
    note: 'I-piece management: vertical I in the wells',
    firstPiece: 'I',
    setup(board) {
      for (let y = 14; y < ROWS; y += 1) {
        for (let x = 0; x < COLS; x += 1) {
          if (x === 2 || x === 5 || x === 8) continue;
          board[y * COLS + x] = 8;
        }
      }
    },
  },
];

function fill(board, y, pattern) {
  for (let x = 0; x < COLS; x += 1) board[y * COLS + x] = pattern[x] === '#' ? 8 : 0;
}

// ------------------------------------------------------------------ game
const bagOf = () => {
  const bag = NAMES.slice();
  for (let i = bag.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [bag[i], bag[j]] = [bag[j], bag[i]];
  }
  return bag;
};

const stats = (board) => {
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

function choose(board, name, hold) {
  const best = placements(board, name)[0];
  if (!best) return null;
  if (hold && hold !== name) {
    const alt = placements(board, hold)[0];
    if (alt && alt.score > best.score + 12) return { ...alt, name: hold, swap: true };
  }
  return { ...best, name, swap: false };
}

// ------------------------------------------------------------------ render
const cell = (id, ghost) => {
  if (id) return `${COLOURS[id] || GREY}██${RESET}`;
  if (ghost) return `${DIM}${COLOURS[ghost]}░░${RESET}`;
  return `${GREY}  ${RESET}`;
};

function render(state) {
  const { board, ghost, queue, hold, pieces, lines, spins, topouts, plan, scenario } = state;
  const m = stats(board);
  const ghostCells = new Set();
  if (ghost) {
    for (const [cx, cy] of ghost.cells) {
      const x = ghost.col + cx;
      const y = ghost.row + cy;
      if (y >= 0 && y < ROWS) ghostCells.add(y * COLS + x);
    }
  }

  const linesOut = [];
  linesOut.push(`${BOLD}${CYAN}TETR.IO BOT${RESET} ${DIM}engine demo${RESET}  ${DIM}scenario:${RESET} ${BOLD}${scenario.name}${RESET}`);
  linesOut.push(`${DIM}${scenario.note}${RESET}`);
  linesOut.push('');

  const left = [];
  left.push(`${DIM}┌${'─'.repeat(COLS * 2)}┐${RESET}`);
  for (let y = 0; y < ROWS; y += 1) {
    let row = '';
    for (let x = 0; x < COLS; x += 1) {
      const id = board[y * COLS + x];
      row += id ? cell(id) : cell(0, ghostCells.has(y * COLS + x) ? NAMES.indexOf(plan?.name ?? '') + 1 : 0);
    }
    left.push(`${DIM}│${RESET}${row}${DIM}│${RESET}`);
  }
  left.push(`${DIM}└${'─'.repeat(COLS * 2)}┘${RESET}`);

  const right = [];
  right.push(`${DIM}stats${RESET}`);
  right.push(`  pieces      ${BOLD}${pieces}${RESET}`);
  right.push(`  lines       ${BOLD}${lines}${RESET}`);
  right.push(`  lines/piece ${BOLD}${(lines / Math.max(1, pieces)).toFixed(2)}${RESET}`);
  right.push(`  spins       ${BOLD}${spins}${RESET}`);
  right.push(`  stack       ${BOLD}${m.height}${RESET}   holes ${BOLD}${m.holes}${RESET}`);
  right.push(`  top-outs    ${BOLD}${topouts}${RESET}`);
  right.push('');
  right.push(`${DIM}hold${RESET}        ${BOLD}${hold || '–'}${RESET}`);
  right.push(`${DIM}next${RESET}        ${queue.slice(0, 5).join(' ')}`);
  right.push('');
  right.push(`${DIM}last decision${RESET}`);
  right.push(
    plan
      ? `  ${BOLD}${plan.name}${RESET}${plan.spin ? ` ${CYAN}T-SPIN${RESET}` : ''} → rot ${plan.rot}, col ${plan.col}${plan.cleared ? `, clears ${plan.cleared}` : ''}`
      : '  —',
  );

  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    linesOut.push(`${(left[i] || '').padEnd(0)} ${(right[i] || '')}`);
  }
  return linesOut.join('\n');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clearScreen = () => process.stdout.write('\x1b[H\x1b[2J');

// -------------------------------------------------------------------- run
async function play(scenario, maxPieces) {
  let board = emptyBoard();
  scenario.setup(board);
  let queue = [];
  let hold = null;
  let pieces = 0;
  let lines = 0;
  let spins = 0;
  let topouts = 0;
  let plan = null;

  clearScreen();
  while (pieces < maxPieces) {
    while (queue.length < 7) queue.push(...bagOf());
    if (pieces === 0 && scenario.firstPiece) queue.unshift(scenario.firstPiece);
    const name = queue.shift();
    const chosen = choose(board, name, hold);

    if (!chosen) {
      topouts += 1;
      board = emptyBoard();
      scenario.setup(board);
      hold = null;
      queue = [];
      plan = null;
      continue;
    }

    let playing = name;
    if (chosen.swap) {
      playing = hold;
      hold = name;
    }

    plan = {
      name: playing,
      rot: chosen.rot,
      col: chosen.col,
      cleared: chosen.cleared,
      spin: chosen.spin,
    };
    const ghost = { cells: cellsFor(playing, chosen.rot), col: chosen.col, row: chosen.row };

    // show the decision for a moment, then commit
    process.stdout.write(`\x1b[H`);
    process.stdout.write(`\x1b[J`);
    process.stdout.write(`${render({ board, ghost, queue, hold, pieces, lines, spins, topouts, plan, scenario })}\n`);

    await sleep(1000 / SPEED);

    const result = place(board, cellsFor(playing, chosen.rot), chosen.col, chosen.row, NAMES.indexOf(playing) + 1);
    board = result.board;
    lines += result.cleared;
    if (chosen.spin) spins += 1;
    pieces += 1;
  }

  const m = stats(board);
  return { pieces, lines, spins, topouts, height: m.height, holes: m.holes };
}

async function main() {
  const chosen = ONLY
    ? SCENARIOS.filter((s) => s.key === ONLY)
    : ALL
      ? SCENARIOS
      : SCENARIOS;

  if (ONLY && chosen.length === 0) {
    console.error(`unknown scenario "${ONLY}" — available: ${SCENARIOS.map((s) => s.key).join(', ')}`);
    process.exit(1);
  }

  const summary = [];
  for (const scenario of chosen) {
    const result = await play(scenario, MAX_PIECES);
    summary.push({ scenario: scenario.name, ...result });
  }

  clearScreen();
  console.log(`${BOLD}${CYAN}summary${RESET}\n`);
  const head = `scenario`.padEnd(20) + 'pieces'.padStart(7) + 'lines'.padStart(7) + 'l/p'.padStart(8) + 'spins'.padStart(7) + 'stack'.padStart(7) + 'holes'.padStart(7) + 'tops'.padStart(6);
  console.log(`${DIM}${head}${RESET}`);
  for (const s of summary) {
    const line =
      s.scenario.padEnd(20) +
      String(s.pieces).padStart(7) +
      String(s.lines).padStart(7) +
      (s.lines / Math.max(1, s.pieces)).toFixed(2).padStart(8) +
      String(s.spins).padStart(7) +
      String(s.height).padStart(7) +
      String(s.holes).padStart(7) +
      String(s.topouts).padStart(6);
    console.log(line);
  }
  console.log('');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
