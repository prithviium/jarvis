const $ = (id) => document.getElementById(id);
const buddy = $('buddy');
const body = $('body');
const SIZE = 76; // keep in sync with --size in style.css
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

let rec = null;
let recMode = 'ask'; // 'ask' = talk to JARVIS, 'dictate' = type what I say, 'open' = the open microphone, waiting for anything said
let starting = false; // true while waiting for mic permission
let state = 'idle';

let stuckTimer;
// There is no text on screen: only the character's look (glow, mouth, eyes) says what it is doing. Everything else is spoken.
function show(next) {
  clearTimeout(stuckTimer);
  // thinking/speaking should end within a minute; if a message was lost, free the page instead of ignoring "Jarvis" forever
  if (next === 'thinking' || next === 'speaking') stuckTimer = setTimeout(() => { window.jarvis.log(`stuck in ${next} for a minute: resetting`); show('idle'); window.jarvis.listenEnd(); }, 60000);
  state = next;
  buddy.dataset.state = next;
}

// With the wake word on, the microphone stays open anyway, so keep our own stream warm: recording then starts instantly.
let wakeOn = false;
let quietMs; // how long a silence ends the recording (JARVIS_QUIET_MS), else vad.js's default
let warm = null;
const mic = async () => {
  if (wakeOn && warm && warm.getAudioTracks().every((t) => t.readyState === 'live')) return warm;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
  if (wakeOn) warm = stream;
  return stream;
};

// Watches the microphone level and calls done('stop' | 'none') when you have finished talking / said nothing. Returns a cleanup function.
function watchSilence(stream, done, noSpeechMs) {
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const vad = makeVad({ ...(quietMs ? { quietMs } : {}), ...(noSpeechMs ? { noSpeechMs } : {}) });
  const t0 = performance.now();
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
    const verdict = vad(rms, performance.now() - t0);
    if (verdict) done(verdict, vad.spokeAt || 0);
  }, 50);
  return () => { clearInterval(timer); ctx.close(); };
}

// waitMs: how long to wait for you to start talking (a follow-up waits longer than vad.js's default).
async function toggle(mode = 'ask', waitMs) {
  if (rec && recMode === 'open') return mode !== 'open' && dropOpen(() => toggle(mode, waitMs)); // the hotkey or the name: start a fresh recording
  if (rec) return rec.stop();
  if (starting) return; // a second press during the permission wait would orphan a recording and leave the mic on
  starting = true;
  let stream;
  try {
    stream = await Promise.race([mic(), new Promise((_, no) => setTimeout(() => no(new Error('microphone did not answer')), 5000))]);
  } catch {
    starting = false;
    window.jarvis.problem('microphone');
    return show('idle');
  }
  const open = mode === 'open';
  if (open && (!micOpen || state !== 'idle')) { starting = false; return; } // changed while the microphone was starting
  if (!open) window.jarvis.listenStarted(); // an open microphone interrupts nothing until you have said something to Jarvis
  recMode = mode;
  const chunks = [];
  let cancelled = false, skipMs = 0;
  rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96000 }); // more bits than the default: clearer consonants
  rec.ondataavailable = (e) => chunks.push(e.data);
  // Talking to JARVIS ends by itself when you stop talking (you can still press the hotkey to end it sooner). Dictation waits for you.
  const startedAt = performance.now();
  let endedBy = 'hotkey';
  const stopWatching = mode !== 'dictate'
    ? watchSilence(stream, (why, spokeAt) => { skipMs = Math.max(0, Math.round(spokeAt - 700)); cancelled = why === 'none'; endedBy = why === 'none' ? 'no speech heard' : 'you went quiet'; rec?.stop(); }, waitMs)
    : () => {};
  rec.onstop = async () => {
    stopWatching();
    if (stream !== warm) stream.getTracks().forEach((t) => t.stop()); // release the mic (and the menu-bar dot), unless the wake word keeps it open
    const dropped = rec.dropped;
    rec = null;
    if (open) {
      // Listen on at once, then hand over what was said. Silence is thrown away here and never leaves the page.
      if (dropped) dropped(); else openLoop();
      if (!cancelled && !dropped) window.jarvis.sendAudio(await new Blob(chunks, { type: 'audio/webm' }).arrayBuffer(), 'open', skipMs);
      return;
    }
    window.jarvis.log(`recording ended after ${((performance.now() - startedAt) / 1000).toFixed(1)} s (${endedBy})`);
    if (cancelled) { show('idle'); return window.jarvis.listenEnd(); } // nobody said anything: do nothing
    window.jarvis.sendAudio(await new Blob(chunks, { type: 'audio/webm' }).arrayBuffer(), recMode);
  };
  rec.start();
  starting = false;
  if (!open) show(recMode === 'dictate' ? 'dictating' : 'listening');
}

