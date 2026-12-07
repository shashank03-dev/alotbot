import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import {
  browserPid, defaultMeetDeps, MEET_ADMIT_MS, MEET_ATTEMPTS, MEET_BACKOFF_MS, MEET_CHANNELS, MEET_DROPS, MEET_FAILURES, MEET_LOAD_MS,
  MEET_LOST_CHECKS, MEET_PAGE_MS, MEET_WATCH_MS, MeetBot, type MeetContext, type MeetDeps, MeetError, meetLaunchOptions, type MeetPage,
  meetProfile, type MeetSnapshot, meetState, openMeetBrowser, parseMeetLink,
} from '../src/overlay/meet.ts';
import { mock } from './helpers.ts';

const URL_ = 'https://meet.google.com/abc-defg-hij';

test('parseMeetLink: a Meet link or code becomes its canonical URL; anything else is refused', () => {
  for (const ok of [URL_, 'meet.google.com/abc-defg-hij', 'http://meet.google.com/ABC-DEFG-HIJ/', 'abc-defg-hij', ' ABC-DEFG-HIJ ', `${URL_}?authuser=1&pli=1`, `${URL_}#x`]) {
    assert.equal(parseMeetLink(ok), URL_, ok);
  }
  for (const bad of [undefined, 5, '', '   ', 'x'.repeat(301), 'https://meet.google.com.evil.com/abc-defg-hij', 'https://evil.com/meet.google.com/abc-defg-hij',
    'https://meet.google.com/abc-defg', 'https://meet.google.com/lookup/abc', 'ftp://meet.google.com/abc-defg-hij', 'https://user@meet.google.com/abc-defg-hij',
    'https://u:p@meet.google.com/abc-defg-hij', 'https://meet.google.com:444/abc-defg-hij', 'https://zoom.us/j/123', 'javascript:alert(1)', 'http://[', 'abc-defg-hij-k']) {
    assert.throws(() => parseMeetLink(bad), (e: Error) => e instanceof MeetError && /Paste a Google Meet link/.test(e.message), String(bad));
  }
});

test('meetProfile: ALOTBOT_MEET_PROFILE (absolute) or meet-profile in the data folder', () => {
  assert.equal(meetProfile({}, '/data'), path.join('/data', 'meet-profile'));
  assert.equal(meetProfile({ ALOTBOT_MEET_PROFILE: '  ' }, '/data'), path.join('/data', 'meet-profile'));
  assert.equal(meetProfile({ ALOTBOT_MEET_PROFILE: ' /p/bot/../meet ' }, '/data'), '/p/meet');
  assert.throws(() => meetProfile({ ALOTBOT_MEET_PROFILE: 'relative/dir' }, '/data'), /must be the full path/);
});

test('launch options: headed, English, fake devices allowed, not muted; a channel only when given', () => {
  const o = meetLaunchOptions('chrome');
  assert.equal(o.channel, 'chrome');
  assert.equal(o.headless, false);
  assert.equal(o.locale, 'en-US');
  assert.deepEqual(o.ignoreDefaultArgs, ['--mute-audio']);
  assert.ok(o.args.includes('--use-fake-ui-for-media-stream') && o.args.includes('--lang=en-US'));
  assert.equal('channel' in meetLaunchOptions(undefined), false);
  assert.deepEqual(MEET_CHANNELS, ['chrome', 'msedge', undefined]);
});

const snap = (text: string, labels: string[] = [], url = URL_): MeetSnapshot => ({ url, text, labels });
const SCREENS: Record<string, MeetSnapshot> = {
  prejoin: snap('Ready to join?\nAsk to join', ['Your name', 'Turn off camera (⌘ + e)']),
  lobby: snap('Asking to be let in…'),
  in: snap('', ['Turn off microphone', 'Leave call']),
  lost: snap('You lost your network connection. Trying to reconnect.', ['Leave call']),
  removed: snap("You've been removed from the meeting"),
  cant: snap("You can't join this video call\nReturn to home screen"),
  left: snap('You left the meeting\nRejoin'),
  loading: snap(''),
};

