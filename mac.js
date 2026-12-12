// Quick Mac controls: quit apps, screenshots, Wi-Fi, brightness, sleep/restart/shut down, and placing windows. All with what
// macOS already has (System Events, screencapture, networksetup, pmset); no extra installs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { closest } = require('./fuzzy');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const SAID = { chrome: 'Google Chrome', brave: 'Brave Browser', edge: 'Microsoft Edge', code: 'Visual Studio Code', vscode: 'Visual Studio Code', settings: 'System Settings' };
// Jarvis itself (Electron while it runs from source) and Finder are never quit.
const KEEP_ALWAYS = new Set(['finder', 'electron', 'jarvis']);
const STEPS = 16; // a brightness key moves 1/16

// The running app (visible ones only) that was said: exact, else contains, else sounds like. null when none.
function matchApp(said, running, fuzzy = true) {
  const want = squash(SAID[String(said).toLowerCase().trim()] || said);
  if (!want) return null;
  return running.find((a) => squash(a) === want) || running.find((a) => squash(a).includes(want)) || (fuzzy ? closest(said, running) : null);
}

// Where a window goes, in screen points from the top left of the usable area (below the menu bar, above the Dock).
function placement(position, area) {
  const { x, y, w, h } = area;
  const half = { w: Math.round(w / 2), h: Math.round(h / 2) };
  const at = {
    left: [x, y, half.w, h], right: [x + half.w, y, w - half.w, h], top: [x, y, w, half.h], bottom: [x, y + half.h, w, h - half.h],
    'top-left': [x, y, half.w, half.h], 'top-right': [x + half.w, y, w - half.w, half.h], 'bottom-left': [x, y + half.h, half.w, h - half.h], 'bottom-right': [x + half.w, y + half.h, w - half.w, h - half.h],
    full: [x, y, w, h], center: [x + Math.round(w * 0.15), y + Math.round(h * 0.1), Math.round(w * 0.7), Math.round(h * 0.8)],
  }[position];
  if (!at) throw new Error(`I can put a window on the left, right, top, bottom, a corner, full or centre, not "${position}".`);
  return at;
}