// The open microphone: while Jarvis is idle, one recording after another. main.js says when it may be on (not during a call or loud music).
let micOpen = false;
const openLoop = () => { if (micOpen && state === 'idle' && !rec && !starting) toggle('open', 8000); };
const dropOpen = (then = () => {}) => { if (rec && recMode === 'open' && !rec.dropped) { rec.dropped = then; rec.stop(); } };
window.jarvis.onOpenMic((on) => { micOpen = on; buddy.toggleAttribute('data-open', on); if (on) openLoop(); else dropOpen(); });
setInterval(openLoop, 1000); // whatever ended the last recording, carry on

window.jarvis.onToggle(toggle);
window.jarvis.onDictate(toggle);
window.jarvis.onConfig((c) => { quietMs = c.quietMs; wakeOn = c.wake; captionsOn = !!c.captions; if (wakeOn) mic().catch(() => {}); });
// Someone said the name: react and start listening, unless busy. While speaking it means "stop, listen to me" (barge-in;
// main only lets the name through while speaking when that is on).
window.jarvis.onWake(() => {
  if (rec && recMode === 'open') return poke(); // already being recorded, name and all
  if ((state === 'idle' || state === 'speaking') && !rec && !starting) { poke(); toggle('ask'); } else window.jarvis.log(`name heard but ignored (state=${state}, recording=${!!rec}, starting=${starting})`);
});
window.jarvis.onState(({ state: s, followUp }) => {
  show(s);
  if (s !== 'idle') dropOpen(); // Jarvis is busy or talking: he must not hear himself
  if (micOpen) return openLoop();
  // Jarvis just answered: keep listening for the next thing without needing the name. Saying nothing ends it quietly.
  if (followUp) setTimeout(() => { if (state === 'idle' && !rec && !starting) { window.jarvis.log(`listening for a follow-up (${followUp / 1000} s)`); toggle('ask', followUp); } }, 250);
});

