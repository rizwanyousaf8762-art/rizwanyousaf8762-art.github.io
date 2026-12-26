import {
  ALL_FORMATS, AudioBufferSink, BlobSource, BufferTarget, Conversion, ConversionCanceledError,
  Input, Mp4OutputFormat, Output, Quality, StreamTarget, getFirstEncodableVideoCodec,
} from './vendor/mediabunny.min.mjs';
import {
  MOVES, applyPattern, buildCaptions, buildImportant, buildShots, cleanWords, fmtExact, fmtTime,
  itemAt, parseTime, planCamera, setCaptionText, setCaptionTime,
} from './plan.js';
import { FONTS, drawFrame, fontOf } from './render.js';

const $ = id => document.getElementById(id);
const defaults = portrait => ({
  camera: true, pattern: 'both', strength: 0.18,
  captions: true, captionFont: 'Poppins', captionSize: 1, captionY: portrait ? 0.76 : 0.87, captionWords: 6,
  captionColor: '#ffffff', captionBack: 'outline', captionCaps: false, highlight: true, highlightColor: '#ffd84a',
  important: true, importantFont: 'Poppins', importantSize: 1, importantY: portrait ? 0.17 : 0.15,
  importantColor: '#0a1020', importantBack: '#ffd84a', importantCaps: true,
});
const RATE = 16000;

const video = document.createElement('video');
video.playsInline = true;
video.preload = 'auto';

let file = null, info = null, project = null, settings = null;
let videoUrl = null, cancelJob = null, exporting = false;

class Cancelled extends Error {}

/* ---------- messages and progress ---------- */

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000);
}

function openJob(title, onCancel) {
  $('jobTitle').textContent = title;
  $('jobNote').textContent = '';
  $('jobBar').value = 0;
  cancelJob = onCancel;
  if (!$('job').open) $('job').showModal();
}
const closeJob = () => { cancelJob = null; $('job').close(); };
$('jobCancel').onclick = () => cancelJob?.();
$('job').oncancel = e => { e.preventDefault(); cancelJob?.(); };

function remaining(startedAt, progress) {
  const spent = (performance.now() - startedAt) / 1000;
  return progress > 0.02 && spent > 4 ? `, about ${fmtTime(spent / progress - spent)} left` : '';
}

/* ---------- opening a video ---------- */

const openInput = () => new Input({ source: new BlobSource(file), formats: ALL_FORMATS });

async function readInfo() {
  const input = openInput();
  try {
    if (!await input.canRead()) throw new Error('This file is not a video this website can open. Use an MP4, MOV, MKV or WebM file.');
    const v = await input.getPrimaryVideoTrack();
    if (!v) throw new Error('This file has no video in it.');
    if (!await v.canDecode()) throw new Error('This browser cannot read this video format. Save it as MP4 (H.264) and try again.');
    return {
      width: await v.getDisplayWidth(), height: await v.getDisplayHeight(),
      duration: await input.computeDuration(), hasAudio: !!await input.getPrimaryAudioTrack(),
    };
  } finally { input.dispose(); }
}

// Whole soundtrack as 16 kHz mono, averaging samples down. Works chunk by chunk to keep memory low.
async function readAudio(isCancelled, onProgress) {
  const input = openInput();
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!await track.canDecode()) throw new Error('This browser cannot read the sound in this video. Save it as MP4 with AAC sound and try again.');
    const length = Math.ceil(info.duration * RATE);
    const sum = new Float32Array(length), count = new Uint16Array(length);
    for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
      if (isCancelled()) throw new Cancelled();
      const step = RATE / buffer.sampleRate, base = timestamp * RATE;
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < data.length; i++) {
          const at = Math.floor(base + i * step);
          if (at >= 0 && at < length) { sum[at] += data[i]; count[at]++; }
        }
      }
      onProgress(timestamp / info.duration);
    }
    for (let i = 0; i < length; i++) sum[i] = count[i] ? sum[i] / count[i] : (i ? sum[i - 1] * 0.99 : 0);
    return sum;
  } finally { input.dispose(); }
}

