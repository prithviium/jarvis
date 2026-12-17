// Computer use, the default way to do something inside an app: Jarvis reads the front window and acts in it, looking again after each step.
// Eyes: the accessibility tree plus on-device OCR (helpers/screen.swift), as a numbered list, so the model picks an id and the
// coordinates stay in code (a vision model has to guess pixels, and the free one allows about 100 requests a day).
// Safety is code, not prompt:
// - only apps in JARVIS_CONTROL_APPS are touched, and only the front window of one is ever read or sent to the model
// - clicking something that sounds like send/pay/delete, or pressing Return outside a search box, waits for the user's own "yes"
// - never types into a password field; quitting, logging out and emptying the Trash by key are refused
// - stops at once when the user says "stop", presses the stop key or moves the mouse, and after JARVIS_COMPUTER_STEPS steps or two minutes
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ensure } = require('./helpers');
const control = require('./control');

const MODEL = process.env.JARVIS_COMPUTER_MODEL || 'openai/gpt-oss-120b';
const FALLBACK = process.env.JARVIS_COMPUTER_FALLBACK_MODEL || 'openai/gpt-oss-20b'; // its own rate-limit bucket on Groq's free tier
const MAX_STEPS = () => Number(process.env.JARVIS_COMPUTER_STEPS) || 12;
const MAX_MS = 120000;
const MAX_BATCH = 8;
const MAX_ACTIONS = 40;
const SHOWN = { interactive: 50, other: 24 };
const ACTIONS = new Set(['click', 'double_click', 'right_click', 'type', 'key', 'scroll', 'wait', 'done', 'fail']);
const POINTING = new Set(['click', 'double_click', 'right_click']);
const INTERACTIVE = /Button|TextField|TextArea|CheckBox|RadioButton|PopUp|MenuButton|ComboBox|Slider|Link|MenuItem|Tab|Disclosure|Switch/;
const SEARCHY = /search|find|address|url|filter|go to|spotlight/i; // Return in these only runs the search

const SYSTEM = `You operate the user's Mac for them by reading the front window as a numbered list.
Reply with ONLY one JSON object {"actions": [ ... ]}; each action is {"action": "click" | "double_click" | "right_click" | "type" | "key" | "scroll" | "wait" | "done" | "fail", "id": <number from the list>, "text": "<what to type>", "keys": "<e.g. cmd+l, return, tab>", "dy": <scroll: -5 up to 5 down>, "say": "<for done or fail: one short sentence for the user>"}
Rules: you may list up to 8 actions when they will certainly work on the current list (e.g. several buttons in a row): they run in order, then you get a fresh list. Never put done or fail together with other actions. Use only ids from the CURRENT list. To type, click the field first, then type. To submit or confirm, press the key "return". After every action you get a fresh list: read it before you decide, and never repeat an action that already worked. A task that only asks for one action (click this, press that) is finished once you have done it once. Answer "done" as soon as the screen shows the task is finished (read the result off the screen in "say"), "fail" when it cannot be done here. Never type a password or secret. No prose, no markdown.`;

const logPath = () => process.env.JARVIS_ACTION_LOG || path.join(os.homedir(), 'Library/Logs/jarvis-actions.log');
const logAction = (line) => fs.appendFile(logPath(), `${new Date().toISOString()} computer ${line}\n`, { mode: 0o600 }, () => {});

const helper = (...args) => ensure('screen').then((bin) => new Promise((resolve, reject) =>
  execFile(bin, args.map(String), { timeout: 15000, maxBuffer: 8 << 20 }, (err, out) => {
    if (err) return reject(new Error('I could not read or click the screen. Check that Jarvis may use Accessibility and Screen Recording in System Settings.'));
    try { resolve(JSON.parse(out)); } catch { reject(new Error('The screen helper gave an answer I could not read.')); }
  })));
const realScreen = {
  look: (ocr = true) => helper('look', ...(ocr ? ['--ocr'] : [])), // the quick re-check between batched actions skips OCR
  click: (x, y, count, button) => helper('click', Math.round(x), Math.round(y), count, button),
  scroll: (x, y, lines) => helper('scroll', Math.round(x), Math.round(y), lines),
  mouse: () => helper('mouse'),
};