// ---- Captions (off unless JARVIS_CAPTIONS=1): a small bubble above the character with what was heard, done and said. ----
const cap = $('caption');
let captionsOn = false;
let capTimer;
window.jarvis.onCaption((c) => {
  if (!captionsOn) return;
  clearTimeout(capTimer);
  if (c.you) { cap.replaceChildren(); const you = document.createElement('div'); you.className = 'you'; you.textContent = c.you; cap.append(you); }
  if (c.doing) { cap.querySelector('.doing')?.remove(); const d = document.createElement('div'); d.className = 'doing'; d.textContent = `${c.doing}…`; cap.append(d); }
  if (c.reply) { cap.querySelector('.doing')?.remove(); const r = document.createElement('div'); r.className = 'reply'; r.textContent = c.reply; cap.append(r); }
  cap.hidden = false;
  capTimer = setTimeout(() => { cap.hidden = true; }, c.reply ? 9000 : 30000);
});
// ---- Pointer: an arrow flies out of the character and points at the button you should press next (WhatsApp's Send). ----
const ptr = $('pointer');
const ptrArrow = ptr.querySelector('.arrow'), ptrTrail = ptr.querySelector('.trail'), ptrRing = ptr.querySelector('.ring');
let aim = null; // { x, y, w, h, at } in window points
window.jarvis.onPointer((r) => { aim = r && { ...r, at: performance.now() }; ptr.hidden = !aim; });
window.jarvis.onState((s) => { if (s.state === 'listening' || s.state === 'thinking') { aim = null; ptr.hidden = true; } });
const ease = (t) => 1 - (1 - t) ** 3;
function drawPointer(from) {
  if (!aim) return;
  const age = performance.now() - aim.at;
  if (age > 12000) { aim = null; ptr.hidden = true; return; }
  const cx = aim.x + aim.w / 2, cy = aim.y + aim.h / 2;
  const ang = Math.atan2(cy - from.y, cx - from.x);
  // stop just outside the button so the tip never covers what you click
  const gap = Math.max(aim.w, aim.h) / 2 + 10;
  const bob = age > 700 ? Math.sin((age - 700) / 160) * 5 : 0;
  const tx = cx - Math.cos(ang) * (gap + bob), ty = cy - Math.sin(ang) * (gap + bob);
  const k = ease(Math.min(1, age / 700));
  const x = from.x + (tx - from.x) * k, y = from.y + (ty - from.y) * k;
  ptrArrow.setAttribute('transform', `translate(${x} ${y}) rotate(${ang * 180 / Math.PI})`);
  // a curved dotted trail from the character, bending a little like a thrown dart
  const mx = (from.x + x) / 2 - Math.sin(ang) * 40, my = (from.y + y) / 2 + Math.cos(ang) * 40;
  ptrTrail.setAttribute('d', `M ${from.x} ${from.y} Q ${mx} ${my} ${x} ${y}`);
  const pulse = age > 700 ? ((age - 700) % 1200) / 1200 : 0;
  ptrRing.setAttribute('cx', cx); ptrRing.setAttribute('cy', cy);
  ptrRing.setAttribute('r', age > 700 ? gap - 6 + pulse * 14 : 0);
  ptrRing.setAttribute('opacity', 1 - pulse);
}
// Drag the character to move it.
let drag = null;
let justDragged = false;
body.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  drag = { dx: p.x - e.clientX, dy: p.y - e.clientY, moved: false };
  body.setPointerCapture(e.pointerId);
});
body.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const x = e.clientX + drag.dx, y = e.clientY + drag.dy;
  if (!drag.moved && Math.hypot(x - p.x, y - p.y) < 5) return;
  drag.moved = true;
  placedByUser = true;
  spot.x = Math.min(Math.max(x, SIZE / 2), W - SIZE / 2);
  spot.y = Math.min(Math.max(y, SIZE / 2), H - SIZE / 2);
  p.x = spot.x; p.y = spot.y; p.vx = p.vy = 0; // follow the cursor tightly while dragging
});
body.addEventListener('pointerup', () => {
  if (drag?.moved) { justDragged = true; try { localStorage.setItem('spot', JSON.stringify(spot)); } catch { /* private mode: it just won't be remembered */ } }
  drag = null;
});
// Clicking only makes it react: a hop, a stretch that jiggles back, wide eyes and a small 'o' mouth.
function poke() {
  buddy.classList.add('poked');
  p.vy -= 220;
  p.sv += 8;
  setTimeout(() => buddy.classList.remove('poked'), 450);
}
body.addEventListener('click', () => { if (justDragged) justDragged = false; else poke(); }); // a click is just a poke; listening starts only from the hotkeys
body.addEventListener('contextmenu', (e) => { e.preventDefault(); window.jarvis.menu(); });

// ---- The jelly: it stays where you put it (default bottom-right); a spring eases it there and a bouncier one drives the squash. ----
let W = innerWidth, H = innerHeight;
const corner = () => ({ x: W - 70, y: H - 70 });
let spot = corner();
let placedByUser = false;
try { const saved = JSON.parse(localStorage.getItem('spot')); if (saved && saved.x < W && saved.y < H) { spot = saved; placedByUser = true; } } catch { /* nothing saved yet */ }
// The window gets its final size just after load, so re-aim the default corner whenever it changes.
addEventListener('resize', () => { W = innerWidth; H = innerHeight; if (!placedByUser) spot = corner(); });
const p = { x: spot.x, y: spot.y, vx: 0, vy: 0, tx: spot.x, ty: spot.y, s: 0, sv: 0 };
const mouse = { x: -999, y: -999 };
addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });

