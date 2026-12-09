/**
 * Tetromino geometry: spawn shapes, rotation states and shape identification.
 *
 * Coordinate system follows the board: x grows to the right, y grows downwards.
 * Every rotation state is normalised so that min(x) === 0 and min(y) === 0,
 * which makes "column" mean "x of the leftmost cell" everywhere in the code.
 */

export const COLS = 10;
export const ROWS = 20;

/** Piece ids used inside the board grid. 0 = empty, 8 = garbage. */
export const PIECE = Object.freeze({
  I: 1,
  J: 2,
  L: 3,
  O: 4,
  S: 5,
  T: 6,
  Z: 7,
});

export const GARBAGE = 8;

export const PIECE_NAMES = Object.freeze({
  1: 'I',
  2: 'J',
  3: 'L',
  4: 'O',
  5: 'S',
  6: 'T',
  7: 'Z',
  8: 'G',
});

export const ALL_PIECES = Object.freeze(['I', 'J', 'L', 'O', 'S', 'T', 'Z']);

/** Spawn states laid out inside a 4x4 SRS box. */
const SPAWN = {
  I: [[0, 1], [1, 1], [2, 1], [3, 1]],
  J: [[0, 0], [0, 1], [1, 1], [2, 1]],
  L: [[2, 0], [0, 1], [1, 1], [2, 1]],
  O: [[1, 0], [2, 0], [1, 1], [2, 1]],
  S: [[1, 0], [2, 0], [0, 1], [1, 1]],
  T: [[1, 0], [0, 1], [1, 1], [2, 1]],
  Z: [[0, 0], [1, 0], [1, 1], [2, 1]],
};

function normalise(cells) {
  const minX = Math.min(...cells.map((c) => c[0]));
  const minY = Math.min(...cells.map((c) => c[1]));
  return cells
    .map(([x, y]) => [x - minX, y - minY])
    .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/** Rotate clockwise inside the 4x4 box: (x, y) -> (3 - y, x). */
function rotateCW(cells) {
  return normalise(cells.map(([x, y]) => [3 - y, x]));
}

const ROTATIONS = {};
for (const name of ALL_PIECES) {
  const states = [normalise(SPAWN[name])];
  for (let i = 1; i < 4; i += 1) states.push(rotateCW(states[i - 1]));
  ROTATIONS[name] = states;
}

/** @returns {Array<Array<[number, number]>>} the four normalised rotation states */
export function rotations(name) {
  const states = ROTATIONS[name];
  if (!states) throw new Error(`unknown piece: ${name}`);
  return states;
}

export function cellsFor(name, rot) {
  return rotations(name)[((rot % 4) + 4) % 4];
}

export function width(cells) {
  return Math.max(...cells.map((c) => c[0])) + 1;
}

function key(cells) {
  return cells.map(([x, y]) => `${x},${y}`).join(';');
}

const SHAPE_INDEX = new Map();
const REPRESENTATIVE = {};
for (const name of ALL_PIECES) {
  REPRESENTATIVE[name] = [];
  rotations(name).forEach((state, rot) => {
    const shapeKey = key(state);
    // Keep the *first* rotation index for a shape: O and S/Z repeat shapes, and
    // the bot compares rotation indices for equality.
    if (!SHAPE_INDEX.has(shapeKey)) SHAPE_INDEX.set(shapeKey, { name, rot });
    REPRESENTATIVE[name][rot] = SHAPE_INDEX.get(shapeKey).rot;
  });
}

/**
 * Canonical rotation index for a shape: the lowest index with that same shape.
 * O maps everything to 0, S/Z collapse 2->0 and 3->1.
 */
export function representativeRot(name, rot) {
  const table = REPRESENTATIVE[name];
  if (!table) throw new Error(`unknown piece: ${name}`);
  return table[((rot % 4) + 4) % 4];
}

/**
 * Identify a piece + rotation from an arbitrary set of cells (e.g. the cells
 * read off a ghost piece in a screenshot).
 *
 * @param {Array<[number, number]>} cells
 * @returns {{name: string, rot: number, col: number, cells: Array<[number, number]>}|null}
 */
export function identify(cells) {
  if (!cells || cells.length !== 4) return null;
  const col = Math.min(...cells.map((c) => c[0]));
  const norm = normalise(cells);
  const hit = SHAPE_INDEX.get(key(norm));
  if (!hit) return null;
  return { name: hit.name, rot: hit.rot, col, cells: norm };
}

export function pieceId(name) {
  if (name === 'G' || name === 'GARBAGE' || name === 'garbage') return GARBAGE;
  const id = PIECE[name];
  if (!id) throw new Error(`unknown piece: ${name}`);
  return id;
}

export function pieceName(id) {
  return PIECE_NAMES[id] || '?';
}
