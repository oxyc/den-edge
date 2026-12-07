import { expect, test } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';
import {
  ADDON_AUTHORITY,
  ADDON_CONTENT,
  ADDON_VIDEO,
  routeAddonContent,
} from './addon-content-fixture.mjs';
import { CODE, GID, newEdge } from './guest-edge.mjs';

test('opt-in addon activity sharing toggles independently and delivers library + playback events', async ({
  page,
}) => {
  const edge = newEdge();
  await routeAddonContent(page, edge);

  const consents = {
    player: { enabled: false, generation: 0, enabledAt: 0 },
    library: { enabled: false, generation: 0, enabledAt: 0 },
  };
  const settingsCalls = [];
  const eventCalls = [];

  await page.route(`${E2E_ORIGIN}/den/~${GID}/read/addons`, async (route) => {
    return route.fulfill({
      json: {
        addons: [
          {
            authority: ADDON_AUTHORITY,
            manifestId: 'org.example.lessons',
            manifestVersion: '1.0.0',
            name: 'Open Lessons',
            catalogs: [
              {
                type: ADDON_CONTENT.type,
                id: 'recent',
                name: 'Independent courses',
                extras: [],
              },
            ],
            resources: [
              {
                name: 'meta',
                types: [ADDON_CONTENT.type],
                idPrefixes: ['course:'],
                support: 'tested',
              },
              {
                name: 'player',
                types: [ADDON_CONTENT.type],
                idPrefixes: ['chapter:'],
                support: 'tested',
              },
              {
                name: 'library',
                types: [ADDON_CONTENT.type],
                idPrefixes: ['course:'],
                support: 'tested',
              },
            ],
          },
        ],
      },
    });
  });

  await page.route(`${E2E_ORIGIN}/den/~${GID}/activity/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = request.headers();
    expect(headers['x-den-addon-activity']).toBe('1');
    expect(headers['x-den-client']).toBe('web');
    expect(headers['x-den-client-version']).toBe('412');
    expect(headers['x-den-library-wire']).toBe('6');

    if (url.pathname.endsWith('/activity/settings')) {
      const body = request.postDataJSON();
      settingsCalls.push({ body, headers });
      const req = body.request;
      if (req.addon && req.scope && typeof req.enabled === 'boolean') {
        const current = consents[req.scope];
        consents[req.scope] = {
          enabled: req.enabled,
          generation: current.generation + 1,
          enabledAt: req.enabled ? Date.now() - 1_000 : current.enabledAt,
        };
        return route.fulfill({
          json: {
            v: 1,
            profileId: req.profileId,
            addon: req.addon,
            player: consents.player,
            library: consents.library,
          },
        });
      }
      return route.fulfill({
        json: {
          v: 1,
          profileId: req.profileId,
          settings: [
            {
              addon: ADDON_AUTHORITY,
              player: consents.player,
              library: consents.library,
            },
          ],
        },
      });
    }

    if (url.pathname.endsWith('/activity/events')) {
      const body = request.postDataJSON();
      eventCalls.push({ body, headers });
      return route.fulfill({
        status: 202,
        json: { v: 1, eventId: body.request.eventId, status: 'queued' },
      });
    }

    return route.fulfill({ status: 404, json: { error: 'not_found' } });
  });

  // 1. Accept invite and establish local household session.
  await page.goto(`${E2E_ORIGIN}/#invite=${CODE}`);
  await page
    .getByRole('dialog', { name: 'Accept this invite?' })
    .getByRole('button', { name: 'Accept', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Independent courses' })).toBeVisible({
    timeout: 30_000,
  });

  // 2. Open Settings › Activity sharing: off by default, toggle player and library independently.
  await page.goto(`${E2E_ORIGIN}/settings#addon-activity`);
  const activitySection = page.locator('#addon-activity');
  await expect(activitySection).toBeVisible({ timeout: 20_000 });
  await activitySection.getByRole('button', { name: /Activity sharing/i }).click();
  const playerSwitch = activitySection.getByRole('switch', {
    name: /Open Lessons.*Playback activity/i,
  });
  const librarySwitch = activitySection.getByRole('switch', {
    name: /Open Lessons.*Library activity/i,
  });
  await expect(playerSwitch).toBeVisible();
  await expect(librarySwitch).toBeVisible();
  await expect(playerSwitch).not.toBeChecked();
  await expect(librarySwitch).not.toBeChecked();

  await librarySwitch.click();
  await expect(librarySwitch).toBeChecked();
  await expect(librarySwitch).toBeEnabled();
  await expect(playerSwitch).not.toBeChecked();

  await playerSwitch.click();
  await expect(playerSwitch).toBeChecked();
  await expect(playerSwitch).toBeEnabled();
  expect(
    settingsCalls.some(
      ({ body }) =>
        body.projectionContext?.role === 'owner' &&
        body.request.addon === ADDON_AUTHORITY &&
        body.request.scope === 'player' &&
        body.request.enabled === true,
    ),
  ).toBe(true);

  // 3. Open addon item, save + unsave → emits library `save` and `remove`.
  await page.goto(
    `${E2E_ORIGIN}/addon/${encodeURIComponent(ADDON_AUTHORITY)}/${encodeURIComponent(ADDON_CONTENT.type)}/${encodeURIComponent(ADDON_CONTENT.id)}`,
  );
  await expect(page.getByRole('heading', { name: 'Sur without a map', level: 1 })).toBeVisible({
    timeout: 20_000,
  });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible();
  await expect.poll(() => eventCalls.map(({ body }) => body.request.kind)).toContain('save');

  await page.getByRole('button', { name: 'Saved', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
  await expect.poll(() => eventCalls.map(({ body }) => body.request.kind)).toContain('remove');

  // 4. Play addon video → emits `play`, `progress(paused)`, and `progress(stopped)` on close.
  await page.getByRole('button', { name: ADDON_VIDEO.id }).click();
  await page.getByRole('button', { name: 'HTTPS stream' }).click();
  const video = page.locator('.player video');
  await expect(video).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => video.evaluate((el) => el.duration)).toBeGreaterThan(30);
  await video.evaluate(async (el) => {
    el.muted = true;
    await el.play();
  });
  await expect.poll(() => eventCalls.map(({ body }) => body.request.kind)).toContain('play');

  await video.evaluate((el) => {
    el.pause();
  });
  await expect
    .poll(() =>
      eventCalls.some(
        ({ body }) => body.request.kind === 'progress' && body.request.state === 'paused',
      ),
    )
    .toBe(true);

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect
    .poll(() =>
      eventCalls.some(
        ({ body }) => body.request.kind === 'progress' && body.request.state === 'stopped',
      ),
    )
    .toBe(true);
});
