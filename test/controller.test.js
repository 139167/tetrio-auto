import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Input, planActions, rotationDelta, DEFAULT_KEYS } from '../src/controller.js';

describe('rotationDelta', () => {
  it('takes the shortest path', () => {
    assert.deepEqual(rotationDelta(0, 1), { dir: 'cw', steps: 1 });
    assert.deepEqual(rotationDelta(0, 3), { dir: 'ccw', steps: 1 });
    assert.deepEqual(rotationDelta(2, 0), { dir: 'cw', steps: 2 });
    assert.deepEqual(rotationDelta(3, 0), { dir: 'cw', steps: 1 });
    assert.deepEqual(rotationDelta(0, 0), { dir: 'cw', steps: 0 });
  });

  it('is symmetric: cw from a to b equals ccw from b to a', () => {
    for (let a = 0; a < 4; a += 1) {
      for (let b = 0; b < 4; b += 1) {
        const forward = rotationDelta(a, b);
        const backward = rotationDelta(b, a);
        assert.equal(forward.steps, backward.steps);
      }
    }
  });
});

describe('planActions', () => {
  it('rotates before moving', () => {
    const actions = planActions({ fromRot: 0, fromCol: 3, toRot: 1, toCol: 7 });
    assert.deepEqual(actions, [
      { type: 'rotate', dir: 'cw', steps: 1 },
      { type: 'move', dx: 4 },
    ]);
  });

  it('emits nothing when already in place', () => {
    assert.deepEqual(planActions({ fromRot: 2, fromCol: 4, toRot: 2, toCol: 4 }), []);
  });

  it('caps the number of columns per tick', () => {
    const actions = planActions({ fromRot: 0, fromCol: 0, toRot: 0, toCol: 9, maxMoves: 4 });
    assert.deepEqual(actions, [{ type: 'move', dx: 4 }]);
  });

  it('moves left with a negative delta', () => {
    assert.deepEqual(planActions({ fromRot: 0, fromCol: 8, toRot: 0, toCol: 2 }), [
      { type: 'move', dx: -6 },
    ]);
  });
});

function fakePage() {
  const events = [];
  return {
    events,
    keyboard: {
      down: async (key) => events.push(`down:${key}`),
      up: async (key) => events.push(`up:${key}`),
      press: async (key) => events.push(`press:${key}`),
    },
  };
}

describe('Input', () => {
  it('taps one key per column and respects the configured keys', async () => {
    const page = fakePage();
    const input = new Input(page, { timing: { tapMs: 0, gapMs: 0 } });
    await input.move(-3);
    const downs = page.events.filter((e) => e.startsWith('down:'));
    assert.equal(downs.length, 3);
    assert.ok(downs.every((e) => e === `down:${DEFAULT_KEYS.left}`));
    assert.equal(page.events.length, 6); // down+up per tap
  });

  it('uses a single held key in DAS mode', async () => {
    const page = fakePage();
    const input = new Input(page, { timing: { tapMs: 0, gapMs: 0, dasMs: 0, arrMs: 0 } });
    await input.move(6, { mode: 'das' });
    assert.deepEqual(page.events, [`down:${DEFAULT_KEYS.right}`, `up:${DEFAULT_KEYS.right}`]);
  });

  it('sends hard drop as a press', async () => {
    const page = fakePage();
    const input = new Input(page, { timing: { tapMs: 0, gapMs: 0 } });
    await input.hardDrop();
    assert.deepEqual(page.events, [`press:${DEFAULT_KEYS.hardDrop}`]);
  });

  it('counts what it sent', async () => {
    const page = fakePage();
    const input = new Input(page, { timing: { tapMs: 0, gapMs: 0 } });
    await input.move(2);
    await input.rotate('cw', 1);
    assert.equal(input.sent, 3); // 2 taps + 1 rotation
  });
});