async function groqStep(prompt) {
  const call = (model) => fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }], temperature: 0.1, reasoning_effort: 'low', max_completion_tokens: 500 }),
    signal: AbortSignal.timeout(25000),
  });
  let res = await call(MODEL);
  const wait = res.status === 429 ? Number(res.headers.get('retry-after')) : 0;
  if (wait > 0 && wait <= 12) { await new Promise((r) => setTimeout(r, wait * 1000 + 200)); res = await call(MODEL); } // a short wait beats the weaker model
  if (res.status === 408 || res.status === 429 || res.status >= 500) res = await call(FALLBACK);
  if (res.ok) return (await res.json()).choices[0].message.content || '';
  if (res.status === 408 || res.status === 429 || res.status >= 500) throw new Error('The free model is busy right now. Try again in a minute.');
  throw new Error(`The model refused the request (${res.status}).`);
}

// The window as a short numbered list. Accessibility items first (they name things), OCR lines only where the tree has nothing.
function listing(look) {
  const ax = look.items.filter((i) => i.src === 'ax');
  const centre = (i) => [i.x + i.w / 2, i.y + i.h / 2];
  const covered = (o) => { const [cx, cy] = centre(o); return ax.some((a) => cx >= a.x && cx <= a.x + a.w && cy >= a.y && cy <= a.y + a.h); };
  const rows = [
    ...ax.filter((i) => INTERACTIVE.test(i.role)).slice(0, SHOWN.interactive),
    ...[...ax.filter((i) => !INTERACTIVE.test(i.role)), ...look.items.filter((i) => i.src === 'ocr' && !covered(i))].slice(0, SHOWN.other),
  ].sort((a, b) => Math.round(a.y / 14) - Math.round(b.y / 14) || a.x - b.x);
  const kind = (r) => ({ AXButton: 'button', AXTextField: 'field', AXTextArea: 'textarea', AXCheckBox: 'checkbox', AXRadioButton: 'radio', AXPopUpButton: 'popup', AXLink: 'link',
    AXMenuItem: 'menuitem', AXStaticText: 'text', AXRow: 'row', AXCell: 'cell', AXImage: 'image', OCR: 'text' }[r.role] || r.role.replace(/^AX/, '').toLowerCase());
  const els = rows.map((r, n) => ({ ...r, id: n + 1, cx: r.x + r.w / 2, cy: r.y + r.h / 2 }));
  const text = els.map((e) => `${e.id} ${kind(e)} "${e.label.slice(0, 60)}"${e.value && !e.secure ? ` value="${e.value}"` : ''}${e.secure ? ' [password field: never type]' : ''}`).join('\n');
  return { els, text };
}

const sameSpot = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) < 30;
const blockedKey = (keys) => {
  const parts = String(keys).toLowerCase().replace(/\s+/g, '').split('+');
  const key = parts.pop();
  const cmd = parts.some((m) => m === 'cmd' || m === 'command');
  return cmd && (key === 'q' || key === 'delete' || key === 'backspace' || (key === 'escape' && parts.some((m) => m === 'alt' || m === 'option')));
};
// {"actions":[...]}, a bare list or a single action -> a list of valid actions. "done"/"fail" mixed with others is dropped: it
// cannot be known before the others have run.
const parse = (text) => {
  const m = String(text).match(/[\[{][\s\S]*[\]}]/);
  if (!m) throw new Error('no JSON');
  const j = JSON.parse(m[0]);
  const list = (Array.isArray(j) ? j : Array.isArray(j.actions) ? j.actions : [j]).slice(0, MAX_BATCH);
  for (const a of list) if (!a || !ACTIONS.has(a.action)) throw new Error(`unknown action ${a?.action}`);
  const acting = list.filter((a) => a.action !== 'done' && a.action !== 'fail');
  if (!acting.length && !list.length) throw new Error('no actions');
  return list.length > 1 && acting.length ? acting : list.slice(0, 1);
};

let epoch = 0; // bumped by stop(): a running loop quits before its next action

