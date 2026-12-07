// Opens the Google Meet bot's browser on its own profile at Google's sign-in page, so you can sign the bot's Google
// account in once, or pass a robot check. It is the profile the app joins with: ALOTBOT_MEET_PROFILE, or meet-profile
// in the app's data folder (OVERLAY_DATA_DIR, default ~/Library/Application Support/Alotbot). Close the window when done.
import os from 'node:os';
import path from 'node:path';
import { defaultMeetDeps, meetProfile, openMeetBrowser } from '../src/overlay/meet.ts';

const dataDir = process.env.OVERLAY_DATA_DIR || path.join(os.homedir(), 'Library/Application Support/Alotbot');
try {
  process.loadEnvFile(path.join(dataDir, '.env'));
} catch (err) {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
}
const profile = meetProfile(process.env, dataDir);
const context = await openMeetBrowser(profile, defaultMeetDeps);
const page = context.pages()[0] ?? (await context.newPage());
await page.goto('https://accounts.google.com/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
console.log(`Sign the bot's Google account in, in the window that opened. Close the window when you are done.\nProfile: ${profile}`);
while (context.pages().some((p) => !p.isClosed())) await defaultMeetDeps.sleep(1000);
await context.close();
