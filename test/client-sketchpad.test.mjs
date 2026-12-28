import test from 'node:test';
import assert from 'node:assert/strict';
import { SKETCH_COLORS, Sketchpad } from '../public/sketchpad.js';

function fixture(options) {
  const marks = [], changes = [];
  const ctx = {
    frames: 0,
    clearRect() { marks.length = 0; },
    fillRect(x, y, w, h) {
      if (this.fillStyle === '#ffffff' && !x && !y && w === canvas.width && h === canvas.height) this.frames++;
    },
    beginPath() {},
    moveTo(x, y) { this.from = [x, y]; },
    quadraticCurveTo(cx, cy, x, y) { this.to = [x, y]; },
    lineTo(x, y) { this.to = [x, y]; },
    stroke() { marks.push({ from: this.from, to: this.to, color: this.strokeStyle }); },
    arc(x, y, radius) { this.dot = [x, y, radius]; },
    fill() {
      const color = this.globalCompositeOperation === 'destination-out' ? '#ffffff' : this.fillStyle;
      marks.push({ dot: this.dot, color });
    },
  };
  const canvas = Object.assign(new EventTarget(), {
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 480, height: 300 }),
    setPointerCapture(id) { this.captured = id; },
  });
  const pad = new Sketchpad(canvas, { onChange: state => changes.push(state), ...options });
  function pointer(type, clientX, clientY, pointerId = 1, button = 0) {
    canvas.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX, clientY, button }));
  }
  function tap(x, y) {
    pointer('pointerdown', x, y);
    pointer('pointerup', x, y);
  }
  return { pad, canvas, ctx, marks, changes, pointer, tap };
}

test('scaled pen strokes follow the captured pointer through release and preserve single taps', () => {
  const { canvas, pointer, tap, marks, ctx } = fixture();
  const frames = ctx.frames;
  pointer('pointerdown', 10, 20, 2, 2);
  pointer('pointerdown', 40, 50);
  assert.equal(canvas.captured, 1);
  pointer('pointermove', 250, 120);
  assert.deepEqual(marks.at(-1).from, [60, 60]);
  assert.equal(marks.at(-1).color, SKETCH_COLORS.ink);
  pointer('pointerup', 20, 20, 2);
  pointer('pointerup', 500, 290);
  assert.deepEqual(marks.at(-1).to, [960, 540]);
  tap(60, 25);
  assert.deepEqual(marks.at(-1).dot, [100, 10, 2.5]);
  assert.equal(ctx.frames, frames);
});

test('captured drags outside the canvas leave no edge marks and lost capture releases the pen', () => {
  const { pointer, tap, marks } = fixture();
  pointer('pointerdown', 50, 70, 2);
  const drawing = [...marks];
  pointer('pointermove', 500, 100, 2);
  pointer('pointermove', 510, 200, 2);
  pointer('lostpointercapture', 0, 0, 2);
  assert.deepEqual(marks, drawing);
  tap(100, 120);
  assert.deepEqual(marks.at(-1).dot, [180, 200, 2.5]);
});

test('undo restores a cleared page and photo background, then steps back through every change in order', () => {
  const { pad, tap, marks, changes, ctx } = fixture();
  ctx.drawImage = (...args) => { ctx.drawnImage = args; };
  assert.equal(pad.isEmpty, true);
  assert.equal(pad.canUndo, false);
  tap(50, 70);
  assert.equal(changes.at(-1).empty, false);
  assert.equal(changes.at(-1).hasInk, true);
  assert.equal(changes.at(-1).canUndo, true);
  pad.setImage({ width: 400, height: 300 });
  assert.equal(pad.hasImage, true);
  assert.ok(ctx.drawnImage);
  pad.setColor(SKETCH_COLORS.green);
  tap(80, 90);
  const drawing = [...marks];
  pad.clear();
  assert.equal(marks.length, 0);
  assert.equal(pad.hasImage, false);
  assert.equal(changes.at(-1).empty, true);
  assert.equal(changes.at(-1).canUndo, true);
  pad.clear();
  pad.undo();
  assert.deepEqual(marks, drawing);
  assert.equal(pad.hasImage, true);
  pad.undo();
  assert.deepEqual(marks, [drawing[0]]);
  pad.undo();
  assert.equal(pad.hasImage, false);
  assert.deepEqual(marks, [drawing[0]]);
  pad.undo();
  assert.equal(pad.isEmpty, true);
  assert.equal(pad.canUndo, false);
});

