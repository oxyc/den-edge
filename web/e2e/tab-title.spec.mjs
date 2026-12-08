import { guardNetwork, routeTmdb } from './network.mjs';
import { test, chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { E2E_ORIGIN } from './base-url.mjs';

// Every kept page stays mounted, and Svelte runs a child's effects before its parent's: a title page that set
// `document.title` itself was renamed "Den" by App on coming back to it, and a kept page could rename the one
// on screen. The page on screen offers its name (`tabName`) and only the app writes it.
test('the tab names the page on screen, including a kept page returned to', async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage();
    await guardNetwork(page);
    await page.goto(`${E2E_ORIGIN}/test/router.html`);
    await page.waitForSelector('[data-active="true"]');
    const go = (path) =>
      page.evaluate(
        (path) => document.dispatchEvent(new CustomEvent('den:navigate', { detail: { path } })),
        path,
      );
    const titled = (name) => page.waitForFunction((name) => document.title === name, name);
    await titled('library');
    await go('/movie/1');
    await titled('Title 1');
    await go('/movies');
    await titled('movies');
    await page.goBack();
    await titled('Title 1');
    await go('/movie/2');
    await titled('Title 2');
    await page.goBack();
    await titled('Title 1');
    await page.waitForTimeout(100);
    assert.equal(await page.title(), 'Title 1');
  } finally {
    await browser.close();
  }
});

// Playing a film from its title page makes that page inactive, so it stops naming the tab: the player names it.
test('the tab keeps the title while its player is open', async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage();
    await guardNetwork(page);
    await routeTmdb(page, (r) => r.fulfill({ status: 404, json: {} }));
    await page.goto(`${E2E_ORIGIN}/test/player.html`);
    await page.waitForFunction(() => document.title === 'The Movie (2001) · Den');
    await page.getByRole('button', { name: 'Close' }).click();
    await page.waitForFunction(() => document.title === 'Den');
  } finally {
    await browser.close();
  }
});

// WKWebView / iOS Brave snapshots document.title synchronously at history.pushState / replaceState time.
// Leaving a title page must clear its custom name before mutating history so the previous title never sticks,
// cross-route replace must switch pages, and same-key updates must propagate the new route reactively.
test('history pushes clear the outgoing title first, cross-route replace switches pages, and same-key route updates react', async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const page = await browser.newPage();
    await guardNetwork(page);
    await page.goto(`${E2E_ORIGIN}/test/router.html`);
    await page.waitForSelector('[data-active="true"]');
    await page.evaluate(() => {
      window.__titleAtHistoryWrite = [];
      const origPush = history.pushState.bind(history);
      const origReplace = history.replaceState.bind(history);
      history.pushState = (state, unused, url) => {
        window.__titleAtHistoryWrite.push({
          method: 'push',
          url: String(url ?? ''),
          title: document.title,
        });
        return origPush(state, unused, url);
      };
      history.replaceState = (state, unused, url) => {
        window.__titleAtHistoryWrite.push({
          method: 'replace',
          url: String(url ?? ''),
          title: document.title,
        });
        return origReplace(state, unused, url);
      };
    });
    const go = (path, replace = false) =>
      page.evaluate(
        ({ path, replace }) =>
          document.dispatchEvent(new CustomEvent('den:navigate', { detail: { path, replace } })),
        { path, replace },
      );
    const titled = (name) => page.waitForFunction((name) => document.title === name, name);

    await go('/movie/1');
    await titled('Title 1');

    // Navigating to another title clears "Title 1" before pushState runs.
    await go('/movie/2');
    await titled('Title 2');
    const movie2Push = await page.evaluate(() =>
      window.__titleAtHistoryWrite.find((e) => e.url === '/movie/2'),
    );
    assert.deepEqual(movie2Push, { method: 'push', url: '/movie/2', title: 'Den' });

    // Same-key route update (/movie/2 -> /movie/2?play=1) updates the mounted page's reactive route prop.
    await go('/movie/2?play=1');
    await page.waitForSelector('[data-active="true"] [data-route-id="2"][data-route-play="true"]');

    // Cross-route replace (/movie/2?play=1 -> /movie/3) switches pages and clears Title 2 before replaceState.
    await go('/movie/3', true);
    await titled('Title 3');
    const movie3Replace = await page.evaluate(() =>
      window.__titleAtHistoryWrite.find((e) => e.url === '/movie/3'),
    );
    assert.deepEqual(movie3Replace, { method: 'replace', url: '/movie/3', title: 'Den' });
    await page.waitForSelector('[data-active="true"] [data-route-id="3"]');
  } finally {
    await browser.close();
  }
});