function transcribe(audio, model, setWorker) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('whisper-worker.js', import.meta.url), { type: 'module' });
    setWorker(worker, reject);
    const words = [];
    let started = 0;
    const finish = (fn, value) => { worker.terminate(); fn(value); };
    worker.onmessage = ({ data }) => {
      if (data.type === 'model') {
        $('jobBar').value = data.progress;
        $('jobNote').textContent = `Downloading the speech model: ${Math.round(data.progress * 100)}%. This happens only the first time.`;
        started = performance.now();
      } else if (data.type === 'words') {
        words.push(...data.words);
        started ||= performance.now();
        $('jobBar').value = data.progress;
        $('jobNote').textContent = `Listening to the speech: ${Math.round(data.progress * 100)}%${remaining(started, data.progress)}`;
      } else if (data.type === 'done') finish(resolve, words);
      else finish(reject, new Error(`Captions could not be made: ${data.message}`));
    };
    worker.onerror = () => finish(reject, new Error('The speech model could not load. Check your internet connection and try again.'));
    $('jobBar').removeAttribute('value');
    $('jobNote').textContent = 'Loading the speech model…';
    worker.postMessage({ audio, model }, [audio.buffer]);
  });
}

const draftKey = () => `zoom-in-2:${file.name}:${file.size}`;
const saveDraft = () => {
  try { localStorage.setItem(draftKey(), JSON.stringify({ project, settings })); } catch { /* storage full: editing still works */ }
};
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(draftKey())); } catch { return null; }
}

async function openVideo(chosen) {
  if (!chosen) return;
  file = chosen;
  $('toast').hidden = true;
  $('startError').hidden = true;
  let cancelled = false, worker, rejectWork;
  openJob('Editing your video', () => { cancelled = true; worker?.terminate(); rejectWork?.(new Cancelled()); });
  try {
    if (!('VideoEncoder' in window)) throw new Error('This browser is too old for video editing. Please use the latest Chrome or Edge.');
    info = await readInfo();
    const draft = loadDraft();
    if (draft) {
      ({ project, settings } = draft);
    } else {
      let words = [];
      if (info.hasAudio) {
        const audio = await readAudio(() => cancelled, p => {
          $('jobBar').value = p;
          $('jobNote').textContent = 'Reading the sound…';
        });
        const model = document.querySelector('[name=model]:checked').value;
        words = cleanWords(await transcribe(audio, model, (w, reject) => { worker = w; rejectWork = reject; }));
      }
      if (cancelled) throw new Cancelled();
      project = { captions: buildCaptions(words), important: buildImportant(words), shots: buildShots(words, info.duration) };
      settings = defaults(info.height > info.width);
      applyPattern(project.shots, settings.pattern);
      planCamera(project.shots, settings.strength);
      saveDraft();
    }
    await showEditor();
    toast(draft ? 'Your earlier edits for this video are back.'
      : project.captions.length ? 'Your video is edited. Press Play to check it.'
      : 'No English speech was found, so only the camera moves were added.');
  } catch (e) {
    if (!(e instanceof Cancelled)) {
      console.error(e);
      $('startError').textContent = e.message;
      $('startError').hidden = false;
    }
  } finally {
    closeJob();
    $('file').value = '';
  }
}

$('file').onchange = e => openVideo(e.target.files[0]);
const drop = $('drop');
addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
addEventListener('dragleave', () => drop.classList.remove('over'));
addEventListener('drop', e => {
  e.preventDefault();
  drop.classList.remove('over');
  if (!$('start').hidden && !$('job').open) openVideo(e.dataTransfer.files[0]);
});

/* ---------- editor ---------- */

const view = $('view'), viewCtx = view.getContext('2d', { alpha: false });

