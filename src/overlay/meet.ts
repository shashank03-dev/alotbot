// A bot that joins a Google Meet as a participant, in its own Chrome window on a dedicated profile. The meeting hears
// the bot through a microphone made inside the page from the bot's voice; the Mac app hears the meeting by capturing
// that browser's sound (ScreenCaptureKit, by its process id), as it does for any meeting app.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { floatTo16, SAMPLE_RATE, toBase64 } from '../../public/core.js';

export const MEET_HOST = 'meet.google.com';
/** How the meeting is named to the app and the bot. */
export const MEET_APP = 'Google Meet';
const CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

/** Join attempts per try (the first join, or one rejoin), and the wait before the 2nd (doubling after). */
export const MEET_ATTEMPTS = 3;
export const MEET_BACKOFF_MS = 2000;
/** Times the bot rejoins after losing the meeting before it gives up. */
export const MEET_DROPS = 3;
/** Meet must show its join screen this soon after the page opens. */
export const MEET_LOAD_MS = 45_000;
/** Someone must let the bot in this soon. */
export const MEET_ADMIT_MS = 120_000;
export const MEET_POLL_MS = 1000;
/** While in the meeting, its page is checked this often. */
export const MEET_WATCH_MS = 2000;
/** Checks in a row out of the meeting (Meet may be reconnecting on its own) before the bot rejoins. */
export const MEET_LOST_CHECKS = 5;
/** A page that doesn't answer this soon is treated as crashed. */
export const MEET_PAGE_MS = 5000;

/** A join failed: why, in words for the user, and whether trying again could help. */
export class MeetError extends Error {
  readonly retry: boolean;
  constructor(message: string, retry = false) {
    super(message);
    this.retry = retry;
  }
}

const BAD_LINK = 'Paste a Google Meet link, like https://meet.google.com/abc-defg-hij.';

/** A Google Meet link (or just its code) as https://meet.google.com/<code>. Anything else throws. */
export function parseMeetLink(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.length > 300) throw new MeetError(BAD_LINK);
  if (CODE.test(s.toLowerCase())) return `https://${MEET_HOST}/${s.toLowerCase()}`;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`);
  } catch {
    throw new MeetError(BAD_LINK);
  }
  const code = u.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (!['https:', 'http:'].includes(u.protocol) || u.hostname !== MEET_HOST || u.port || u.username || u.password || !CODE.test(code)) {
    throw new MeetError(BAD_LINK);
  }
  return `https://${MEET_HOST}/${code}`;
}

/** The Chrome profile the bot joins with: ALOTBOT_MEET_PROFILE, or meet-profile in the app's data folder. */
export function meetProfile(env: Record<string, string | undefined>, dataDir: string): string {
  const set = env.ALOTBOT_MEET_PROFILE?.trim();
  if (!set) return path.join(dataDir, 'meet-profile');
  if (!path.isAbsolute(set)) throw new MeetError('ALOTBOT_MEET_PROFILE must be the full path of a folder for the bot\'s Chrome profile.');
  return path.resolve(set);
}

/**
 * Meet in English (its screens are read by their words), the fake camera and microphone allowed without a prompt (the
 * page's microphone is replaced with the bot's voice; the camera is turned off before joining), sound played even
 * without a click, and not muted: the Mac app captures what this browser plays.
 */
