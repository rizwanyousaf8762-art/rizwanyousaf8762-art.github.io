// Draws one finished frame. The preview and the export both use this, so they always match.
import { cameraAt, itemAt } from './plan.js';

const WEIGHT = { Poppins: 800, Montserrat: 800, Anton: 400, 'Bebas Neue': 400 };
export const FONTS = Object.keys(WEIGHT);
export const fontOf = (family, size) => `${WEIGHT[family]} ${size}px "${family}", system-ui, sans-serif`;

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

export function drawFrame(ctx, W, H, srcW, srcH, drawSource, t, project, s) {
  const cam = s.camera ? cameraAt(project.shots, t) : { scale: 1, x: 0 };
  const sw = srcW / cam.scale, sh = srcH / cam.scale;
  drawSource((srcW - sw) / 2 * (1 + cam.x), (srcH - sh) * 0.42, sw, sh);

  const unit = Math.min(H, W * 1.1);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.textBaseline = 'middle';

  const cap = s.captions && itemAt(project.captions, t);
  if (cap && cap.words.length) {
    const size = unit * 0.058 * s.captionSize;
    ctx.font = fontOf(s.captionFont, size);
    ctx.textAlign = 'left';
    const lines = wrap(ctx, s.captionCaps ? cap.words.map(w => ({ ...w, text: w.text.toUpperCase() })) : cap.words, W * 0.86);
    let current = 0;
    cap.words.forEach((w, i) => { if (w.start <= t) current = i; });
    const lead = size * 1.3, block = lines.length * lead;
    const top = Math.min(H - block - size * 0.2, Math.max(size * 0.2, H * s.captionY - block / 2));
    if (s.captionBack === 'box') {
      const bw = Math.max(...lines.map(l => l.width)) + size * 0.9;
      ctx.fillStyle = 'rgba(0,0,0,.72)';
      ctx.beginPath();
      ctx.roundRect((W - bw) / 2, top - size * 0.12, bw, block + size * 0.24, size * 0.25);
      ctx.fill();
    }
    let n = 0;
    lines.forEach((line, i) => {
      const y = top + (i + 0.5) * lead, x0 = (W - line.width) / 2;
      for (const { w, x } of line.items) {
        if (s.captionBack === 'outline') {
          ctx.lineWidth = size * 0.2;
          ctx.strokeStyle = 'rgba(0,0,0,.9)';
          ctx.strokeText(w.text, x0 + x, y);
        }
        ctx.fillStyle = s.highlight && n++ === current ? s.highlightColor : s.captionColor;
        ctx.fillText(w.text, x0 + x, y);
      }
    });
  }

  const imp = s.important && itemAt(project.important, t);
  if (imp && imp.text.trim()) {
    const text = s.importantCaps ? imp.text.trim().toUpperCase() : imp.text.trim();
    let size = unit * 0.115 * s.importantSize;
    ctx.font = fontOf(s.importantFont, size);
    const width = ctx.measureText(text).width, room = W * 0.8;
    if (width > room) { size *= room / width; ctx.font = fontOf(s.importantFont, size); }
    const enter = Math.min(1, (t - imp.start) / 0.22), leave = Math.min(1, (imp.end - t) / 0.18);
    ctx.textAlign = 'center';
    ctx.globalAlpha = Math.max(0, Math.min(enter, leave));
    ctx.translate(W / 2, Math.min(H - size * 0.8, Math.max(size * 0.8, H * s.importantY)));
    const grow = 0.8 + 0.2 * (1 - (1 - enter) ** 3);
    ctx.scale(grow, grow);
    const bw = Math.min(width, room) + size * 0.7, bh = size * 1.4;
    ctx.fillStyle = s.importantBack;
    ctx.beginPath();
    ctx.roundRect(-bw / 2, -bh / 2, bw, bh, size * 0.18);
    ctx.fill();
    ctx.fillStyle = s.importantColor;
    ctx.fillText(text, 0, size * 0.06);
  }
  ctx.restore();
}
