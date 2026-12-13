// Runs the benchmark page in Firefox with power profiling on, then writes the
// profile and the benchmark report next to each other.
//
//   npm i puppeteer-core   (once, anywhere on NODE_PATH)
//   node bench/run_firefox_energy.mjs <benchmark-url> <out-prefix> [quick|rates|full]
//   python3 bench/firefox_energy.py <out-prefix>.profile.json <out-prefix>.report.json
import puppeteer from 'puppeteer-core';
import fs from 'fs';

const [url, prefix, mode = 'full'] = process.argv.slice(2);
const firefox = process.env.FIREFOX ?? '/Applications/Firefox.app/Contents/MacOS/firefox';

const browser = await puppeteer.launch({
  browser: 'firefox',
  executablePath: firefox,
  headless: process.env.HEADFUL ? false : true,
  extraPrefsFirefox: { 'media.autoplay.default': 0 },
  env: {
    ...process.env,
    MOZ_PROFILER_STARTUP: '1',
    MOZ_PROFILER_STARTUP_FEATURES: process.env.FEATURES ?? 'power',
    MOZ_PROFILER_STARTUP_INTERVAL: process.env.INTERVAL_MS ?? '50',
    MOZ_PROFILER_STARTUP_ENTRIES: '134217728',
    MOZ_PROFILER_SHUTDOWN: `${prefix}.profile.json`,
  },
});
const page = await browser.newPage();
await page.setViewport({ width: 1400, height: 900 });
await page.goto(url, { waitUntil: 'networkidle2' });
await page.evaluate((m) => {
  const labels = [...document.querySelectorAll('label')];
  labels.find((l) => l.textContent.toLowerCase().startsWith(m))?.querySelector('input').click();
  const live = labels.find((l) => l.textContent.includes('live accuracy'))?.querySelector('input');
  if (live?.checked) live.click();
}, mode);
// Firefox runs startup work in its parent process for about a minute after
// launch (a ~2.5 J burst ~30 s in); wait it out so it cannot land in a window.
await new Promise((r) => setTimeout(r, Number(process.env.SETTLE_SEC ?? 90) * 1000));
await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Start benchmark')).click());
// Give up after MAX_WAIT_MIN minutes (default 30): a stalled page must not block a queue.
const deadline = Date.now() + Number(process.env.MAX_WAIT_MIN ?? 30) * 60000;
for (;;) {
  if (await page.evaluate(() => document.body.innerText.includes('Copy JSON'))) break;
  if (Date.now() > deadline) {
    console.error('timed out; page shows: ' + (await page.evaluate(() => document.body.innerText.slice(0, 300))));
    await browser.close();
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 3000));
}
fs.writeFileSync(`${prefix}.report.json`, await page.evaluate(() => localStorage.getItem('webeyetrack-bench-runs')));
console.log(await page.evaluate(() => document.body.innerText));
await browser.close(); // clean shutdown writes the profile
// The profile is written during shutdown; wait until it exists and stops growing.
let last = -1;
for (let i = 0; i < 120; i++) {
  const size = fs.existsSync(`${prefix}.profile.json`) ? fs.statSync(`${prefix}.profile.json`).size : -1;
  if (size > 0 && size === last) break;
  last = size;
  await new Promise((r) => setTimeout(r, 1000));
}
if (!fs.existsSync(`${prefix}.profile.json`)) { console.error('no profile written'); process.exit(1); }
console.log(`wrote ${prefix}.profile.json and ${prefix}.report.json`);
