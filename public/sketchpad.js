export const SKETCH_COLORS = Object.freeze({
  ink: '#28362f',
  green: '#2f6b4f',
  terracotta: '#b55239',
});

const POINTER_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'];

function drawStroke(ctx, { points, color, eraser }, paper, from = 0, tail = true) {
  ctx.strokeStyle = ctx.fillStyle = eraser ? paper : color;
  ctx.lineWidth = eraser ? 26 : 5;
  const start = points[from];
  ctx.beginPath();
  if (points.length === 1) {
    ctx.arc(start.x, start.y, ctx.lineWidth / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  // Curve between segment midpoints with each sampled point as the control, so corners never overshoot.
  const mid = i => ({ x: (points[i - 1].x + points[i].x) / 2, y: (points[i - 1].y + points[i].y) / 2 });
  const first = from ? mid(from) : start;
  ctx.moveTo(first.x, first.y);
  for (let i = from + 1; i < points.length; i++) {
    const to = mid(i);
    ctx.quadraticCurveTo(points[i - 1].x, points[i - 1].y, to.x, to.y);
  }
  if (tail) ctx.lineTo(points.at(-1).x, points.at(-1).y);
  ctx.stroke();
}

function drawBackdrop(ctx, width, height, image) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  if (image) {
    const iw = image.naturalWidth || image.width || width;
    const ih = image.naturalHeight || image.height || height;
    const scale = Math.min(width / iw, height / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.drawImage?.(image, (width - dw) / 2, (height - dh) / 2, dw, dh);
    return;
  }
  ctx.fillStyle = '#dfe6df';
  for (let y = 16; y < height; y += 32) {
    for (let x = 16; x < width; x += 32) ctx.fillRect(x - 1, y - 1, 2, 2);
  }
}

export class Sketchpad {
  tool = 'pen';
  color = SKETCH_COLORS.ink;
  #strokes = [];
  #history = [];
  #image = null;
  #pointerId = null;
  #canvas;
  #ctx;
  #paper;
  #onChange;
  #touchAction;
  #stream;
  #heartbeat;

  constructor(canvas, { onChange = () => {}, width = 960, height = 600 } = {}) {
    this.#canvas = canvas;
    this.#onChange = onChange;
    canvas.width = width;
    canvas.height = height;
    this.#ctx = canvas.getContext('2d');
    this.#ctx.lineCap = this.#ctx.lineJoin = 'round';
    this.#touchAction = canvas.style?.touchAction;
    if (canvas.style) canvas.style.touchAction = 'none';
    for (const type of POINTER_EVENTS) canvas.addEventListener(type, this.#pointer);
    this.redraw();
  }

  get hasInk() { return this.#strokes.length > 0; }
  get hasImage() { return this.#image !== null; }
  get isEmpty() { return !this.hasInk && !this.hasImage; }
  get canUndo() { return this.#history.length > 0; }

  #remember() {
    this.#history.push({ strokes: [...this.#strokes], image: this.#image });
  }

  resize(width, height) {
    if (this.#canvas.width === width && this.#canvas.height === height) return;
    this.#canvas.width = width;
    this.#canvas.height = height;
    this.#ctx.lineCap = this.#ctx.lineJoin = 'round'; // resizing resets the context
    this.redraw();
  }

  #notify() {
    this.#onChange({
      empty: this.isEmpty,
      hasInk: this.hasInk,
      hasImage: this.hasImage,
      canUndo: this.canUndo,
      tool: this.tool,
      color: this.color,
    });
  }

  setColor(hex) {
    this.color = hex;
    this.setTool('pen');
  }

  setTool(tool) {
    this.tool = tool;
    this.#notify();
  }

  setImage(image) {
    if (!image) return;
    this.#pointerId = null;
    this.#remember();
    this.#image = image;
    this.redraw();
    this.#notify();
  }

  #pointer = event => {
    const { pointerId, type } = event;
    const canvas = this.#canvas;
    if (type === 'pointerdown') {
      if (event.button > 0 || this.#pointerId !== null) return;
      const eraser = this.tool === 'eraser';
      if (eraser && !this.hasInk) return;
      canvas.setPointerCapture?.(pointerId);
      this.#pointerId = pointerId;
      this.#remember();
      this.#strokes.push({ color: this.color, eraser, points: [] });
    } else if (pointerId !== this.#pointerId) return;

    if (type === 'pointercancel' || type === 'lostpointercapture') {
      this.#pointerId = null;
      this.redraw();
      return;
    }
    if (type === 'pointerup') this.#pointerId = null;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const stroke = this.#strokes.at(-1);
    const { points } = stroke;
    const drawn = points.length;
    // Browsers merge fast movement into one event; the merged samples keep quick curves round.
    const merged = type === 'pointermove' ? event.getCoalescedEvents?.() ?? [] : [];
    for (const { clientX, clientY } of merged.length ? merged : [event]) {
      if (type === 'pointermove' && (clientX < rect.left || clientX > rect.left + rect.width ||
        clientY < rect.top || clientY > rect.top + rect.height)) continue;
      const x = Math.max(0, Math.min(canvas.width, (clientX - rect.left) * canvas.width / rect.width));
      const y = Math.max(0, Math.min(canvas.height, (clientY - rect.top) * canvas.height / rect.height));
      const last = points.at(-1);
      if (last?.x !== x || last.y !== y) points.push({ x, y });
    }
    const ended = type === 'pointerup' && points.length > 1;
    if (points.length === drawn && !ended) return;
    drawStroke(this.#ctx, stroke, this.#paper, Math.max(0, Math.min(drawn - 1, points.length - 2)), ended);
    if (type === 'pointerdown') this.#notify();
  };

  undo() {
    if (!this.canUndo) return;
    this.#pointerId = null;
    ({ strokes: this.#strokes, image: this.#image } = this.#history.pop());
    if (!this.hasInk && this.tool === 'eraser') this.tool = 'pen';
    this.redraw();
    this.#notify();
  }

  clear() {
    if (this.isEmpty) return;
    this.#pointerId = null;
    this.#remember();
    this.#strokes = [];
    this.#image = null;
    if (this.tool === 'eraser') this.tool = 'pen';
    this.redraw();
    this.#notify();
  }

  redraw() {
    const { width, height } = this.#canvas;
    const ctx = this.#ctx;
    ctx.clearRect(0, 0, width, height);
    drawBackdrop(ctx, width, height, this.#image);
    // Erasing paints this snapshot of the bare page, so eraser moves never replay strokes.
    this.#paper = ctx.createPattern?.(this.#canvas, 'no-repeat') ?? '#ffffff';
    for (const stroke of this.#strokes) drawStroke(ctx, stroke, this.#paper);
  }

  startStream(fps = 4) {
    if (typeof this.#canvas.captureStream !== 'function') {
      throw new Error('This browser does not support canvas video capture.');
    }
    this.stopStream();
    this.#stream = this.#canvas.captureStream(fps);
    const [track] = this.#stream.getTracks();
    track.addEventListener('ended', this.stopStream);
    this.redraw();
    this.#heartbeat = setInterval(() => {
      if (track.readyState === 'ended') this.stopStream();
      else if (typeof track.requestFrame === 'function') track.requestFrame();
      else this.redraw();
    }, 1000);
    return this.#stream;
  }

  stopStream = () => {
    this.#pointerId = null;
    if (!this.#stream) return;
    clearInterval(this.#heartbeat);
    for (const track of this.#stream.getTracks()) {
      track.removeEventListener('ended', this.stopStream);
      if (track.readyState !== 'ended') track.stop();
    }
    this.#stream = null;
  };

  destroy() {
    this.stopStream();
    for (const type of POINTER_EVENTS) this.#canvas.removeEventListener(type, this.#pointer);
    if (this.#canvas.style) this.#canvas.style.touchAction = this.#touchAction;
  }
}
