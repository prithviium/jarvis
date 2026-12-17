// Offline speech-to-text for English: a recording is converted to WAV (ffmpeg) and transcribed by Apple's on-device recogniser,
// which lives inside the wake helper (it already has the Speech Recognition permission). Nothing leaves this Mac.
// Limit: Apple's recogniser works offline only for English (en-IN, en-US...); Hindi and Hinglish need the cloud (or a downloaded model).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

// Local Whisper (whisper.cpp + large-v3-turbo, on the GPU): English and Hindi, no rate limit. Tried first; Apple's recogniser if it is missing or fails.
const WDIR = path.join(os.homedir(), 'Library/Application Support/JARVIS/whisper.cpp');
const WHISPER = { cli: path.join(WDIR, 'build/bin/whisper-cli'), model: path.join(WDIR, 'models/ggml-large-v3-turbo-q5_0.bin') };
const FFMPEG = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find((p) => fs.existsSync(p)) || null;
const b64 = (s) => Buffer.from(String(s)).toString('base64');
const unb64 = (s) => Buffer.from(s || '', 'base64').toString('utf8');

// send(line) writes one command line to the helper. Feed every line the helper prints to onLine().
function localStt({ send, ffmpeg = FFMPEG, whisper = WHISPER, locale = () => process.env.JARVIS_STT_LOCALE || 'en-IN', timeoutMs = 20000 }) {
  const waiting = new Map();
  // skipMs: silence at the start (the open microphone waits for you), cut off so the words fit Whisper's 15 s window.
  const toWav = (src, dst, skipMs = 0) => new Promise((resolve, reject) => execFile(ffmpeg, ['-y', '-loglevel', 'error', '-i', src, '-ss', String(skipMs / 1000), '-ac', '1', '-ar', '16000', dst], { timeout: 10000 }, (e, _o, err) => (e ? reject(new Error(`Could not convert the recording: ${String(err || e.message).split('\n')[0]}`)) : resolve())));
  const hasWhisper = () => !!whisper && fs.existsSync(whisper.cli) && fs.existsSync(whisper.model);
  // -ac 768: a 15 s audio window instead of 30 s, enough for a spoken command and much faster.
  const viaWhisper = (wav) => new Promise((resolve, reject) => execFile(whisper.cli, ['-m', whisper.model, '-l', 'auto', '-ac', '768', '-nt', '-np', '--prompt', require('./stt').PRIMER, '-f', wav], { timeout: timeoutMs }, (e, out) => (e ? reject(e) : resolve(String(out).trim()))));
  return {
    available: () => !!ffmpeg,
    // "stt:<id>:<base64>" or "stt-error:<id>:<base64>". Returns true when the line was one of these.
    onLine(line) {
      const m = String(line).match(/^(stt|stt-error):([\w-]+):(.*)$/);
      if (!m) return false;
      const w = waiting.get(m[2]);
      if (w) { waiting.delete(m[2]); clearTimeout(w.timer); m[1] === 'stt' ? w.resolve(unb64(m[3]).trim()) : w.reject(new Error(unb64(m[3]))); }
      return true;
    },
    setVocab(names) { const list = [...new Set(names.map((n) => String(n).trim()).filter(Boolean))].slice(0, 300); if (list.length) send(`vocab ${b64(list.join(','))}`); },
    async transcribe(buf, skipMs = 0) {
      if (!ffmpeg) throw new Error('Offline speech recognition needs ffmpeg (free: brew install ffmpeg).');
      const id = crypto.randomUUID().slice(0, 8);
      const src = path.join(os.tmpdir(), `jarvis-stt-${id}.webm`), wav = path.join(os.tmpdir(), `jarvis-stt-${id}.wav`);
      try {
        fs.writeFileSync(src, buf, { mode: 0o600 });
        await toWav(src, wav, skipMs);
        if (hasWhisper()) {
          try { return await viaWhisper(wav); } catch (e) { console.error(`[stt] local whisper failed, using Apple's: ${String(e.message).split('\n')[0]}`); }
        }
        const done = new Promise((resolve, reject) => {
          const timer = setTimeout(() => { waiting.delete(id); reject(new Error('The offline recogniser did not answer.')); }, timeoutMs);
          waiting.set(id, { resolve, reject, timer });
        });
        send(`stt ${id} ${locale()} ${wav}`);
        return await done;
      } finally {
        fs.rm(src, { force: true }, () => {}); fs.rm(wav, { force: true }, () => {});
      }
    },
  };
}
module.exports = localStt;