export function meetLaunchOptions(channel: string | undefined) {
  return {
    headless: false,
    ...(channel ? { channel } : {}),
    locale: 'en-US',
    args: ['--lang=en-US', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    ignoreDefaultArgs: ['--mute-audio'],
    permissions: ['microphone', 'camera'],
    viewport: { width: 1024, height: 720 },
    acceptDownloads: false,
    timeout: 30_000,
  };
}
export type MeetLaunchOptions = ReturnType<typeof meetLaunchOptions>;

/** Browsers tried in order: Google Chrome (Google sign-in works there), Microsoft Edge, then Playwright's Chromium. */
export const MEET_CHANNELS: (string | undefined)[] = ['chrome', 'msedge', undefined];

/**
 * Runs in the Meet page before its own scripts: the microphone Meet asks for is a stream the bot's voice is played
 * into. `play` schedules 24 kHz PCM16 at a time on the server's clock; `stop` cuts one piece short.
 */
export const MEET_AUDIO_SCRIPT = `(() => {
  if (window.__alotbot || !navigator.mediaDevices) return;
  const ctx = new AudioContext();
  const out = ctx.createMediaStreamDestination();
  const live = new Map();
  let offset = null;
  window.__alotbot = {
    play(id, b64, when, now) {
      if (ctx.state !== 'running') ctx.resume();
      const bin = atob(b64);
      const n = bin.length >> 1;
      if (!n) return;
      const buf = ctx.createBuffer(1, n, ${SAMPLE_RATE});
      const ch = buf.getChannelData(0);
      for (let i = 0; i < n; i++) {
        const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
        ch[i] = (v >= 0x8000 ? v - 0x10000 : v) / 32768;
      }
      const t = ctx.currentTime - now;
      if (offset === null || Math.abs(t - offset) > 0.25) offset = t;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(out);
      src.onended = () => live.delete(id);
      src.start(Math.max(ctx.currentTime, when + offset));
      live.set(id, src);
    },
    stop(id) {
      const s = live.get(id);
      live.delete(id);
      try { s && s.stop(); } catch {}
    },
  };
  const md = navigator.mediaDevices;
  const real = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => {
    if (!c || !c.audio) return real(c);
    if (ctx.state !== 'running') ctx.resume();
    const stream = new MediaStream(out.stream.getAudioTracks().map((t) => t.clone()));
    if (c.video) for (const t of (await real({ video: c.video })).getVideoTracks()) stream.addTrack(t);
    return stream;
  };
})();`;

/** What the page shows: its address, its text and its labelled controls. */
export interface MeetSnapshot {
  url: string;
  text: string;
  labels: string[];
}
const SNAPSHOT_JS = `({ url: location.href, text: (document.body ? document.body.innerText : '').slice(0, 20000),
  labels: [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).slice(0, 500) })`;

export type MeetState =
  | 'in-call' | 'lost' | 'prejoin' | 'lobby' | 'loading'
  | 'signin' | 'captcha' | 'cant-join' | 'denied' | 'removed' | 'left' | 'rate-limited';

/** Which screen of Meet (or Google) the page is on, read from its words (Meet is opened in English). */
export function meetState(s: MeetSnapshot): MeetState {
  let host = '';
  try {
    host = new URL(s.url).hostname;
  } catch {
    // not a URL: judged by its text
  }
  const text = s.text;
  if (host === 'accounts.google.com') return 'signin';
  if (/google\.com\/sorry/.test(s.url) || /unusual traffic|not a robot|captcha/i.test(text)) return 'captcha';
  if (s.labels.some((l) => /^leave call\b/i.test(l))) return /lost your network|trying to reconnect|reconnecting/i.test(text) ? 'lost' : 'in-call';
  if (/removed you from|been removed from/i.test(text)) return 'removed';
  if (/denied your request|request to join was denied|no one responded to your request/i.test(text)) return 'denied';
  if (/too many requests|try again later/i.test(text)) return 'rate-limited';
  if (/can.t join this (video )?call|check your meeting code|meeting code (is )?(invalid|not valid)/i.test(text)) return 'cant-join';
  if (/you left the (meeting|call)|the call has ended|meeting has ended|you.ve left the call/i.test(text)) return 'left';
  if (/asking to (be let in|join)|lets you in|let you in soon|waiting for the host/i.test(text)) return 'lobby';
  if (/sign in to (join|continue)|sign in with your google account/i.test(text)) return 'signin';
  if (/ready to join|join now|ask to join|what.s your name/i.test(text) || s.labels.some((l) => /^your name$/i.test(l))) return 'prejoin';
  return 'loading';
}

const SIGNIN = 'Run `npm run meet:signin` (see the README), sign the bot\'s Google account in, then try again.';
/** Screens that end a join: what to tell the user, and whether trying again could help. */
export const MEET_FAILURES: Partial<Record<MeetState, { message: string; retry: boolean }>> = {
  signin: { message: `Google wants the bot's browser signed in to a Google account to join this meeting. ${SIGNIN}`, retry: false },
  captcha: { message: 'Google showed the bot\'s browser a robot check, so it can\'t join now. Wait a while, or pass the check with `npm run meet:signin`.', retry: false },
  'cant-join': { message: `Google Meet says the bot can't join this call: check the link, ask the host to allow guests, or sign the bot in. ${SIGNIN}`, retry: false },
  denied: { message: 'Nobody in the meeting let the bot in.', retry: false },
  removed: { message: 'Someone removed the bot from the meeting.', retry: false },
  'rate-limited': { message: 'Google is limiting joins from the bot\'s browser right now.', retry: true },
  left: { message: 'The bot is no longer in the meeting.', retry: true },
};

/** The bot browser's main process: the one started with this profile that is not one of its helpers. */
export function browserPid(ps: string, profile: string): number | null {
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && `${m[2]} `.includes(`--user-data-dir=${profile} `) && !/\s--type=/.test(m[2])) return Number(m[1]);
  }
  return null;
}