test('meetState reads each screen of Meet (and Google) from its words', () => {
  const cases: [MeetSnapshot, string][] = [
    [snap('Email or phone', [], 'https://accounts.google.com/v3/signin/identifier?x'), 'signin'],
    [snap('', [], 'https://www.google.com/sorry/index?continue=x'), 'captcha'],
    [snap('Our systems have detected unusual traffic'), 'captcha'],
    [SCREENS.in, 'in-call'],
    [SCREENS.lost, 'lost'],
    [SCREENS.removed, 'removed'],
    [snap('Someone in the call denied your request to join'), 'denied'],
    [snap('No one responded to your request to join the call'), 'denied'],
    [snap('Too many requests. Try again later.'), 'rate-limited'],
    [SCREENS.cant, 'cant-join'],
    [snap('Check your meeting code'), 'cant-join'],
    [SCREENS.left, 'left'],
    [snap('The call has ended'), 'left'],
    [SCREENS.lobby, 'lobby'],
    [snap("You'll join the call when someone lets you in"), 'lobby'],
    [snap('Sign in to join this call'), 'signin'],
    [SCREENS.prejoin, 'prejoin'],
    [snap("What's your name?"), 'prejoin'],
    [snap('', ['Your name']), 'prejoin'],
    [SCREENS.loading, 'loading'],
    [snap('', [], 'not a url'), 'loading'],
  ];
  for (const [s, want] of cases) assert.equal(meetState(s), want, JSON.stringify(s));
  // Only being refused or removed (and Google's walls) end a join for good.
  assert.deepEqual(Object.entries(MEET_FAILURES).filter(([, f]) => f!.retry).map(([k]) => k), ['rate-limited', 'left']);
});

test('browserPid: the profile\'s main process, never a helper or another profile', () => {
  const ps = [
    '  11 /Apps/Chrome --type=renderer --user-data-dir=/p/meet-profile',
    '  12 /Apps/Chrome --user-data-dir=/p/meet-profile2 --x',
    '  13 /Apps/Chrome --user-data-dir=/p/meet-profile --remote-debugging-pipe',
    'junk',
  ].join('\n');
  assert.equal(browserPid(ps, '/p/meet-profile'), 13);
  assert.equal(browserPid(ps, '/p/meet-profile2'), 12);
  assert.equal(browserPid('  9 /Apps/Chrome --user-data-dir=/a b/c', '/a b/c'), 9);
  assert.equal(browserPid(ps, '/other'), null);
});

test('openMeetBrowser: the first installed browser, a clear error for anything else, and when none is installed', async () => {
  const tried: (string | undefined)[] = [];
  const ctx = {} as MeetContext;
  const missing = (c: string | undefined) => new Error(c ? `Chromium distribution '${c}' is not found` : "Executable doesn't exist at /x");
  assert.equal(await openMeetBrowser('/p', { launch: async (_p, o) => { tried.push(o.channel); if (o.channel === 'chrome') throw missing('chrome'); return ctx; } }), ctx);
  assert.deepEqual(tried, ['chrome', 'msedge']);
  await assert.rejects(openMeetBrowser('/p', { launch: async (_p, o) => { throw missing(o.channel); } }), /needs Google Chrome/);
  await assert.rejects(openMeetBrowser('/p', { launch: async () => { throw new Error('ProcessSingleton: profile in use\nmore'); } }), (e: Error) => e instanceof MeetError && e.message === "The bot's browser didn't open: ProcessSingleton: profile in use");
});

test('the default deps: real ps (and no ps), a real timer and clock, and Playwright\'s launch', async () => {
  assert.equal(await defaultMeetDeps.pidOf(`/no/such/profile-${process.pid}`), null);
  const PATH = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    assert.equal(await defaultMeetDeps.pidOf('/x'), null);
  } finally {
    process.env.PATH = PATH;
  }
  const t = Date.now();
  await defaultMeetDeps.sleep(5);
  assert.ok(defaultMeetDeps.now() >= t + 4);
  await assert.rejects(defaultMeetDeps.launch(path.join(os.tmpdir(), 'none'), { ...meetLaunchOptions('no-such-channel'), headless: true }), /no-such-channel/);
});

