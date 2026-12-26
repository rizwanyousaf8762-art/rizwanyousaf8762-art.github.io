// Draws one finished frame. The preview and the export both use this, so they always match.
import { cameraAt, itemAt } from './plan.js';

const FONT = 'Poppins, system-ui, sans-serif';
export const HIGHLIGHT = '#ffd84a';

function wrap(ctx, words, maxWidth) {
  const space = ctx.measureText(' ').width, lines = [];
  let line = { items: [], width: 0 };
  for (const w of words) {
    const width = ctx.measureText(w.text).width;
    if (line.items.length && line.width + space + width > maxWidth) { lines.push(line); line = { items: [], width: 0 }; }
    const x = line.items.length ? line.width + space : 0;
    line.items.push({ w, x });
    line.width = x + width;
  }
  if (line.items.length) lines.push(line);
  return lines;
}

function outlined(ctx, text, x, y, color, size) {
  ctx.lineWidth = size * 0.2;
  ctx.strokeStyle = 'rgba(0,0,0,.9)';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

export function drawFrame(ctx, W, H, srcW, srcH, drawSource, t, project, s) {
  const cam = cameraAt(project.shots, t, s);
  const sw = srcW / cam.scale, sh = srcH / cam.scale;
  drawSource((srcW - sw) / 2 * (1 + cam.x), (srcH - sh) * 0.42, sw, sh);

  const portrait = H > W, unit = Math.min(H, W * 1.1);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.textBaseline = 'middle';

  const cap = s.captions && itemAt(project.captions, t);
  if (cap && cap.words.length) {
    const size = unit * 0.058 * s.captionSize;
    ctx.font = `700 ${size}px ${FONT}`;
    ctx.textAlign = 'left';
    const lines = wrap(ctx, cap.words, W * 0.86);
    let current = 0;
    cap.words.forEach((w, i) => { if (w.start <= t) current = i; });
    const bottom = H * (portrait ? 0.8 : 0.91);
    lines.forEach((line, i) => {
      const y = bottom - (lines.length - 1 - i) * size * 1.3 - size * 0.5, x0 = (W - line.width) / 2;
      for (const { w, x } of line.items)
        outlined(ctx, w.text, x0 + x, y, s.highlight && w === cap.words[current] ? HIGHLIGHT : '#fff', size);
    });
  }

  const imp = s.important && itemAt(project.important, t);
  if (imp && imp.text.trim()) {
    const text = imp.text.trim().toUpperCase();
    let size = unit * 0.115;
    ctx.font = `800 ${size}px ${FONT}`;
    const width = ctx.measureText(text).width, room = W * 0.8;
    if (width > room) { size *= room / width; ctx.font = `800 ${size}px ${FONT}`; }
    const enter = Math.min(1, (t - imp.start) / 0.22), leave = Math.min(1, (imp.end - t) / 0.18);
    ctx.textAlign = 'center';
    ctx.globalAlpha = Math.max(0, Math.min(enter, leave));
    ctx.translate(W / 2, H * (portrait ? 0.17 : 0.15));
    const grow = 0.8 + 0.2 * (1 - (1 - enter) ** 3);
    ctx.scale(grow, grow);
    const bw = Math.min(width, room) + size * 0.7, bh = size * 1.4;
    ctx.fillStyle = HIGHLIGHT;
    ctx.beginPath();
    ctx.roundRect(-bw / 2, -bh / 2, bw, bh, size * 0.18);
    ctx.fill();
    ctx.fillStyle = '#0a1020';
    ctx.fillText(text, 0, size * 0.06);
  }
  ctx.restore();
}