async function showEditor() {
  await loadFonts();
  const k = Math.min(1, 1280 / Math.max(info.width, info.height));
  view.width = Math.round(info.width * k);
  view.height = Math.round(info.height * k);
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  video.src = videoUrl = URL.createObjectURL(file);
  $('fileName').textContent = file.name;
  $('seek').max = info.duration;
  $('start').hidden = true;
  for (const id of ['editor', 'export', 'newVideo', 'undo']) $(id).hidden = false;
  opened = new WeakSet();
  past = [];
  now = snapshot();
  $('undo').disabled = true;
  refresh();
}

function paint() {
  if (!project || $('editor').hidden || exporting) return;
  const t = video.currentTime;
  if (video.readyState >= 2) {
    drawFrame(viewCtx, view.width, view.height, video.videoWidth, video.videoHeight,
      (x, y, w, h) => viewCtx.drawImage(video, x, y, w, h, 0, 0, view.width, view.height), t, project, settings);
  }
  if (document.activeElement !== $('seek') || !video.paused) $('seek').value = t;
  $('clock').textContent = `${fmtTime(t)} / ${fmtTime(info.duration)}`;
  markCurrent(t);
}
(function loop() { paint(); requestAnimationFrame(loop); })();

// Outline the row that is on screen now, in whichever tab is open.
let marked = null;
function markCurrent(t) {
  const kind = tabs.find(x => x.getAttribute('aria-selected') === 'true').dataset.tab;
  const item = itemAt(listOf(kind), t), row = (item && rows.get(item)) || null;
  if (row === marked) return;
  marked?.classList.remove('now');
  marked = row;
  row?.classList.add('now');
  // Follow playback, but never scroll away from something being edited.
  if (row && !video.paused && !row.parentElement.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
}

$('play').onclick = () => { if (video.paused) video.play().catch(() => toast('This video cannot be previewed in this browser.')); else video.pause(); };
video.onplay = video.onpause = () => { $('play').textContent = video.paused ? 'Play' : 'Pause'; };
$('seek').oninput = e => { video.currentTime = +e.target.value; };
addEventListener('keydown', e => {
  if (e.code !== 'Space' || $('editor').hidden || document.querySelector('dialog[open]') || e.target.matches('input:not(#seek),button,select')) return;
  e.preventDefault();
  $('play').click();
});

function drawStrip() {
  if (!project) return;
  const c = $('strip'), ctx = c.getContext('2d');
  c.width = c.clientWidth * devicePixelRatio;
  c.height = c.clientHeight * devicePixelRatio;
  const x = t => t / info.duration * c.width, h = c.height;
  const bars = (list, color, top, tall, gap) => {
    ctx.fillStyle = color;
    for (const i of list) ctx.fillRect(x(i.start), top * h, Math.max(1, x(i.end) - x(i.start) - gap), tall * h);
  };
  if (settings.camera) bars(project.shots.filter(i => i.move !== 'still'), '#1e8fff', 0.12, 0.2, devicePixelRatio);
  if (settings.captions) bars(project.captions.filter(i => i.words.length), '#8fa3cc', 0.4, 0.2, 0);
  if (settings.important) bars(project.important.filter(i => i.text.trim()), '#ffd84a', 0.68, 0.2, 0);
}
addEventListener('resize', drawStrip);

/* ---------- changes, saving and undo ---------- */

let past = [], now = '', saveTimer;
const snapshot = () => JSON.stringify({ project, settings });

function commit() {
  clearTimeout(saveTimer);
  const next = snapshot();
  if (next === now) return;
  past.push(now);
  if (past.length > 40) past.shift();
  now = next;
  $('undo').disabled = false;
  saveDraft();
}

function changed() {
  planCamera(project.shots, settings.strength);
  drawStrip();
  // Typing or dragging a slider counts as one step.
  clearTimeout(saveTimer);
  saveTimer = setTimeout(commit, 400);
}

function undo() {
  commit();
  if (!past.length) return;
  now = past.pop();
  ({ project, settings } = JSON.parse(now));
  $('undo').disabled = !past.length;
  saveDraft();
  loadFonts();
  refresh();
}
$('undo').onclick = undo;
addEventListener('keydown', e => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !$('editor').hidden &&
      !document.querySelector('dialog[open]') && !e.target.matches('input[type=text]')) {
    e.preventDefault();
    undo();
  }
});

