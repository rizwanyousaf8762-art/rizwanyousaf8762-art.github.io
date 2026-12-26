// Speech to words, on this computer. The model is downloaded once and then cached by the browser.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
import { splitAudio } from './plan.js';

env.allowLocalModels = false;
const RATE = 16000;

async function loadModel(model) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await pipeline('automatic-speech-recognition', `onnx-community/whisper-${model}.en_timestamped`, {
        device: 'wasm', dtype: 'q8',
        progress_callback: p => {
          if (p.status === 'progress_total') postMessage({ type: 'model', progress: p.progress / 100 });
        },
      });
    } catch (e) {
      // The model host is sometimes busy; files already downloaded are kept between attempts.
      console.warn(e);
      if (attempt === 4) throw new Error('the speech model could not be downloaded. Wait a minute and try again.');
      await new Promise(r => setTimeout(r, attempt * 8000));
    }
  }
}

self.onmessage = async ({ data: { audio, model } }) => {
  try {
    const asr = await loadModel(model);
    const pieces = splitAudio(audio, RATE);
    for (let i = 0; i < pieces.length; i++) {
      const [from, to] = pieces[i];
      const part = audio.slice(from, to);
      let energy = 0;
      for (const v of part) energy += v * v;
      const words = [];
      // Whisper invents words for silence, so silent parts are skipped.
      if (part.length > RATE * 0.2 && Math.sqrt(energy / part.length) > 0.0008) {
        const { chunks } = await asr(part, { return_timestamps: 'word' });
        const length = part.length / RATE, offset = from / RATE;
        for (const c of chunks) {
          const start = Math.min(c.timestamp[0] ?? 0, length);
          words.push({ text: c.text, start: offset + start, end: offset + Math.min(c.timestamp[1] ?? start + 0.3, length) });
        }
      }
      postMessage({ type: 'words', words, progress: (i + 1) / pieces.length });
    }
    postMessage({ type: 'done' });
  } catch (e) {
    postMessage({ type: 'error', message: String(e?.message || e) });
  }
};
