import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chooseAction, emptyBoard, placements, place, dropY } from '../src/ai.js';
import {
  ALL_PIECES,
  COLS,
  ROWS,
  cellsFor,
  identify,
  pieceId,
  representativeRot,
  rotations,
  width,
} from '../src/pieces.js';

describe('pieces', () => {
  it('has four rotation states per piece', () => {
    for (const name of ALL_PIECES) assert.equal(rotations(name).length, 4);
  });

  it('collapses symmetric shapes onto one representative rotation', () => {
    for (let rot = 0; rot < 4; rot += 1) assert.equal(representativeRot('O', rot), 0);
    assert.equal(representativeRot('S', 2), 0);
    assert.equal(representativeRot('S', 3), 1);
    assert.equal(representativeRot('Z', 2), 0);
    // I and S are 180-degree symmetric, so two states collapse onto one shape.
    assert.equal(representativeRot('I', 2), 0);
    assert.equal(representativeRot('T', 3), 3);
  });

  it('identifies every piece and rotation from its cells', () => {
    for (const name of ALL_PIECES) {
      for (let rot = 0; rot < 4; rot += 1) {
        const cells = cellsFor(name, rot);
        const moved = cells.map(([x, y]) => [x + 3, y + 2]);
        const found = identify(moved);
        assert.ok(found, `identify(${name}/${rot})`);
        assert.equal(found.name, name);
        assert.equal(found.rot, representativeRot(name, rot));
        assert.equal(found.col, 3);
      }
    }
  });

  it('rejects non-tetromino cell sets', () => {
    assert.equal(identify([[0, 0], [1, 0], [2, 0]]), null);
    assert.equal(identify([[0, 0], [1, 1], [2, 2], [3, 3]]), null);
  });
});

describe('placement search', () => {
  it('only produces legal placements', () => {
    const board = emptyBoard();
    for (let x = 0; x < COLS; x += 1) {
      for (let y = ROWS - 3; y < ROWS; y += 1) board[y * COLS + x] = 8;
    }
    for (const name of ALL_PIECES) {
      const options = placements(board, name);
      assert.ok(options.length > 0, `no placements for ${name}`);
      for (const option of options) {
        assert.ok(option.col >= 0 && option.col + width(cellsFor(name, option.rot)) <= COLS);
        assert.ok(option.row >= 0 && option.row < ROWS);
      }
    }
  });

  it('drops a piece onto the floor of an empty board', () => {
    const board = emptyBoard();
    const y = dropY(board, COLS, ROWS, cellsFor('O', 0), 0);
    assert.equal(y, ROWS - 2);
  });

  it('clears full rows and drops the rest down', () => {
    const board = emptyBoard();
    for (let x = 1; x < COLS; x += 1) board[(ROWS - 1) * COLS + x] = 5;
    const result = place(board, COLS, ROWS, cellsFor('O', 0), 0, ROWS - 2, pieceId('O'));
    assert.equal(result.cleared, 1);
    // The O piece covered (0, ROWS-1) and (1, ROWS-1) and two cells above; after
    // clearing the bottom row only the O's top row survives, at the bottom.
    const filled = result.board.reduce((n, v) => (v ? n + 1 : n), 0);
    assert.equal(filled, 2);
  });

  it('prefers the placement that clears a line', () => {
    const board = emptyBoard();
    for (let x = 0; x < COLS - 1; x += 1) board[(ROWS - 1) * COLS + x] = 3;
    // I piece horizontal can finish the row at the bottom.
    const options = placements(board, 'I');
    const best = options[0];
    assert.equal(best.cleared, 1);
    assert.ok(best.col + width(cellsFor('I', best.rot)) <= COLS);
  });

  it('never returns a placement outside the board', () => {
    const board = emptyBoard();
    for (let i = 0; i < 40; i += 1) board[(ROWS - 1 - (i % 4)) * COLS + (i % COLS)] = 8;
    for (const name of ALL_PIECES) {
      const choice = chooseAction(board, name, null);
      assert.ok(choice);
      assert.ok(choice.col >= 0 && choice.col < COLS);
      assert.ok(choice.rot >= 0 && choice.rot < 4);
    }
  });
});
