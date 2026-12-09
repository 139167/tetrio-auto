/**
 * Frame analysis: from a raw read of the playfield to (a) the piece that is
 * currently falling and (b) the board of settled blocks the AI should plan on.
 *
 * A frame contains two independent signals:
 *  - the ghost piece (translucent, drawn where the piece would land)
 *  - the active piece and settled blocks (opaque)
 *
 * The ghost gives us piece type, rotation and column for free — it is a vertical
 * projection of the active piece. Knowing that, the active piece is found in the
 * opaque grid as the topmost exact shape match at that column, and then removed
 * so the AI evaluates only the settled stack.
 */
import { ALL_PIECES, cellsFor, identify, pieceId, representativeRot, width } from './pieces.js';
import { cellsOf } from './vision.js';

/**
 * Noise-tolerant piece identification.
 *
 * The strict `identify()` needs exactly four clean ghost cells. Real clients draw
 * overlays (logos, watermarks, particles) that leak a few extra "ghost" pixels,
 * so this variant scores every possible (piece, rotation, column) against the
 * ghost grid and keeps the best fit: at least three of the four cells must match
 * and stray ghost cells are penalised.
 *
 * @param {Uint8Array} ghost
 * @param {number} cols
 * @param {number} rows
 * @returns {{name: string, rot: number, col: number, matched: number}|null}
 */
export function identifyFit(ghost, cols, rows) {
  const cells = cellsOf(ghost, cols, rows);
  if (cells.length < 3) return null;
  const total = cells.length;

  let best = null;
  for (const name of ALL_PIECES) {
    for (let rot = 0; rot < 4; rot += 1) {
      const shape = cellsFor(name, rot);
      const w = width(shape);
      for (let col = 0; col + w <= cols && col >= 0; col += 1) {
        for (let top = 0; top < rows; top += 1) {
          let matched = 0;
          const used = new Set();
          for (const [cx, cy] of shape) {
            const x = col + cx;
            const y = top + cy;
            if (x < 0 || x >= cols || y < 0 || y >= rows) continue;
            // The ghost is a silhouette: its colour says nothing about the
            // piece, only its shape does.
            if (ghost[y * cols + x]) {
              matched += 1;
              used.add(y * cols + x);
            }
          }
          if (matched < 3) continue;
          const extras = cells.filter(([x, y]) => !used.has(y * cols + x)).length;
          const score = matched - 0.5 * extras - 0.01 * total;
          if (!best || score > best.score) {
            best = { name, rot: representativeRot(name, rot), col, matched, extras, score };
          }
        }
      }
    }
  }
  if (!best || best.matched < 3) return null;
  return best;
}

/**
 * @param {Uint8Array} solid
 * @param {number} cols
 * @param {number} rows
 * @param {{name: string, rot: number, col: number}} piece
 * @returns {{y: number, cells: Array<[number, number]>}|null}
 */
export function findActivePiece(solid, cols, rows, piece) {
  const shape = cellsFor(piece.name, piece.rot);
  const id = pieceId(piece.name);
  for (let y = 0; y < rows; y += 1) {
    let ok = true;
    for (const [cx, cy] of shape) {
      const px = piece.col + cx;
      const py = y + cy;
      if (px < 0 || px >= cols || py >= rows || solid[py * cols + px] !== id) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return { y, cells: shape.map(([cx, cy]) => [piece.col + cx, y + cy]) };
    }
  }
  return null;
}

/**
 * @param {Uint8Array} solid
 * @param {number} cols
 * @param {number} rows
 * @param {Array<[number, number]>|null} activeCells
 */
export function settledBoard(solid, cols, rows, activeCells) {
  if (!activeCells || activeCells.length === 0) return Uint8Array.from(solid);
  const out = Uint8Array.from(solid);
  for (const [x, y] of activeCells) {
    const idx = y * cols + x;
    if (idx >= 0 && idx < out.length) out[idx] = 0;
  }
  return out;
}

/**
 * Analyse one frame.
 *
 * @param {object} p
 * @param {Uint8Array} p.solid
 * @param {Uint8Array} p.ghost
 * @param {number} p.cols
 * @param {number} p.rows
 * @returns {{
 *   piece: {name: string, rot: number, col: number}|null,
 *   active: {y: number, cells: Array<[number, number]>}|null,
 *   settled: Uint8Array,
 *   counts: {solid: number, ghost: number}
 * }}
 */
export function analyse({ solid, ghost, cols, rows }) {
  const ghostCells = cellsOf(ghost, cols, rows);
  const piece = identify(ghostCells) || identifyFit(ghost, cols, rows);
  const active = piece ? findActivePiece(solid, cols, rows, piece) : null;
  const settled = settledBoard(solid, cols, rows, active ? active.cells : null);

  return {
    piece,
    active,
    settled,
    counts: {
      solid: solid.reduce((n, v) => (v ? n + 1 : n), 0),
      ghost: ghostCells.length,
    },
  };
}
