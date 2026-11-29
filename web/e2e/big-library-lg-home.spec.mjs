// Home on an LG webOS TV, as far as a lab can reach it: Chromium with the TV's user agent and screen, its page CPU
// slowed six times (the nearest a laptop gets to the panel's), opening a big household it has opened before
// (`big-library.mjs`). What it measures is the page's main thread between navigation and Home's first poster: every
// long task, summed. Runs against the production build with the other time budgets
// (`playwright.budgets.config.ts`, `npm run test:e2e:budgets`).
//
// `DEN_TV_PROFILE=1` also records a CPU profile and prints its heaviest functions by self time, which is how a long
// task is traced to the code that owns it; `DEN_TV_CPU` sets the slowdown.

import { test, expect, chromium } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';
import { newEdge } from './guest-edge.mjs';
import { bigHousehold, routeBigHousehold } from './big-library.mjs';

const LG_USER_AGENT =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.270 Safari/537.36 WebAppManager';
const CPU = Number(process.env.DEN_TV_CPU ?? 6);
/** Main-thread time Home may spend in long tasks before its first poster, on the slowed page. Warns, never fails. */
const LONG_TASK_TOTAL_MS = 1_500;
/** The longest single task. */
const LONGEST_TASK_MS = 400;

/** In the page: every long task, and when the first Continue Watching poster drew. */
function watchHome() {
  const seen = (window.__home = { tasks: [], poster: null });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        seen.tasks.push([Math.round(entry.startTime), Math.round(entry.duration)]);
    }).observe({ type: 'longtask', buffered: true });
  } catch {
    // No long task timing.
  }
  const frame = () => {
    const posters = document.querySelectorAll('main .card img');
    if (seen.poster === null && [...posters].some((img) => img.complete && img.naturalWidth > 0))
      seen.poster = Math.round(performance.now());
    if (performance.now() < 60_000) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

/** The heaviest functions of a CPU profile by self time, as `ms name url:line`. */
function heaviest(profile, count = 25) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map();
  profile.samples.forEach((id, index) => {
    const { functionName, url, lineNumber } = byId.get(id).callFrame;
    if (['(idle)', '(program)', '(root)'].includes(functionName)) return;
    const key = `${functionName || '(anonymous)'} ${url.split('/').pop()}:${lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + (profile.timeDeltas[index] ?? 0) / 1000);
  });
  return [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map(([key, ms]) => `${Math.round(ms)} ms ${key}`);
}

test('LG webOS, 6× CPU: Home’s main thread stays within its long-task budget', async () => {
  test.setTimeout(300_000);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    // The household is made in a plain browser (its setup drives the phone UI); each visit is then the TV's.
    const context = await browser.newContext();
    const edge = newEdge({ profiles: true });
    await bigHousehold(context, edge);
    await context.addInitScript(watchHome);

    const runs = [];
    for (let run = 0; run < Number(process.env.DEN_TV_RUNS ?? 3); run++) {
      const page = await context.newPage();
      await routeBigHousehold(page, edge);
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: LG_USER_AGENT });
      await page.setViewportSize({ width: 1920, height: 1080 });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU });
      const profiling = process.env.DEN_TV_PROFILE === '1';
      if (profiling) {
        await cdp.send('Profiler.enable');
        await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
        await cdp.send('Profiler.start');
      }
      await page.goto(`${E2E_ORIGIN}/`);
      await expect
        .poll(() => page.evaluate(() => window.__home?.poster), { timeout: 60_000 })
        .not.toBeNull();
      const home = await page.evaluate(() => window.__home);
      const profile = profiling ? (await cdp.send('Profiler.stop')).profile : null;
      // Tasks that ended by the first poster: what Home's startup cost, not what ran on after it.
      const tasks = home.tasks.filter(([start, ms]) => start + ms <= home.poster + 50);
      const totalMs = tasks.reduce((sum, [, ms]) => sum + ms, 0);
      const longestMs = Math.max(0, ...tasks.map(([, ms]) => ms));
      runs.push({ posterMs: home.poster, tasks: tasks.length, totalMs, longestMs });
      console.log(
        `TV Home run ${run}: first poster ${home.poster} ms, ${tasks.length} long tasks, ${totalMs} ms total, ${longestMs} ms longest\n` +
          `  tasks [start, ms]: ${JSON.stringify(tasks)}`,
      );
      if (profile) console.log(`  heaviest by self time:\n    ${heaviest(profile).join('\n    ')}`);
      await page.close();
    }
    const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
    console.log(
      `TV Home median over ${runs.length}: ${JSON.stringify({
        posterMs: median(runs.map((r) => r.posterMs)),
        tasks: median(runs.map((r) => r.tasks)),
        totalMs: median(runs.map((r) => r.totalMs)),
        longestMs: median(runs.map((r) => r.longestMs)),
      })}`,
    );
    // Like the other budgets, a soft expectation: the budgets job is advisory. A breach is also annotated, since the
    // lab is not the panel.
    for (const [what, value, budget] of [
      [
        'long-task ms before the first poster',
        median(runs.map((r) => r.totalMs)),
        LONG_TASK_TOTAL_MS,
      ],
      ['longest task ms', median(runs.map((r) => r.longestMs)), LONGEST_TASK_MS],
    ]) {
      expect.soft(value, what).toBeLessThan(budget);
      if (value >= budget)
        test.info().annotations.push({
          type: 'budget warning',
          description: `${what}: ${value} (budget ${budget})`,
        });
    }
  } finally {
    await browser.close();
  }
});