// ---------- the bot against a fake Meet page ----------

class FakePage implements MeetPage {
  screen: MeetSnapshot = SCREENS.prejoin;
  closed = false;
  hang = false;
  gotoFails = 0;
  evals: string[] = [];
  clicks: string[] = [];
  fills: string[] = [];
  crash: (() => void) | null = null;
  onClick: (sel: string) => void = () => {};
  async goto() {
    if (this.gotoFails-- > 0) throw new Error('net::ERR_INTERNET_DISCONNECTED\nCall log');
  }
  evaluate(js: string): Promise<unknown> {
    this.evals.push(js);
    if (this.hang) return new Promise(() => {});
    if (js.startsWith('({ url')) return this.closed ? Promise.reject(new Error('Target closed')) : Promise.resolve(this.screen);
    return this.closed ? Promise.reject(new Error('Target closed')) : Promise.resolve(undefined);
  }
  async fill(_sel: string, v: string) {
    this.fills.push(v);
  }
  async click(sel: string) {
    this.clicks.push(sel);
    this.onClick(sel);
    if (/Turn on microphone|Leave call/.test(sel)) throw new Error('not there');
  }
  on(_e: 'crash', fn: () => void) {
    this.crash = fn;
  }
  isClosed() {
    return this.closed;
  }
  async close() {
    this.closed = true;
  }
}

class FakeContext implements MeetContext {
  made: FakePage[] = [];
  scripts: string[] = [];
  closed = 0;
  onClose: (() => void) | null = null;
  next: () => FakePage = () => new FakePage();
  initFails = false;
  pages() {
    return this.made;
  }
  async newPage() {
    const p = this.next();
    this.made.push(p);
    return p;
  }
  async addInitScript(s: string) {
    if (this.initFails) throw new Error('boom');
    this.scripts.push(s);
  }
  on(_e: 'close', fn: () => void) {
    this.onClose = fn;
  }
  async close() {
    this.closed++;
  }
}

/** Fake deps: sleeping moves a fake clock and yields to the event loop. */
function fakeDeps(ctx: FakeContext, pid: number | null = 4242) {
  const d = {
    t: 0,
    slept: [] as number[],
    profiles: [] as string[],
    launch: async (p: string) => {
      d.profiles.push(p);
      return ctx;
    },
    pidOf: async () => pid,
    sleep: (ms: number) => {
      // A page's answer races a wait that is not part of the timeline: it ends soon, without moving the clock.
      if (ms === MEET_PAGE_MS) return new Promise<void>((r) => setTimeout(r, 1));
      d.slept.push(ms);
      d.t += ms;
      return new Promise<void>((r) => setImmediate(r));
    },
    now: () => d.t,
  };
  return d satisfies MeetDeps;
}

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 2000 && !ok(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(ok(), what);
};

/** A bot that is in the meeting, on a fake page that let it in on its first ask. */
async function joined(ctx = new FakeContext(), deps = fakeDeps(ctx)) {
  const page = new FakePage();
  ctx.next = () => page;
  page.onClick = (sel) => {
    if (/Ask to join/.test(sel)) page.screen = SCREENS.lobby;
  };
  const bot = new MeetBot('/p/meet', deps);
  const statuses: string[] = [];
  const ended: string[] = [];
  bot.onStatus = (s) => statuses.push(s);
  bot.onEnded = (w) => ended.push(w);
  const joining = bot.join(URL_, 'Ani');
  await until(() => statuses.includes('Waiting for someone in the meeting to let the bot in'), 'in the lobby');
  page.screen = SCREENS.in;
  assert.equal(await joining, 4242);
  return { bot, page, ctx, deps, statuses, ended };
}