test('an eraser dab can be undone and selecting a color resumes pen input after cancellation', () => {
  const { pad, pointer, tap, marks, changes } = fixture({ width: 480, height: 300 });
  pointer('pointerdown', 30, 40);
  pointer('pointercancel', 0, 0);
  pad.setTool('eraser');
  assert.equal(changes.at(-1).tool, 'eraser');
  tap(30, 40);
  assert.deepEqual(marks.at(-1), { dot: [20, 20, 13], color: '#ffffff' });
  pad.undo();
  assert.equal(marks.at(-1).color, SKETCH_COLORS.ink);
  pad.setColor(SKETCH_COLORS.terracotta);
  assert.equal(changes.at(-1).tool, 'pen');
  assert.equal(changes.at(-1).color, SKETCH_COLORS.terracotta);
  tap(40, 50);
  assert.equal(marks.at(-1).color, SKETCH_COLORS.terracotta);
});

test('clearing or undoing the last stroke switches the eraser back to a usable pen', () => {
  const { pad, tap, marks, changes } = fixture();
  tap(30, 40);
  for (const action of ['clear', 'undo']) {
    pad.setTool('eraser');
    pad[action]();
    assert.equal(changes.at(-1).empty, true);
    assert.equal(changes.at(-1).tool, 'pen');
    tap(50, 70);
    assert.equal(marks.at(-1).color, SKETCH_COLORS.ink);
  }
});

test('capture refreshes opaque frames until stopped, ended or destroyed', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { canvas, pad, ctx, pointer, tap, marks, changes } = fixture();
  assert.throws(() => pad.startStream(), /capture/);
  canvas.captureStream = fps => {
    const track = Object.assign(new EventTarget(), { readyState: 'live', stop() { this.readyState = 'ended'; } });
    return { fps, getTracks: () => [track] };
  };
  function expectNoRedraw() {
    const frames = ctx.frames;
    t.mock.timers.tick(2000);
    assert.equal(ctx.frames, frames);
  }
  const initial = ctx.frames;
  const stream = pad.startStream();
  assert.equal(stream.fps, 4);
  assert.ok(ctx.frames > initial);
  const first = ctx.frames;
  t.mock.timers.tick(1000);
  assert.ok(ctx.frames > first);
  pointer('pointerdown', 20, 30, 2);
  pad.stopStream();
  assert.equal(stream.getTracks()[0].readyState, 'ended');
  tap(50, 70);
  assert.deepEqual(marks.at(-1).dot, [80, 100, 2.5]);
  pad.clear();
  expectNoRedraw();

  const [ended] = pad.startStream().getTracks();
  ended.requestFrame = t.mock.fn();
  const notifications = changes.length;
  expectNoRedraw();
  assert.equal(ended.requestFrame.mock.callCount(), 2);
  assert.equal(changes.length, notifications);
  ended.dispatchEvent(new Event('ended'));
  expectNoRedraw();
  assert.equal(ended.requestFrame.mock.callCount(), 2);

  const custom = pad.startStream(8);
  assert.equal(custom.fps, 8);
  custom.getTracks()[0].stop();
  expectNoRedraw();

  const [active] = pad.startStream().getTracks();
  pad.destroy();
  assert.equal(active.readyState, 'ended');
  tap(30, 40);
  assert.equal(pad.isEmpty, true);
  expectNoRedraw();
});