module.exports = ({ osa, fn, confirm, openApp, screen = realScreen, step = groqStep, paste = require('./dictate').paste, pointTo = control.pointTo, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), settle = 600 }) => {
  const frontApp = () => osa('tell application "System Events" to get name of first application process whose frontmost is true');

  // Does one action. Returns what to tell the model, or throws.
  async function perform(a, el, look, state) {
    if (POINTING.has(a.action)) {
      pointTo?.({ x: el.x, y: el.y, w: el.w, h: el.h });
      await screen.click(el.cx, el.cy, a.action === 'double_click' ? 2 : 1, a.action === 'right_click' ? 'right' : 'left');
      state.lastPos = { x: el.cx, y: el.cy };
      return `${a.action} on "${el.label}"`;
    }
    if (a.action === 'type') {
      if (look.focused?.secure) throw new Error('That is a password field, so I will not type into it.');
      const text = String(a.text ?? '');
      if (!text || /[\r\n\t]/.test(text) || text.length > 300) throw new Error('I can only type one short line at a time.');
      await paste(text);
      state.typedInto = look.focused?.label || '';
      return `typed ${text.length} characters`;
    }
    if (a.action === 'key') {
      const keys = String(a.keys ?? '').trim();
      if (blockedKey(keys)) throw new Error(`${keys} could quit an app or delete things, so I will not press it.`);
      await osa(`tell application "System Events" to ${control.keyScript(keys)}`);
      return `pressed ${keys}`;
    }
    if (a.action === 'scroll') {
      const at = el || { cx: look.window.x + look.window.w / 2, cy: look.window.y + look.window.h / 2 };
      const lines = Math.max(-10, Math.min(10, Math.round(Number(a.dy) || 3))) * 3;
      await screen.scroll(at.cx, at.cy, -lines); // the helper scrolls up for positive
      state.lastPos = { x: at.cx, y: at.cy };
      return `scrolled ${lines > 0 ? 'down' : 'up'}`;
    }
    await sleep(1000); // wait
    return 'waited';
  }

  // The front window must be one of the allowed apps; throws the reason when not.
  const checkLook = (look) => {
    if (look.error) throw new Error(look.app ? `${look.app} has no window I can see.` : 'I cannot see a window.');
    if (!control.allowedApps().includes(String(look.app).toLowerCase())) {
      throw new Error(`I am not allowed to control ${look.app}. Allowed apps are ${control.allowedApps().join(', ')}; add it to JARVIS_CONTROL_APPS to allow it.`);
    }
  };

  async function drive(state) {
    const mine = epoch;
    while (state.step < MAX_STEPS()) {
      if (epoch !== mine) return 'Stopped.';
      if (Date.now() - state.started > MAX_MS) throw new Error(`I ran out of time before finishing "${state.task}".`);
      const look = await screen.look();
      checkLook(look);
      const mouse = await screen.mouse();
      if (state.lastPos && !sameSpot(mouse, state.lastPos)) return 'You moved the mouse, so I stopped and left it to you.';
      const { els, text } = listing(look);

      const ask = `Task: ${state.task}\nDone so far: ${state.history.slice(-8).join('; ') || 'nothing'}\nFront app: ${look.app}, window "${look.window.title}". Focused: ${look.focused?.role || 'nothing'}${look.focused?.label ? ` "${look.focused.label}"` : ''}\nOn screen now:\n${text}`;
      let batch;
      for (let tries = 0; !batch; tries++) {
        try { batch = parse(await step(ask + (tries ? '\n(Your last reply was not one valid JSON object. Reply with only the JSON.)' : ''))); } catch (e) {
          if (/model|busy/i.test(e.message) && !/JSON|unknown action/.test(e.message)) throw e;
          if (tries) throw new Error('I could not work out the next step.');
        }
      }
      if (epoch !== mine) return 'Stopped.';
      const first = batch[0];
      // Calculator still showing 42 from before is not "add 12 and 30" done: the first claim without any action is questioned, once.
      if (first.action === 'done' && !state.actions && !state.doubted) {
        state.doubted = true;
        state.history.push('NOTHING. You said done, but what is on screen may be left over from earlier. Do the task now, from a clean start. Only if it just asks to read something, or the setting already is as asked, answer done again');
        continue;
      }
      if (first.action === 'done') return String(first.say || 'Done.').slice(0, 85);
      if (first.action === 'fail') throw new Error(String(first.say || 'I could not do that here.').slice(0, 85));

      const what = batch.map((a) => `${a.action} ${a.id ?? a.keys ?? ''}`.trim()).join(', ');
      // the same actions on a screen that did not change are not progress
      if (what === state.lastWhat && text === state.lastText) { if (++state.stuck >= 2) throw new Error('I was not getting anywhere, so I stopped.'); } else state.stuck = 0;
      state.lastText = text; state.lastWhat = what;

      let seen = look;
      for (const [n, a] of batch.entries()) {
        let el = POINTING.has(a.action) || a.action === 'scroll' ? els.find((e) => e.id === Number(a.id)) : null;
        if (POINTING.has(a.action) && !el) { state.history.push(`(no element ${a.id})`); break; }
        if (n > 0) { // later actions of a batch: still the same app, the same mouse, and the target where the list said
          if (epoch !== mine) return 'Stopped.';
          if (state.actions >= MAX_ACTIONS) throw new Error(`I did ${MAX_ACTIONS} actions without finishing "${state.task}".`);
          seen = await screen.look(false);
          checkLook(seen);
          if (!sameSpot(await screen.mouse(), state.lastPos)) return 'You moved the mouse, so I stopped and left it to you.';
          if (el) {
            const now = seen.items.find((i) => i.src === 'ax' && i.label === el.label && Math.abs(i.x - el.x) < 12 && Math.abs(i.y - el.y) < 12);
            if (!now) { state.history.push('(the screen changed, so I looked again)'); break; }
            el = { ...el, ...now, cx: now.x + now.w / 2, cy: now.y + now.h / 2 };
          }
        }
        // Things that cannot be undone wait for the user's own yes; the rest of the batch is dropped and the loop carries on after it.
        const returning = a.action === 'key' && /(^|\+)(return|enter)$/i.test(String(a.keys).replace(/\s+/g, '')) && !SEARCHY.test(state.typedInto || '');
        const risky = el && control.RISKY_CLICK.test(el.label);
        if (risky || returning) {
          const doing = risky ? `Click "${el.label}" in ${seen.app}` : `Press ${a.keys} in ${seen.app}`;
          return confirm(doing + '.', async () => {
            const done = await perform(a, el, seen, state);
            logAction(`${a.action} ${el ? `"${el.label}"` : a.keys} -> ${done} (confirmed)`);
            return drive({ ...state, history: [...state.history, done], step: state.step + 1, actions: state.actions + 1, started: Date.now(), lastPos: await screen.mouse() }); // the user may have moved the mouse while deciding
          }, frontApp);
        }
        const done = await perform(a, el, seen, state);
        logAction(`${a.action === 'type' ? `type <${String(a.text ?? '').length} chars>` : `${a.action} ${el ? `"${el.label}"` : a.keys ?? ''}`.trim()} -> ${done}`);
        state.history.push(done);
        state.actions++;
        if (a.action !== 'click' && a.action !== 'double_click' && a.action !== 'right_click' && a.action !== 'scroll') state.lastPos = await screen.mouse();
        await sleep(n < batch.length - 1 ? 150 : settle);
      }
      state.step++;
    }
    throw new Error(`I used all ${MAX_STEPS()} steps without finishing "${state.task}".`);
  }

  return {
    use_computer: {
      group: 'computer', // always sent (see definitionsFor)
      def: fn('use_computer', 'Do something inside an app or on the screen: opens the app if needed, then clicks, types, scrolls and presses keys until the task is done, and reports the result shown. The default for anything in an app: "add 12 and 30 in Calculator", "turn on Night Shift in Settings", "click the second result". One call does the whole task.',
        { task: { type: 'string', description: 'the whole task in one sentence, in the user\'s words' }, app: { type: 'string', description: 'the app it happens in, when the user named or implied one; leave out for the window in front' } }, ['task']),
      run: async ({ task, app }) => {
        const t = String(task || '').trim().slice(0, 300);
        if (!t) throw new Error('What should I do?');
        logAction(`start "${t.slice(0, 80)}"${app ? ` in ${String(app).slice(0, 40)}` : ''}`);
        if (app) {
          const before = await frontApp();
          const name = (await openApp(String(app))).replace(/^Opened |\.$/g, '');
          // Wait for its window to come to the front (a cold start takes some seconds); drive() then checks it is an allowed app.
          for (let i = 0; i < 20; i++) { const now = await frontApp(); if (now === name || (i > 4 && now !== before)) break; await sleep(300); }
          await sleep(settle);
        }
        return drive({ task: t, step: 0, history: [], stuck: 0, actions: 0, started: Date.now(), lastPos: await screen.mouse() })
          .then((r) => { logAction(`end: ${r.slice(0, 120)}`); return r; }, (e) => { logAction(`end: ERROR ${e.message}`); throw e; });
      },
    },
  };
};
module.exports.stop = () => { epoch++; };
module.exports.listing = listing;
module.exports.parse = parse;
module.exports.blockedKey = blockedKey;