test('join: name, camera off, ask, wait in the lobby, then in (microphone on); the voice goes into the page', async () => {
  const { bot, page, ctx, deps, statuses } = await joined();
  assert.deepEqual(deps.profiles, ['/p/meet']);
  assert.equal(ctx.scripts.length, 1);
  assert.match(ctx.scripts[0], /getUserMedia/);
  assert.deepEqual(page.fills, ['Ani']);
  assert.deepEqual(page.clicks.slice(0, 2).map((c) => /camera/.test(c) ? 'camera' : 'join'), ['camera', 'join']);
  assert.match(page.clicks[2], /Turn on microphone/);
  assert.deepEqual(statuses, ['Opening Google Meet', 'Waiting for someone in the meeting to let the bot in', 'In the meeting']);
  assert.equal(bot.live, true);
  const h = bot.play(new Float32Array([0, 0.5]), 10.06, 10);
  assert.match(page.evals.at(-1)!, /^window\.__alotbot && window\.__alotbot\.play\(1, "AAD/);
  assert.match(page.evals.at(-1)!, /, 10\.06, 10\)$/);
  h.stop();
  assert.equal(page.evals.at(-1), 'window.__alotbot && window.__alotbot.stop(1)');
  // A page that died mid-play is not an error.
  page.closed = true;
  bot.play(new Float32Array([0]), 1, 1).stop();
  page.closed = false;
  await bot.leave();
  assert.ok(page.clicks.some((c) => /Leave call/.test(c)));
  assert.equal(ctx.closed, 1);
  assert.equal(bot.live, false);
  // Out of the meeting the voice goes nowhere, and leaving again does nothing.
  const before = page.evals.length;
  bot.play(new Float32Array([0]), 1, 1).stop();
  assert.equal(page.evals.length, before);
  await bot.leave();
  assert.equal(ctx.closed, 1);
});

test('join: a page that does not open is tried again with a growing wait, then given up', async () => {
  const ctx = new FakeContext();
  const page = new FakePage();
  page.gotoFails = 99;
  ctx.next = () => page;
  const deps = fakeDeps(ctx);
  const bot = new MeetBot('/p', deps);
  const statuses: string[] = [];
  bot.onStatus = (s) => statuses.push(s);
  await assert.rejects(bot.join(URL_, 'Ani'), /Google Meet didn't open \(net::ERR_INTERNET_DISCONNECTED\)\./);
  assert.deepEqual(deps.slept, [MEET_BACKOFF_MS, MEET_BACKOFF_MS * 2]);
  assert.equal(statuses.filter((s) => /Trying again/.test(s)).length, MEET_ATTEMPTS - 1);
  assert.match(statuses[1], /Trying again \(2 of 3\)/);
  assert.equal(ctx.closed, 1);
  // One failed load, then it works.
  const ctx2 = new FakeContext();
  const p2 = new FakePage();
  p2.gotoFails = 1;
  p2.screen = SCREENS.in;
  ctx2.next = () => p2;
  const bot2 = new MeetBot('/p', fakeDeps(ctx2));
  assert.equal(await bot2.join(URL_, 'Ani'), 4242);
  await bot2.leave();
});

test('join: Google\'s walls and refusals end it at once with what to do', async () => {
  for (const [screen, why] of [
    [SCREENS.cant, /can't join this call: check the link/],
    [snap('', [], 'https://accounts.google.com/signin'), /signed in to a Google account.*npm run meet:signin/],
    [snap('unusual traffic'), /robot check/],
    [snap('Someone in the call denied your request to join'), /Nobody in the meeting let the bot in/],
  ] as [MeetSnapshot, RegExp][]) {
    const ctx = new FakeContext();
    const page = new FakePage();
    page.screen = screen;
    ctx.next = () => page;
    const deps = fakeDeps(ctx);
    await assert.rejects(new MeetBot('/p', deps).join(URL_, 'Ani'), why);
    assert.deepEqual(deps.slept, [], 'no retry');
    assert.equal(ctx.closed, 1);
  }
});

test('join: rate limited backs off and tries again', async () => {
  const ctx = new FakeContext();
  const page = new FakePage();
  page.screen = snap('Too many requests');
  ctx.next = () => page;
  const deps = fakeDeps(ctx);
  await assert.rejects(new MeetBot('/p', deps).join(URL_, 'Ani'), /limiting joins/);
  assert.deepEqual(deps.slept, [MEET_BACKOFF_MS, MEET_BACKOFF_MS * 2]);
});

test('join: nobody lets it in in time (no retry); a join screen that never comes is retried; asking again when the click didn\'t take', async () => {
  const ctx = new FakeContext();
  const page = new FakePage();
  ctx.next = () => page;
  page.onClick = (sel) => {
    if (/Ask to join/.test(sel)) page.screen = SCREENS.lobby;
  };
  const deps = fakeDeps(ctx);
  await assert.rejects(new MeetBot('/p', deps).join(URL_, 'Ani'), /Nobody let the bot in within 2 minutes/);
  assert.ok(deps.t >= MEET_ADMIT_MS && deps.t < MEET_ADMIT_MS + MEET_LOAD_MS);
  assert.equal(page.clicks.filter((c) => /Ask to join/.test(c)).length, 1);

  const ctx2 = new FakeContext();
  const stuck = new FakePage();
  stuck.screen = SCREENS.loading;
  ctx2.next = () => stuck;
  const deps2 = fakeDeps(ctx2);
  await assert.rejects(new MeetBot('/p', deps2).join(URL_, 'Ani'), /didn't show its join screen in time/);
  assert.equal(deps2.slept.filter((ms) => ms === MEET_BACKOFF_MS || ms === MEET_BACKOFF_MS * 2).length, 2);

  const ctx3 = new FakeContext();
  const deaf = new FakePage(); // its join button does nothing
  ctx3.next = () => deaf;
  const deps3 = fakeDeps(ctx3);
  const bot3 = new MeetBot('/p', deps3);
  const j = bot3.join(URL_, 'Ani');
  await until(() => deaf.clicks.filter((c) => /Ask to join/.test(c)).length === 2, 'asked again');
  deaf.screen = SCREENS.in;
  await j;
  await bot3.leave();
});

test('join: a page that stops answering, a failed setup, no browser process, and leaving or closing the window mid-join', async () => {
  const ctx = new FakeContext();
  const hung = new FakePage();
  hung.hang = true;
  ctx.next = () => hung;
  const deps = fakeDeps(ctx);
  await assert.rejects(new MeetBot('/p', deps).join(URL_, 'Ani'), /The Meet page failed \(timed out\)/);

  const bad = new FakeContext();
  bad.initFails = true;
  await assert.rejects(new MeetBot('/p', fakeDeps(bad)).join(URL_, 'Ani'), (e: Error) => e instanceof MeetError && e.message === "Couldn't join the Google Meet: boom");
  assert.equal(bad.closed, 1);

  const ghost = new FakeContext();
  ghost.next = () => Object.assign(new FakePage(), { screen: SCREENS.in });
  await assert.rejects(new MeetBot('/p', fakeDeps(ghost, null)).join(URL_, 'Ani'), /its browser could not be found/);
  assert.equal(ghost.closed, 1);

  const ctx2 = new FakeContext();
  const lobby = new FakePage();
  lobby.screen = SCREENS.lobby;
  ctx2.next = () => lobby;
  const bot = new MeetBot('/p', fakeDeps(ctx2));
  const j = bot.join(URL_, 'Ani');
  await until(() => lobby.evals.length > 2, 'waiting');
  await bot.leave();
  await assert.rejects(j, /Stopped joining/);
  assert.equal(ctx2.closed, 1, 'closed once');

  const ctx3 = new FakeContext();
  const lobby3 = new FakePage();
  lobby3.screen = SCREENS.lobby;
  ctx3.next = () => lobby3;
  const bot3 = new MeetBot('/p', fakeDeps(ctx3));
  const ended: string[] = [];
  bot3.onEnded = (w) => ended.push(w);
  const j3 = bot3.join(URL_, 'Ani');
  await until(() => lobby3.evals.length > 2, 'waiting');
  ctx3.onClose!();
  await assert.rejects(j3, /The bot's browser was closed/);
  assert.deepEqual(ended, ["The bot's browser was closed."]);

  // Closed while the browser was still opening.
  const ctx4 = new FakeContext();
  const bot4 = new MeetBot('/p', { ...fakeDeps(ctx4), launch: async () => { void bot4.leave(); return ctx4; } });
  await assert.rejects(bot4.join(URL_, 'Ani'), /Stopped joining/);

  // Closed during the wait before trying again.
  const ctx5 = new FakeContext();
  const p5 = new FakePage();
  p5.gotoFails = 9;
  ctx5.next = () => p5;
  const d5 = fakeDeps(ctx5);
  const bot5 = new MeetBot('/p', { ...d5, sleep: (ms) => { void bot5.leave(); return d5.sleep(ms); } });
  await assert.rejects(bot5.join(URL_, 'Ani'), /Stopped joining/);
});

test('in the meeting: a drop it can\'t ride out rejoins; a crash rejoins on a new page; being removed ends it', async () => {
  const { bot, page, ctx, deps, statuses, ended } = await joined();
  // Meet reconnecting on its own for a moment is left alone.
  page.screen = SCREENS.lost;
  await until(() => deps.slept.filter((ms) => ms === MEET_WATCH_MS).length >= MEET_LOST_CHECKS - 1, 'watched');
  page.screen = SCREENS.in;
  const n = deps.slept.length;
  await until(() => deps.slept.length > n + 2, 'still watching');
  assert.equal(statuses.at(-1), 'In the meeting');
  // Lost for good: rejoin.
  const ins = () => statuses.filter((s) => s === 'In the meeting').length;
  page.screen = SCREENS.lost;
  await until(() => statuses.includes(`Lost the meeting: rejoining (1 of ${MEET_DROPS})…`), 'rejoining');
  page.screen = SCREENS.in;
  await until(() => ins() === 2, 'back in');
  // The page crashed: a new one.
  const fresh = new FakePage();
  fresh.screen = SCREENS.in;
  ctx.next = () => fresh;
  page.closed = true;
  page.crash!();
  page.crash!(); // a second report about a page already let go of
  await until(() => ins() === 3 && fresh.evals.length > 0, 'rejoined on a new page');
  assert.equal(bot.live, true);
  // Left the meeting (Meet's own "You left"): rejoin at once.
  fresh.screen = SCREENS.left;
  await until(() => /rejoining \(3 of 3\)/.test(statuses.join('|')), 'rejoin 3');
  fresh.screen = SCREENS.in;
  await until(() => ins() === 4, 'in');
  fresh.screen = SCREENS.removed;
  await until(() => ended.length === 1, 'ended');
  assert.deepEqual(ended, ['Someone removed the bot from the meeting.']);
  assert.equal(ctx.closed, 1);
  assert.equal(bot.live, false);
  await bot.leave();
  assert.equal(ctx.closed, 1);
});

test('in the meeting: more drops than allowed, or a rejoin that fails, gives up and closes the browser', async () => {
  const a = await joined();
  const ins = () => a.statuses.filter((s) => s === 'In the meeting').length;
  for (let i = 1; i <= MEET_DROPS; i++) {
    a.page.screen = SCREENS.left;
    await until(() => a.statuses.includes(`Lost the meeting: rejoining (${i} of ${MEET_DROPS})…`), `drop ${i}`);
    a.page.screen = SCREENS.in;
    await until(() => ins() === i + 1, `back ${i}`);
  }
  a.page.screen = SCREENS.left;
  await until(() => a.ended.length === 1, 'gave up');
  assert.deepEqual(a.ended, [`The bot lost the meeting ${MEET_DROPS} times and stopped trying.`]);
  assert.equal(a.ctx.closed, 1);

  const b = await joined();
  b.page.screen = SCREENS.left;
  await until(() => b.statuses.some((s) => /rejoining/.test(s)), 'rejoining');
  b.page.screen = SCREENS.cant;
  await until(() => b.ended.length === 1, 'gave up');
  assert.match(b.ended[0], /^The bot couldn't get back into the meeting: Google Meet says the bot can't join/);
  assert.equal(b.ctx.closed, 1);

  // Left while sleeping between checks: the watch stops quietly.
  const c = await joined();
  await c.bot.leave();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(c.ended, []);
});

// ---------- the real browser, against a page that acts like Meet ----------

const FAKE_MEET = `<!doctype html><title>Meet</title><body>
<div id="screen"><p>Ready to join?</p><input aria-label="Your name"><button aria-label="Turn off camera (⌘ + e)">cam</button><button>Ask to join</button></div>
<script>
const screen = document.getElementById('screen');
window.heard = 0;
window.tracks = null;
document.querySelector('button:last-of-type').onclick = async () => {
  window.name_ = document.querySelector('input').value;
  screen.innerHTML = '<p>Asking to be let in…</p>';
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
  window.tracks = stream.getTracks().map((t) => t.kind).sort().join(',');
  const ctx = new AudioContext();
  const an = ctx.createAnalyser();
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  setInterval(() => { an.getFloatTimeDomainData(buf); for (const v of buf) window.heard = Math.max(window.heard, Math.abs(v)); }, 20);
  setTimeout(() => { screen.innerHTML = '<button aria-label="Leave call">leave</button>'; }, 300);
};
</script>`;

test('real Chromium: joins a Meet-like page, its microphone carries the bot\'s voice, and leaving ends the browser process', async () => {
  const srv = await mock((_req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(FAKE_MEET);
  });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'alotbot-meet-'));
  const pages: any[] = [];
  const bot = new MeetBot(profile, {
    ...defaultMeetDeps,
    launch: async (p, o) => {
      const ctx = await chromium.launchPersistentContext(p, { ...o, headless: true });
      ctx.on('page', (pg) => pages.push(pg));
      pages.push(...ctx.pages());
      return ctx as unknown as MeetContext;
    },
  });
  try {
    const pid = await bot.join(srv.url, 'Ani');
    assert.ok(pid > 0);
    process.kill(pid, 0); // the real process is there
    const page = pages[0];
    assert.equal(await page.evaluate('window.name_'), 'Ani');
    assert.equal(await page.evaluate('window.tracks'), 'audio,video');
    assert.equal(await page.evaluate('window.heard'), 0, 'silent until the bot speaks');
    // Half a second of a loud tone, on the server clock.
    const tone = new Float32Array(12_000).map((_, i) => 0.5 * Math.sin(i / 3));
    bot.play(tone, 1.06, 1);
    for (let i = 0; i < 100 && (await page.evaluate('window.heard')) < 0.3; i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok((await page.evaluate('window.heard')) > 0.3, 'the page microphone carried the voice');
    await bot.leave();
    let gone = false;
    for (let i = 0; i < 100 && !gone; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        gone = true;
      }
    }
    assert.ok(gone, 'no browser process left behind');
  } finally {
    await bot.leave();
    await srv.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('best-effort steps that fail never stop a join, and a page or browser that fails to close is still let go of', async () => {
  const ctx = new FakeContext();
  ctx.close = async () => {
    ctx.closed++;
    throw new Error('already gone');
  };
  const page = new FakePage();
  page.fill = async () => { throw new Error('no name field'); };
  page.click = async (sel: string) => {
    page.clicks.push(sel);
    if (/Ask to join/.test(sel)) page.screen = SCREENS.in;
    throw new Error('not there');
  };
  page.close = async () => { throw new Error('dead'); };
  ctx.next = () => page;
  const bot = new MeetBot('/p', fakeDeps(ctx)); // its onEnded is left as it is
  await bot.join(URL_, 'Ani');
  assert.equal(bot.live, true);
  // The page crashes (and can't even be closed): a new page.
  const fresh = new FakePage();
  fresh.screen = SCREENS.in;
  ctx.next = () => fresh;
  page.crash!();
  await until(() => fresh.evals.length > 0, 'rejoined on a new page');
  // That one stops answering: never reused, another new page.
  const third = new FakePage();
  third.screen = SCREENS.in;
  ctx.next = () => third;
  fresh.evaluate = () => Promise.reject(new Error('Target crashed'));
  fresh.close = async () => {
    fresh.closed = true;
    throw new Error('dead');
  };
  await until(() => third.evals.length > 0, 'rejoined on a third page');
  assert.equal(fresh.closed, true, 'the page that stopped answering was closed');
  third.screen = SCREENS.removed;
  await until(() => !bot.live, 'ended');
  assert.equal(bot.status, 'Someone removed the bot from the meeting.');
  assert.equal(ctx.closed, 1);
});
