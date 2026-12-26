import {
  ALL_FORMATS, AudioBufferSink, BlobSource, BufferTarget, Conversion, ConversionCanceledError,
  Input, Mp4OutputFormat, Output, Quality, StreamTarget, getFirstEncodableVideoCodec,
} from './vendor/mediabunny.min.mjs';
import { buildCaptions, buildImportant, buildShots, cleanWords, fmtTime, itemAt, setCaptionText } from './plan.js';
import { drawFrame } from './render.js';

const $ = id => document.getElementById(id);
const DEFAULTS = { zoom: true, pan: true, strength: 0.18, captions: true, highlight: true, captionSize: 1, important: true };
const RATE = 16000;

const video = document.createElement('video');
video.playsInline = true;
video.preload = 'auto';

let file = null, info = null, project = null, settings = { ...DEFAULTS };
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

const draftKey = () => `zoom-in:${file.name}:${file.size}`;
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
      settings = { ...DEFAULTS };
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
  await Promise.allSettled([document.fonts.load('700 40px Poppins'), document.fonts.load('800 40px Poppins')]);
  const k = Math.min(1, 1280 / Math.max(info.width, info.height));
  view.width = Math.round(info.width * k);
  view.height = Math.round(info.height * k);
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  video.src = videoUrl = URL.createObjectURL(file);
  $('fileName').textContent = file.name;
  $('seek').max = info.duration;
  for (const el of document.querySelectorAll('[data-s]')) {
    if (el.type === 'checkbox') el.checked = settings[el.dataset.s];
    else el.value = settings[el.dataset.s];
  }
  $('start').hidden = true;
  for (const id of ['editor', 'export', 'newVideo']) $(id).hidden = false;
  listCaptions();
  listImportant();
  drawStrip();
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

let marked = null;
function markCurrent(t) {
  const cap = itemAt(project.captions, t), row = cap && rows.get(cap);
  if (row === marked) return;
  marked?.classList.remove('now');
  marked = row || null;
  row?.classList.add('now');
  // Follow playback, but never scroll away from a line being typed in.
  if (row && !video.paused && !$('tab-captions').hidden && !$('captionList').contains(document.activeElement))
    row.scrollIntoView({ block: 'nearest' });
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
  if (settings.zoom || settings.pan) bars(project.shots, '#1e8fff', 0.12, 0.2, devicePixelRatio);
  if (settings.captions) bars(project.captions.filter(i => i.words.length), '#8fa3cc', 0.4, 0.2, 0);
  if (settings.important) bars(project.important.filter(i => i.text.trim()), '#ffd84a', 0.68, 0.2, 0);
}
addEventListener('resize', drawStrip);

const changed = () => { drawStrip(); saveDraft(); };

for (const el of document.querySelectorAll('[data-s]')) {
  el.oninput = () => { settings[el.dataset.s] = el.type === 'checkbox' ? el.checked : +el.value; changed(); };
}

const tabs = [...document.querySelectorAll('[data-tab]')];
for (const tab of tabs) tab.onclick = () => {
  for (const t of tabs) {
    t.setAttribute('aria-selected', t === tab);
    $(`tab-${t.dataset.tab}`).hidden = t !== tab;
  }
};

const rows = new Map();
function makeRow(item, text, onText) {
  const row = document.createElement('div');
  row.className = 'item';
  const at = document.createElement('button');
  at.className = 'at';
  at.textContent = fmtTime(item.start);
  at.setAttribute('aria-label', `Go to ${fmtTime(item.start)}`);
  at.onclick = () => { video.currentTime = item.start + 0.3; };
  const input = document.createElement('input');
  input.value = text;
  input.setAttribute('aria-label', `Text at ${fmtTime(item.start)}`);
  input.oninput = () => { onText(input.value); changed(); };
  row.append(at, input);
  return row;
}

function empty(list, text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  list.replaceChildren(p);
}

function listCaptions() {
  rows.clear();
  marked = null;
  if (!project.captions.length) return empty($('captionList'), 'No speech was found in this video.');
  $('captionList').replaceChildren(...project.captions.map(cap => {
    const row = makeRow(cap, cap.words.map(w => w.text).join(' '), text => setCaptionText(cap, text));
    rows.set(cap, row);
    return row;
  }));
}

function listImportant() {
  if (!project.important.length) return empty($('importantList'), 'No important text yet.');
  $('importantList').replaceChildren(...project.important.map(imp => {
    const row = makeRow(imp, imp.text, text => { imp.text = text; });
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = 'Delete';
    del.onclick = () => { project.important = project.important.filter(i => i !== imp); listImportant(); changed(); };
    row.append(del);
    return row;
  }));
}

$('addImportant').onclick = () => {
  video.pause();
  const start = video.currentTime;
  if (itemAt(project.important, start)) return toast('There is already important text here. Edit it, or move to another time.');
  const next = project.important.find(i => i.start > start);
  const item = { start, end: Math.min(start + 2.4, next ? next.start : info.duration), text: 'Your text' };
  if (item.end - start < 0.5) return toast('There is not enough room here. Move a little earlier.');
  project.important.push(item);
  project.important.sort((a, b) => a.start - b.start);
  listImportant();
  changed();
  const input = $('importantList').children[project.important.indexOf(item)].querySelector('input');
  input.focus();
  input.select();
};

$('newVideo').onclick = () => {
  video.pause();
  for (const id of ['editor', 'export', 'newVideo']) $(id).hidden = true;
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
