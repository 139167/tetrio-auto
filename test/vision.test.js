import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPalette } from '../src/palette.js';
import { COLS, ROWS, cellsFor, pieceId } from '../src/pieces.js';
import { diffGrids, readFrameImage, renderFrame } from '../src/selfcheck.js';
import { classify, decodePng, readBoard } from '../src/vision.js';

const palette = buildPalette();

const blend = (color, alpha) =>
  color.map((c, i) => palette.background[i] + alpha * (c - palette.background[i]));

describe('classify', () => {
  it('recognises a solid block colour', () => {
    for (const [id, color] of Object.entries(palette.colors)) {
      const result = classify(color, palette.colors, palette.background);
      assert.equal(result.kind, 'solid', `id ${id}`);
      assert.equal(result.id, Number(id));
      assert.ok(result.alpha > 0.95, `alpha ${result.alpha}`);
    }
  });

  it('recognises a ghost piece at 25% alpha', () => {
    for (const [id, color] of Object.entries(palette.colors)) {
      const result = classify(blend(color, 0.25), palette.colors, palette.background);
      assert.equal(result.kind, 'ghost', `id ${id}`);
      assert.equal(result.id, Number(id));
      assert.ok(Math.abs(result.alpha - 0.25) < 0.05);
    }
  });

  it('treats the empty playfield as empty', () => {
    const result = classify(palette.background, palette.colors, palette.background);
    assert.equal(result.kind, 'empty');
    assert.equal(result.id, 0);
  });

  it('treats near-empty noise as empty', () => {
    const noisy = palette.background.map((c) => c + 4);
    assert.equal(classify(noisy, palette.colors, palette.background).kind, 'empty');
  });

  it('does not mistake dark grid lines for blocks', () => {
    assert.equal(classify([26, 26, 42], palette.colors, palette.background).kind, 'empty');
  });
});

describe('readBoard', () => {
  it('reads settled blocks and the ghost cell for cell', () => {
    const solid = [
      [0, 19, pieceId('I')],
      [1, 19, pieceId('I')],
      [4, 18, pieceId('T')],
      [9, 19, pieceId('G')],
    ];
    const shape = cellsFor('S', 1);
    const ghostRow = ROWS - 1 - Math.max(...shape.map(([, y]) => y));
    const ghost = shape.map(([x, y]) => [2 + x, ghostRow + y, pieceId('S')]);

    const board = readFrameImage(renderFrame({ solid, ghost }));

    assert.equal(board.counts.solid, solid.length);
    assert.equal(board.counts.ghost, ghost.length);
    assert.deepEqual(diffGrids(board.solid, gridOf(solid)), []);
    assert.deepEqual(diffGrids(board.ghost, gridOf(ghost)), []);
  });

  it('keeps empty cells at zero', () => {
    const board = readFrameImage(renderFrame({}));
    assert.equal(board.counts.solid, 0);
    assert.equal(board.counts.ghost, 0);
    assert.ok(board.solid.every((v) => v === 0));
  });

  it('survives a non-square crop', () => {
    const png = renderFrame({ solid: [[0, 19, pieceId('I')]] });
    const image = decodePng(png);
    const board = readBoard({
      image,
      rect: { x: 0, y: 0, width: image.width, height: image.height },
      cols: COLS,
      rows: ROWS,
      palette,
      thresholds: { sampleRatio: 0.3 },
    });
    assert.equal(board.solid[(ROWS - 1) * COLS], pieceId('I'));
  });
});

function gridOf(cells) {
  const grid = new Uint8Array(COLS * ROWS);
  for (const [x, y, id] of cells) grid[y * COLS + x] = id;
  return grid;
}