/** The parts of a Playwright page the bot uses (tests give fakes). */
export interface MeetPage {
  goto(url: string, o: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
  evaluate(js: string): Promise<unknown>;
  fill(selector: string, value: string, o: { timeout: number }): Promise<void>;
  click(selector: string, o: { timeout: number }): Promise<void>;
  on(event: 'crash', fn: () => void): unknown;
  isClosed(): boolean;
  close(): Promise<void>;
}
export interface MeetContext {
  pages(): MeetPage[];
  newPage(): Promise<MeetPage>;
  addInitScript(script: string): Promise<void>;
  on(event: 'close', fn: () => void): unknown;
  close(): Promise<void>;
}
export interface MeetDeps {
  launch(profile: string, options: MeetLaunchOptions): Promise<MeetContext>;
  /** The bot browser's process id, or null. */
  pidOf(profile: string): Promise<number | null>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const defaultMeetDeps: MeetDeps = {
  launch: async (profile, options) => (await chromium.launchPersistentContext(profile, options)) as unknown as MeetContext,
  pidOf: (profile) =>
    new Promise((resolve) => execFile('ps', ['-axww', '-o', 'pid=,command='], { maxBuffer: 16 * 1024 * 1024 }, (err, out) => resolve(err ? null : browserPid(out, profile)))),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

/** Opens the bot's browser on its profile: the first of MEET_CHANNELS that is installed. */
export async function openMeetBrowser(profile: string, deps: Pick<MeetDeps, 'launch'>): Promise<MeetContext> {
  for (const channel of MEET_CHANNELS) {
    try {
      return await deps.launch(profile, meetLaunchOptions(channel));
    } catch (err) {
      // Only "this browser isn't installed" moves on; anything else (the profile is in use, say) is the answer.
      if (!/Executable doesn't exist|Chromium distribution '[^']*' is not found/.test((err as Error).message)) {
        throw new MeetError(`The bot's browser didn't open: ${(err as Error).message.split('\n')[0]}`);
      }
    }
  }
  throw new MeetError('Joining a Google Meet needs Google Chrome (or Microsoft Edge). Install it, then try again.');
}

/** Settles with `p`, or throws once `ms` pass. */
async function within<T>(p: Promise<T>, ms: number, sleep: (ms: number) => Promise<void>): Promise<T> {
  return Promise.race([p, sleep(ms).then(() => { throw new Error('timed out'); })]);
}

/**
 * One bot in one Google Meet. join() resolves once it is in (with its browser's pid) or throws a MeetError that says
 * why not, after trying again where that can help. While in, it watches the page and rejoins after a drop, up to
 * MEET_DROPS times; then it gives up, closes its browser and calls onEnded. leave() closes everything.
 */
export class MeetBot {
  status = '';
  onStatus: (status: string) => void = () => {};
  /** The bot is out of the meeting for good (not after leave()). */
  onEnded: (why: string) => void = () => {};
  private context: MeetContext | null = null;
  private page: MeetPage | null = null;
  private url = '';
  private name = '';
  private inCall = false;
  private closed = false;
  /** Why it closed, for a join still under way. */
  private why = 'Stopped joining.';
  private drops = 0;
  private audioId = 0;
  private readonly profile: string;
  private readonly d: MeetDeps;

  constructor(profile: string, deps: MeetDeps = defaultMeetDeps) {
    this.profile = profile;
    this.d = deps;
  }

  /** In the meeting now: the bot's voice goes there. */
  get live(): boolean {
    return this.inCall && !this.closed;
  }

  async join(url: string, name: string): Promise<number> {
    this.url = url;
    this.name = name;
    try {
      this.setStatus('Opening Google Meet');
      const context = await openMeetBrowser(this.profile, this.d);
      this.context = context;
      context.on('close', () => this.end('The bot\'s browser was closed.'));
      await context.addInitScript(MEET_AUDIO_SCRIPT);
      if (this.closed) throw new MeetError(this.why);
      await this.attempts();
      const pid = await this.d.pidOf(this.profile);
      if (!pid) throw new MeetError('The bot is in the meeting, but its browser could not be found to hear the meeting.');
      void this.watch();
      return pid;
    } catch (err) {
      await this.close();
      throw err instanceof MeetError ? err : new MeetError(`Couldn't join the Google Meet: ${(err as Error).message}`);
    }
  }

  /** The bot's voice into the meeting: `samples` at server time `when`, the server clock reading `now`. */
  play(samples: Float32Array, when: number, now: number): { stop(): void } {
    const page = this.page;
    if (!this.live || !page) return { stop() {} };
    const id = ++this.audioId;
    page.evaluate(`window.__alotbot && window.__alotbot.play(${id}, "${toBase64(floatTo16(samples))}", ${when}, ${now})`).catch(() => {});
    return { stop: () => void page.evaluate(`window.__alotbot && window.__alotbot.stop(${id})`).catch(() => {}) };
  }

  /** Leaves the meeting (best effort) and closes the bot's browser. */
  async leave() {
    if (this.closed) return;
    const page = this.page;
    this.closed = true;
    if (this.inCall && page) await within(page.click('[aria-label^="Leave call" i]', { timeout: 2000 }), 3000, this.d.sleep).catch(() => {});
    await this.close();
  }

  private setStatus(s: string) {
    this.status = s;
    this.onStatus(s);
  }

  /** Joins, trying again (after a growing wait) while that can help. */
  private async attempts(n = 1): Promise<void> {
    try {
      return await this.attempt();
    } catch (err) {
      const e = err instanceof MeetError ? err : new MeetError(`The Meet page failed (${(err as Error).message.split('\n')[0]}).`, true);
      if (this.closed) throw new MeetError(this.why);
      if (!e.retry || n >= MEET_ATTEMPTS) throw e;
      this.setStatus(`${e.message} Trying again (${n + 1} of ${MEET_ATTEMPTS})…`);
      await this.d.sleep(MEET_BACKOFF_MS * 2 ** (n - 1));
      return this.attempts(n + 1);
    }
  }

  private async freshPage(): Promise<MeetPage> {
    if (this.page && !this.page.isClosed()) return this.page;
    // The browser opens with a blank tab: the first join uses it; a rejoin never picks up a page that stopped answering.
    const first = this.drops === 0 ? this.context!.pages().find((p) => !p.isClosed()) : undefined;
    const page = first ?? (await this.context!.newPage());
    page.on('crash', () => {
      if (this.page !== page) return;
      this.page = null;
      void page.close().catch(() => {});
    });
    return (this.page = page);
  }

  private async snapshot(page: MeetPage): Promise<MeetSnapshot> {
    return (await within(page.evaluate(SNAPSHOT_JS), MEET_PAGE_MS, this.d.sleep)) as MeetSnapshot;
  }

  /** One try: open the link, fill in the name, camera off, ask to join, wait to be let in. */
  private async attempt(): Promise<void> {
    this.inCall = false;
    const page = await this.freshPage();
    try {
      await page.goto(this.url, { waitUntil: 'domcontentloaded', timeout: MEET_LOAD_MS });
    } catch (err) {
      throw new MeetError(`Google Meet didn't open (${(err as Error).message.split('\n')[0]}).`, true);
    }
    let deadline = this.d.now() + MEET_LOAD_MS;
    let lobby = false;
    let askedAt: number | null = null;
    for (;;) {
      if (this.closed) throw new MeetError(this.why);
      const state = meetState(await this.snapshot(page));
      if (state === 'in-call') {
        this.inCall = true;
        // Meet may join big meetings muted: the bot's microphone must be on.
        await page.click('[aria-label^="Turn on microphone" i]', { timeout: 1000 }).catch(() => {});
        this.setStatus('In the meeting');
        return;
      }
      const fail = MEET_FAILURES[state];
      if (fail) throw new MeetError(fail.message, fail.retry);
      if (state === 'lobby' && !lobby) {
        lobby = true;
        deadline = this.d.now() + MEET_ADMIT_MS;
        this.setStatus('Waiting for someone in the meeting to let the bot in');
      }
      if (state === 'prejoin' && (askedAt === null || this.d.now() - askedAt > 10_000)) {
        askedAt = this.d.now();
        await this.askToJoin(page);
      }
      if (this.d.now() > deadline) {
        throw lobby
          ? new MeetError(`Nobody let the bot in within ${MEET_ADMIT_MS / 60_000} minutes.`)
          : new MeetError('Google Meet didn\'t show its join screen in time.', true);
      }
      await this.d.sleep(MEET_POLL_MS);
    }
  }

  /** The join screen: a name (when not signed in), camera off, then Join now or Ask to join. Each step is best effort. */
  private async askToJoin(page: MeetPage) {
    await page.fill('input[aria-label="Your name" i], input[placeholder="Your name" i]', this.name, { timeout: 2000 }).catch(() => {});
    await page.click('[aria-label^="Turn off camera" i]', { timeout: 2000 }).catch(() => {});
    await page.click('button:has-text("Join now"), button:has-text("Ask to join")', { timeout: 5000 }).catch(() => {});
  }

  /** While in: a crash, a closed page or a drop rejoins; being removed or refused ends it. */
  private async watch() {
    let out = 0;
    while (!this.closed) {
      await this.d.sleep(MEET_WATCH_MS);
      if (this.closed) return;
      const page = this.page;
      let state: MeetState | 'crashed' = 'crashed';
      if (page && !page.isClosed()) state = await this.snapshot(page).then(meetState, () => 'crashed' as const);
      if (state === 'in-call') {
        out = 0;
        continue;
      }
      const fail = state === 'crashed' ? null : MEET_FAILURES[state];
      if (fail && !fail.retry) return this.end(fail.message);
      // Lost or loading: Meet reconnects on its own for a while first.
      if (!fail && state !== 'crashed' && ++out < MEET_LOST_CHECKS) continue;
      out = 0;
      if (state === 'crashed') {
        void page?.close().catch(() => {});
        this.page = null;
      }
      if (!(await this.rejoin())) return;
    }
  }

  private async rejoin(): Promise<boolean> {
    this.inCall = false;
    if (++this.drops > MEET_DROPS) {
      this.end(`The bot lost the meeting ${MEET_DROPS} times and stopped trying.`);
      return false;
    }
    this.setStatus(`Lost the meeting: rejoining (${this.drops} of ${MEET_DROPS})…`);
    try {
      await this.attempts();
      return true;
    } catch (err) {
      this.end(`The bot couldn't get back into the meeting: ${(err as Error).message}`);
      return false;
    }
  }

  /** Out for good: says why once, then closes the browser. */
  private end(why: string) {
    if (this.closed) return;
    this.why = why;
    this.setStatus(why);
    void this.close();
    this.onEnded(why);
  }

  private async close() {
    this.closed = true;
    this.inCall = false;
    const context = this.context;
    this.context = null;
    this.page = null;
    await context?.close().catch(() => {});
  }
}