const loadFonts = () => Promise.allSettled([settings.captionFont, settings.importantFont].map(f => document.fonts.load(fontOf(f, 40))));

function showSettings() {
  for (const el of document.querySelectorAll('[data-s]')) {
    if (el.type === 'checkbox') el.checked = settings[el.dataset.s];
    else el.value = settings[el.dataset.s];
  }
}

function refresh() {
  showSettings();
  rows.clear();
  marked = null;
  for (const kind of ['shots', 'captions', 'important']) list(kind);
  drawStrip();
}

for (const el of document.querySelectorAll('select[data-font]')) el.replaceChildren(...FONTS.map(f => new Option(f, f)));

for (const el of document.querySelectorAll('[data-s]')) {
  const key = el.dataset.s;
  el.oninput = () => {
    settings[key] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? +el.value : el.value;
    if (key.endsWith('Font')) loadFonts();
    if (key === 'strength') { for (const s of project.shots) delete s.strength; list('shots'); }
    if (key === 'pattern') { applyPattern(project.shots, el.value); list('shots'); }
    if (key === 'captionWords') {
      project.captions = buildCaptions(project.captions.flatMap(c => c.words), settings.captionWords);
      list('captions');
    }
    changed();
  };
}

/* ---------- lists: camera, captions, important text ---------- */

const tabs = [...document.querySelectorAll('[data-tab]')];
for (const tab of tabs) tab.onclick = () => {
  for (const t of tabs) {
    t.setAttribute('aria-selected', t === tab);
    $(`tab-${t.dataset.tab}`).hidden = t !== tab;
  }
};

const rows = new Map();
let opened = new WeakSet();
const listOf = kind => project[kind];