// Mouse events pass through the transparent window except over the character.
let interactive = false;
function updateInteractive() {
  const hit = (el) => { const r = el.getBoundingClientRect(); return mouse.x >= r.left - 4 && mouse.x <= r.right + 4 && mouse.y >= r.top - 4 && mouse.y <= r.bottom + 4; };
  const over = hit(body);
  if (over !== interactive) { interactive = over; window.jarvis.interactive(over); }
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const t = now / 1000;
  p.tx = spot.x; p.ty = spot.y; // it only moves when you drag it

  const ax = (p.tx - p.x) * 3 - p.vx * 2.2;
  const ay = (p.ty - p.y) * 3 - p.vy * 2.2;
  p.vx += ax * dt; p.vy += ay * dt;
  const speed = Math.hypot(p.vx, p.vy);
  if (speed > 240) { p.vx *= 240 / speed; p.vy *= 240 / speed; }
  p.x += p.vx * dt; p.y += p.vy * dt;

  // Squash/stretch along the direction of travel, on an underdamped spring so it overshoots and jiggles.
  const buzz = state === 'listening' || state === 'dictating' ? 0.05 * Math.sin(t * 22) : state === 'speaking' ? 0.03 * Math.sin(t * 14) : 0;
  const target = Math.min(0.2, speed / 1200) + buzz;
  p.sv += (-(p.s - target) * 240 - p.sv * 9) * dt;
  p.s += p.sv * dt;
  const angle = Math.atan2(p.vy, p.vx);
  const bob = reduceMotion ? 0 : Math.sin(t * 1.6) * 4;
  const jx = reduceMotion ? 0 : 0.03 * Math.sin(t * 6), jy = reduceMotion ? 0 : 0.03 * Math.sin(t * 6 + 2);
  buddy.style.transform = `translate(${p.x - SIZE / 2}px, ${p.y - SIZE / 2 + bob}px)`;
  body.style.transform = `rotate(${angle}rad) scale(${1 + p.s + jx}, ${1 - p.s + jy}) rotate(${-angle + Math.max(-0.2, Math.min(0.2, p.vx * 0.0006))}rad)`;

  // Eyes follow where it's heading, or the cursor when it's resting; look up when thinking.
  let lx = 0, ly = 0;
  if (state === 'thinking') { lx = 2; ly = -3; }
  else {
    const dx = speed > 40 ? p.vx : mouse.x - p.x, dy = speed > 40 ? p.vy : mouse.y - p.y;
    const d = Math.hypot(dx, dy) || 1;
    const k = Math.min(3, d / 40);
    lx = (dx / d) * k; ly = (dy / d) * k;
  }
  body.style.setProperty('--lx', `${lx}px`);
  body.style.setProperty('--ly', `${ly}px`);

  if (!cap.hidden) { // keep the caption just above the character, inside the screen
    const w = cap.offsetWidth, h = cap.offsetHeight;
    const cx = Math.min(Math.max(p.x - w / 2, 8), W - w - 8);
    const cy = p.y - SIZE / 2 - h - 12 < 8 ? p.y + SIZE / 2 + 12 : p.y - SIZE / 2 - h - 12;
    cap.style.transform = `translate(${cx}px, ${cy}px)`;
  }

  drawPointer(p);
  updateInteractive();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

(function blink() {
  const eyes = document.querySelectorAll('.eye');
  eyes.forEach((e) => e.classList.add('blink'));
  setTimeout(() => eyes.forEach((e) => e.classList.remove('blink')), 130);
  setTimeout(blink, 2000 + Math.random() * 3500);
})();
