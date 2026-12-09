import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COLS, ROWS, cellsFor, pieceId } from '../src/pieces.js';
import { analyse, findActivePiece, settledBoard } from '../src/state.js';

function blank() {
  return new Uint8Array(COLS * ROWS);
}

describe('findActivePiece', () => {
  it('finds the topmost exact match of the current piece', () => {
    const solid = blank();
    const shape = cellsFor('J', 0);
    const col = 3;
    // Simulated settled J-coloured blocks lower down would be a decoy.
    for (const [cx, cy] of shape) {
      solid[(10 + cy) * COLS + (col + cx)] = pieceId('J');
      solid[(18 + cy) * COLS + (col + cx)] = pieceId('J');
    }
    const found = findActivePiece(solid, COLS, ROWS, { name: 'J', rot: 0, col });
    assert.ok(found);
    assert.equal(found.y, 10);
  });

  it('returns null when the piece is not on the board', () => {
    const solid = blank();
    assert.equal(findActivePiece(solid, COLS, ROWS, { name: 'T', rot: 0, col: 0 }), null);
  });

  it('ignores cells of a different colour', () => {
    const solid = blank();
    const shape = cellsFor('T', 0);
    for (const [cx, cy] of shape) solid[(5 + cy) * COLS + (2 + cx)] = pieceId('S');
    assert.equal(findActivePiece(solid, COLS, ROWS, { name: 'T', rot: 0, col: 2 }), null);
  });
});

describe('settledBoard', () => {
  it('removes exactly the active cells', () => {
    const solid = blank();
    solid[0] = pieceId('I');
    solid[1] = pieceId('I');
    solid[COLS] = pieceId('T');
    const settled = settledBoard(solid, COLS, ROWS, [[0, 0], [COLS , 0]]);
    assert.equal(settled[0], 0);
    assert.equal(settled[COLS], 0);
    assert.equal(settled[1], pieceId('I'));
  });

  it('copies when there is no active piece', () => {
    const solid = blank();
    solid[5] = 3;
    const settled = settledBoard(solid, COLS, ROWS, null);
    assert.equal(settled[5], 3);
    assert.notEqual(settled, solid);
  });
});

describe('analyse', () => {
  it('combines ghost identification with the settled board', () => {
    const solid = blank();
    const ghost = blank();
    const shape = cellsFor('L', 2);
    for (const [cx, cy] of shape) ghost[(18 + cy) * COLS + (1 + cx)] = pieceId('L');

    const result = analyse({ solid, ghost, cols: COLS, rows: ROWS });
    assert.ok(result.piece);
    assert.equal(result.piece.name, 'L');
    assert.equal(result.piece.col, 1);
    assert.equal(result.counts.ghost, 4);
    assert.equal(result.active, null);
  });

  it('reports no piece when only a partial ghost is visible', () => {
    const solid = blank();
    const ghost = blank();
    ghost[19 * COLS] = pieceId('I');
    ghost[19 * COLS + 1] = pieceId('I');
    const result = analyse({ solid, ghost, cols: COLS, rows: ROWS });
    assert.equal(result.piece, null);
  });
});