function make(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

const EMPTY = { captions: 'No speech was found in this video.', important: 'No important text yet.' };
const captionText = cap => cap.words.map(w => w.text).join(' ');

function list(kind) {
  const items = listOf(kind);
  $(`list-${kind}`).replaceChildren(...items.length ? items.map(i => makeRow(kind, i)) : [make('p', { className: 'hint', textContent: EMPTY[kind] })]);
  marked = null;
}

function makeRow(kind, item) {
  const at = fmtTime(item.start);
  const more = make('div', { className: 'more' });
  const toggle = make('button', { className: 'small', textContent: 'Edit' });
  toggle.setAttribute('aria-label', `Edit item at ${at}`);
  const show = () => {
    const open = opened.has(item);
    toggle.setAttribute('aria-expanded', open);
    more.hidden = !open;
    if (open) more.replaceChildren(...details(kind, item));
  };
  toggle.onclick = () => { if (opened.has(item)) opened.delete(item); else opened.add(item); show(); };
  const go = make('button', { className: 'at', textContent: at, onclick: () => { video.currentTime = item.start + 0.01; } });
  go.setAttribute('aria-label', `Go to ${at}`);

  let main;
  if (kind === 'shots') {
    main = make('select', {}, ...Object.entries(MOVES).map(([v, t]) => new Option(t, v)));
    main.value = item.move;
    main.oninput = () => { item.move = main.value; changed(); };
    main.setAttribute('aria-label', `Camera move at ${at}`);
  } else {
    main = make('input', { type: 'text', value: kind === 'captions' ? captionText(item) : item.text });
    main.oninput = () => { if (kind === 'captions') setCaptionText(item, main.value); else item.text = main.value; changed(); };
    main.setAttribute('aria-label', `Text at ${at}`);
  }
  const row = make('div', { className: 'item' }, make('div', { className: 'line' }, go, main, toggle), more);
  rows.set(item, row);
  show();
  return row;
}

function details(kind, item) {
  const parts = [timeField(kind, item, 'start')];
  if (kind !== 'shots' || item !== project.shots.at(-1)) parts.push(timeField(kind, item, 'end'));
  if (kind === 'shots') {
    const range = make('input', { type: 'range', min: 0.05, max: 0.8, step: 0.01, value: item.strength ?? settings.strength });
    range.oninput = () => { item.strength = +range.value; changed(); };
    parts.push(make('label', { className: 'row' }, make('span', { textContent: 'Strength' }), range));
  }
  if (kind !== 'shots' || project.shots.length > 1)
    parts.push(make('button', { className: 'small danger', textContent: kind === 'shots' ? 'Delete this move' : 'Delete', onclick: () => remove(kind, item) }));
  return parts;
}

function timeField(kind, item, edge) {
  const input = make('input', { type: 'text', value: fmtExact(item[edge]), inputMode: 'decimal' });
  const fixed = kind === 'shots' && edge === 'start' && item === project.shots[0];
  const set = t => {
    if (t === null) toast('Write the time like 1:05.5');
    else if (!moveEdge(kind, item, edge, t)) toast('That time runs into the item before or after it, so it was moved as far as possible.');
    list(kind);
    changed();
  };
  input.onchange = () => set(parseTime(input.value));
  const use = make('button', { className: 'small', textContent: 'Use current time', onclick: () => set(video.currentTime) });
  input.disabled = use.disabled = fixed;
  return make('div', { className: 'row' }, make('label', {}, make('span', { textContent: edge === 'start' ? 'Start' : 'End' }), input), use);
}

// Change a start or end time inside the room its neighbours leave. Returns false when it had to be limited.
function moveEdge(kind, item, edge, t) {
  const items = listOf(kind), i = items.indexOf(item), prev = items[i - 1], next = items[i + 1];
  const shots = kind === 'shots', min = shots ? 0.5 : 0.2;
  const low = edge === 'start' ? (prev ? (shots ? prev.start + min : prev.end) : 0) : item.start + min;
  const high = edge === 'start' ? item.end - min : next ? (shots ? next.end - min : next.start) : info.duration;
  const to = Math.max(low, Math.min(high, t));
  if (kind === 'captions') setCaptionTime(item, edge === 'start' ? to : item.start, edge === 'end' ? to : item.end);
  else item[edge] = to;
  // Camera moves always touch, so the neighbour gives or takes the time.
  if (shots && edge === 'start' && prev) prev.end = to;
  if (shots && edge === 'end' && next) next.start = to;
  return Math.abs(to - t) < 0.06;
}

function remove(kind, item) {
  const items = listOf(kind), i = items.indexOf(item);
  if (kind === 'shots') {
    if (i) items[i - 1].end = item.end; else items[1].start = 0;
  }
  items.splice(i, 1);
  list(kind);
  changed();
}

function insert(kind, item) {
  const items = listOf(kind);
  items.push(item);
  items.sort((a, b) => a.start - b.start);
  opened.add(item);
  list(kind);
  changed();
  const row = rows.get(item);
  row.scrollIntoView({ block: 'nearest' });
  const field = row.querySelector('select, input');
  field.focus();
  field.select?.();
}

$('add-shots').onclick = () => {
  video.pause();
  const t = video.currentTime, shot = itemAt(project.shots, t) ?? project.shots.at(-1);
  if (t - shot.start < 0.5 || shot.end - t < 0.5) return toast('A camera move already starts or ends here. Go at least half a second away from it.');
  const item = { ...shot, start: t };
  shot.end = t;
  insert('shots', item);
};

for (const kind of ['captions', 'important']) $(`add-${kind}`).onclick = () => {
  video.pause();
  const start = video.currentTime, items = listOf(kind);
  if (itemAt(items, start)) return toast('There is already text at this time. Edit it below, or go to another time.');
  const next = items.find(i => i.start > start), end = Math.min(start + 2.4, next ? next.start : info.duration);
  if (end - start < 0.5) return toast('There is not enough room here. Go a little earlier.');
  const item = { start, end };
  if (kind === 'captions') { item.words = []; setCaptionText(item, 'Your text'); } else item.text = 'Your text';
  insert(kind, item);
};

$('newVideo').onclick = () => {
  video.pause();
  for (const id of ['editor', 'export', 'newVideo', 'undo']) $(id).hidden = true;
  $('fileName').textContent = '';
  $('start').hidden = false;
};

/* ---------- export ---------- */

const even = n => Math.max(2, Math.round(n / 2) * 2);

$('export').onclick = () => {
  video.pause();
  const short = Math.min(info.width, info.height);
  const sizes = [...new Set([short, 1080, 720].filter(s => s <= short))];
  $('quality').replaceChildren(...sizes.map(s => new Option(s === short ? `Original (${info.width} × ${info.height})` : `${s}p${s === 720 ? ' (faster)' : ''}`, s)));
  if (sizes.includes(1080)) $('quality').value = 1080;
  $('exportBox').returnValue = '';
  $('exportBox').showModal();
};
// Runs from the click itself: the browser only opens its save window straight after a click.
$('exportGo').onclick = () => runExport(+$('quality').value / Math.min(info.width, info.height));

async function runExport(scale) {
  const name = `${file.name.replace(/\.[^.]+$/, '')}-zoom-in.mp4`;
  let handle = null;
  if (window.showSaveFilePicker) {
    try {
      handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }

  let conversion, writable, lock, cancelled = false;
  openJob('Exporting your video', () => { cancelled = true; conversion?.cancel(); });
  $('jobNote').textContent = 'Getting ready…';
  exporting = true;
  const input = openInput();
  try {
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
    const width = even(info.width * scale), height = even(info.height * scale);
    const codec = await getFirstEncodableVideoCodec(['avc', 'hevc', 'vp9', 'av1'], { width, height });
    if (!codec) throw new Error('This browser cannot save video at this size. Try a smaller size, or use Chrome.');
    // With a chosen file the video is written straight to disk, so length is not limited by memory.
    writable = handle && await handle.createWritable();
    const target = writable ? new StreamTarget(writable, { chunked: true }) : new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat(), target });
    const canvas = new OffscreenCanvas(width, height), ctx = canvas.getContext('2d', { alpha: false });
    const primary = await input.getPrimaryVideoTrack();
    conversion = await Conversion.init({
      input, output, showWarnings: false,
      video: track => track.id !== primary.id ? { discard: true } : {
        codec, quality: new Quality('high'), forceTranscode: true, allowTransformationMetadata: false,
        processedWidth: width, processedHeight: height,
        process: sample => {
          drawFrame(ctx, width, height, info.width, info.height,
            (x, y, w, h) => sample.draw(ctx, x, y, w, h, 0, 0, width, height), sample.timestamp, project, settings);
          return canvas;
        },
      },
    });
    if (cancelled) throw new Cancelled();
    if (!conversion.isValid) throw new Error('This video cannot be exported in this browser. Try the latest Chrome.');
    const lostSound = info.hasAudio && !conversion.utilizedTracks.some(t => t.type === 'audio');
    if (lostSound) throw new Error('The sound of this video cannot be saved in this browser. Try the latest Chrome.');
    const started = performance.now();
    conversion.onProgress = p => {
      $('jobBar').value = p;
      $('jobNote').textContent = `${Math.round(p * 100)}% done${remaining(started, p)}. Keep this tab open.`;
    };
    await conversion.execute();
    if (!writable) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([target.buffer], { type: 'video/mp4' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    toast(`Your edited video is saved as ${handle?.name ?? name}.`);
  } catch (e) {
    await writable?.abort().catch(() => {});
    if (cancelled || e instanceof ConversionCanceledError) toast('Export cancelled.');
    else { console.error(e); toast(`Export failed: ${e.message}`); }
  } finally {
    input.dispose();
    lock?.release();
    exporting = false;
    closeJob();
  }
}

addEventListener('beforeunload', e => { if (exporting) e.preventDefault(); });