module.exports = ({ run, osa, fn, confirm, now = () => new Date() }) => {
  const running = async () => String(await osa('tell application "System Events" to get name of every application process whose background only is false'))
    .split(', ').map((s) => s.trim()).filter(Boolean);
  const frontApp = () => osa('tell application "System Events" to get name of first application process whose frontmost is true');
  const quit = async (app) => { await osa(`on run argv\nignoring application responses\ntell application (item 1 of argv) to quit\nend ignoring\nend run`, app); };

  // The main screen's usable area (shortcut: the main screen only; a window on a second display is moved onto the main one).
  const usableArea = async () => {
    const s = JSON.parse(await run('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); const s = $.NSScreen.mainScreen; const f = s.frame, v = s.visibleFrame; JSON.stringify({ fh: f.size.height, x: v.origin.x, y: v.origin.y, w: v.size.width, h: v.size.height })']));
    return { x: s.x, y: s.fh - (s.y + s.h), w: s.w, h: s.h }; // AppKit counts from the bottom, System Events from the top
  };

  // Brightness as a 0-1 value, from the Mac's own display service; null when it cannot be read (an external display).
  const brightness = async () => {
    const out = await run('/usr/libexec/corebrightnessdiag', ['status-info']).catch(() => '');
    const v = Number(out.match(/<key>DisplayServicesBrightness<\/key>\s*<(?:real|integer)>([\d.]+)/)?.[1]);
    return Number.isFinite(v) ? v : null;
  };
  // One key press at a time until the display reports the target step: a press too soon after the last is sometimes dropped
  // (measured), so each is checked. Without a reading (an external display) the presses are sent blind.
  const stepBrightnessTo = async (target, blind) => {
    if (blind !== undefined) { for (let i = 0; i < Math.abs(blind); i++) { await osa(`tell application "System Events" to key code ${blind > 0 ? 144 : 145}`); await sleep(300); } return; }
    for (let i = 0; i < STEPS + 4; i++) {
      const at = Math.round((await brightness()) * STEPS);
      if (at === target) return;
      await osa(`tell application "System Events" to key code ${target > at ? 144 : 145}`);
      await sleep(300);
    }
  };

  const wifiDevice = async () => (await run('networksetup', ['-listallhardwareports'])).match(/Hardware Port: Wi-Fi\s*\nDevice: (\S+)/)?.[1];

  return {
    quit_app: {
      group: 'system',
      def: fn('quit_app', 'Quit (close) a running Mac app, the way Cmd+Q does: it may still ask to save. For "close Spotify". For "quit everything except Chrome" use name "all" with keep: the tool asks the user first itself. It quits the WHOLE app: never for closing a tab, a window or a chat ("close the WhatsApp chat", "close this tab"): for those press cmd+w with press_keys.',
        { name: { type: 'string', description: 'the app, or "all"' }, keep: { type: 'array', items: { type: 'string' }, description: 'with "all": apps to leave open' } }, ['name']),
      run: async ({ name, keep = [] }) => {
        const apps = await running();
        if (String(name).trim().toLowerCase() === 'all') {
          const kept = keep.map((k) => matchApp(k, apps)).filter(Boolean);
          const going = apps.filter((a) => !KEEP_ALWAYS.has(a.toLowerCase()) && !kept.includes(a));
          if (!going.length) return 'There is nothing else to quit.';
          return confirm(`Quit ${going.join(', ')}.`, async () => { for (const a of going) await quit(a); return `Quitting ${going.length} app${going.length > 1 ? 's' : ''}.`; },
            async () => 'mac', `Shall I quit ${going.join(', ')}?`);
        }
        const app = matchApp(name, apps);
        if (!app) return `${name} is not open.`;
        if (KEEP_ALWAYS.has(app.toLowerCase())) return `I don't quit ${app}.`;
        const close = async () => {
          await quit(app);
          await sleep(1500);
          return (await running()).includes(app) ? `${app} is still open: it may be asking you to save something.` : `Closed ${app}.`;
        };
        // Only a sound-alike ("Notion" -> Notes, "Cloud" -> Claude): a wrong quit loses work, so ask.
        if (!matchApp(name, apps, false)) return confirm(`Quit ${app}.`, close, async () => 'mac', `${name} is not open. Did you mean ${app}? Shall I quit it?`);
        return close();
      },
    },
    take_screenshot: {
      group: 'system',
      def: fn('take_screenshot', 'Take a screenshot and save it where macOS saves screenshots (the Desktop unless changed), or copy it. "screen" = everything, "window" = the front window, "area" = the user drags to choose.',
        { what: { type: 'string', enum: ['screen', 'window', 'area'] }, copy: { type: 'boolean', description: 'copy to the clipboard instead of saving a file' } }),
      run: async ({ what = 'screen', copy = false } = {}) => {
        const dir = (await run('defaults', ['read', 'com.apple.screencapture', 'location']).catch(() => '')).replace(/^~/, os.homedir()) || path.join(os.homedir(), 'Desktop');
        const d = now(), two = (n) => String(n).padStart(2, '0');
        const file = path.join(dir, `Screenshot ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} at ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}.png`);
        const args = [];
        if (what === 'window') {
          const [x, y, w, h] = String(await osa('tell application "System Events" to tell (first application process whose frontmost is true) to return (position of window 1) & (size of window 1)')).split(', ').map(Number);
          if (![x, y, w, h].every(Number.isFinite)) throw new Error('The app in front has no window to capture.');
          args.push(`-R${x},${y},${w},${h}`);
        } else if (what === 'area') args.push('-i'); // waits for the user's drag; Esc cancels. shortcut: run() stops it after 30 s, raise if drags take longer
        if (copy) args.push('-c'); else args.push(file);
        await run('screencapture', args);
        if (copy) return 'Screenshot copied.';
        return fs.existsSync(file) ? `Screenshot saved to ${path.basename(dir)}.` : 'No screenshot taken.';
      },
    },
    set_wifi: {
      group: 'system',
      def: fn('set_wifi', 'Turn Wi-Fi on or off.', { on: { type: 'boolean' } }, ['on']),
      run: async ({ on }) => {
        const dev = await wifiDevice();
        if (!dev) throw new Error('This Mac has no Wi-Fi.');
        await run('networksetup', ['-setairportpower', dev, on ? 'on' : 'off']);
        return on ? 'Wi-Fi on.' : 'Wi-Fi off. I will hear you offline until it is back on.';
      },
    },
    set_brightness: {
      group: 'system',
      def: fn('set_brightness', 'Change the screen brightness. "brighter" / "dimmer" with no number: change "up" or "down" (one notch). A level 0-100 only when the user says a number.',
        { level: { type: 'number', description: '0-100' }, change: { type: 'string', enum: ['up', 'down'] } }),
      run: async ({ level, change } = {}) => {
        const before = await brightness();
        const by = change === 'up' ? 2 : change === 'down' ? -2 : 0;
        if (!Number.isFinite(level) && !by) throw new Error('Brighter, dimmer, or what level?');
        if (before === null) {
          if (Number.isFinite(level)) throw new Error('I can only make this display brighter or dimmer, not set a level.');
          await stepBrightnessTo(null, by);
          return by > 0 ? 'Brighter.' : 'Dimmer.';
        }
        const now = Math.round(before * STEPS);
        await stepBrightnessTo(Math.min(STEPS, Math.max(0, Number.isFinite(level) ? Math.round(level / 100 * STEPS) : now + by)));
        const after = await brightness();
        return `Brightness ${Math.round(after * 100)}%.`;
      },
    },
    power: {
      group: 'system',
      def: fn('power', 'Put the Mac to sleep, restart it or shut it down. Call it straight away, even for restart and shut down: this tool asks the user and waits for their yes itself, so never ask first. To only turn the display off use lock_screen.',
        { action: { type: 'string', enum: ['sleep', 'restart', 'shut down'] } }, ['action']),
      run: async ({ action }) => {
        if (action === 'sleep') { setTimeout(() => run('pmset', ['sleepnow']).catch(() => {}), 1500).unref?.(); return 'Going to sleep.'; } // after the reply is said
        const verb = { restart: 'restart', 'shut down': 'shut down' }[action];
        if (!verb) throw new Error('Sleep, restart or shut down?');
        // System Events asks apps to quit first, so unsaved work can still say so; nothing is forced.
        return confirm(`${verb === 'restart' ? 'Restart' : 'Shut down'} the Mac.`, async () => { await osa(`tell application "System Events" to ${verb}`); return verb === 'restart' ? 'Restarting.' : 'Shutting down.'; },
          async () => 'mac', `Shall I ${verb} the Mac now?`);
      },
    },
    arrange_window: {
      group: 'system',
      def: fn('arrange_window', 'Move and size an app\'s front window: left or right half, top or bottom half, a corner, full (the whole screen, not a separate full-screen space) or centre. For "Chrome on the left and WhatsApp on the right" call it once per app. No app = the app in front.',
        { app: { type: 'string' }, position: { type: 'string', enum: ['left', 'right', 'top', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right', 'full', 'center'] } }, ['position']),
      run: async ({ app, position }) => {
        let name = app ? matchApp(app, await running()) : await frontApp();
        if (!name) { // not open yet: open it and wait for its window
          if (/[\/\\]/.test(app)) throw new Error('Say the name of the app, not a path: I do not start programs by location.'); // as in open_app
          await run('open', ['-a', SAID[String(app).toLowerCase().trim()] || app]);
          for (let i = 0; i < 16 && !name; i++) { await sleep(250); name = matchApp(app, await running()); }
          if (!name) throw new Error(`I could not open ${app}.`);
          await sleep(800);
        }
        const [x, y, w, h] = placement(position, await usableArea());
        await osa(`on run argv
tell application "System Events" to tell application process (item 1 of argv)
  if (count of windows) is 0 then error "no window"
  set position of window 1 to {(item 2 of argv) as integer, (item 3 of argv) as integer}
  set size of window 1 to {(item 4 of argv) as integer, (item 5 of argv) as integer}
end tell
end run`, name, String(x), String(y), String(w), String(h)).catch((e) => { throw new Error(/no window/.test(e.message) ? `${name} has no window open.` : e.message); });
        return `${name} ${position === 'full' ? 'fills the screen' : position === 'center' ? 'is in the centre' : `is on the ${position.replace('-', ' ')}`}.`;
      },
    },
  };
};
module.exports.placement = placement;
module.exports.matchApp = matchApp;
