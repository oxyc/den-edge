import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { E2E_ORIGIN } from './base-url.mjs';

// Settings › Sharing › Your guests: every per-guest control sits behind one ⋯ menu, so the row is the name and
// where they stand, and nothing overflows a 320px screen.

const grant = (over = {}) => ({
  gid: 'g1',
  name: 'Alex',
  status: 'active',
  addons: ['scout'],
  createdAt: Date.now(),
  codeExpiresAt: Date.now() + 86_400_000,
  accessDays: 7,
  accessUntil: null,
  redeemedAt: Date.now() - 86_400_000,
  expiresAt: Date.now() + 5 * 86_400_000,
  devices: 1,
  deviceCount: 1,
  lastUsedAt: null,
  playsTotal: 0,
  hoursTotal: 0,
  playsThisMonth: 0,
  hoursThisMonth: 0,
  ...over,
});

const GRANT_ADDONS = ['den', 'scout', 'atlas', 'reel', 'subtitles'];
const escrowOf = ({ addons, installs }) =>
  createHash('sha256')
    .update(
      JSON.stringify(
        GRANT_ADDONS.filter((addon) => addons.includes(addon)).map((addon) => [
          addon,
          installs[addon] ?? '',
        ]),
      ),
    )
    .digest('hex');

async function open(page, over = {}) {
  const calls = [];
  let current = grant(over);
  await page.route('**/lib/*/grants', (route) => route.fulfill({ json: { grants: [current] } }));
  await page.route('**/lib/*/grants/*', (route) => {
    const request = route.request();
    calls.push({ method: request.method(), body: request.postDataJSON?.() ?? null });
    if (request.method() === 'PUT') {
      const change = request.postDataJSON();
      current = {
        ...current,
        ...change,
        ...(change.addons && change.installs ? { escrow: escrowOf(change) } : {}),
      };
      return route.fulfill({ json: { grant: current } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.locator('li.guest-line')).toBeVisible();
  return calls;
}

const NEW_CODE = 'a1b2c3d4.BBBBBBBBBBBBBBBBBBBBBB';
const HOUSEHOLD = 'f'.repeat(32);

test('host actions use the household model while Owner is the active profile', async ({ page }) => {
  const calls = [];
  await page.route('**/lib/*/grants', (route) => {
    calls.push({
      url: route.request().url(),
      member: route.request().headers()['x-den-library-member'],
    });
    return route.fulfill({ json: { grants: [] } });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html`);
  await expect.poll(() => calls.length).toBeGreaterThan(0);
  expect(calls[0]).toEqual({
    url: `${E2E_ORIGIN}/lib/${HOUSEHOLD}/grants`,
    member: `${HOUSEHOLD}:proof`,
  });
});

test('a missing household membership is shown instead of an empty guest list', async ({ page }) => {
  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html?membership-fails`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'Couldn’t open household sharing. Try again.',
  );
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
});

test('a failed escrow refresh keeps the guest list visible and retries the durable write', async ({
  page,
}) => {
  let puts = 0;
  let current = grant({ escrow: 'f'.repeat(64) });
  let releaseRetry;
  const heldRetry = new Promise((resolve) => {
    releaseRetry = resolve;
  });
  let sawRetry;
  const retryStarted = new Promise((resolve) => {
    sawRetry = resolve;
  });
  await page.route('**/lib/*/grants', (route) => route.fulfill({ json: { grants: [current] } }));
  await page.route('**/lib/*/grants/*', async (route) => {
    puts += 1;
    if (puts === 1) return route.fulfill({ status: 500, json: { error: 'temporary' } });
    sawRetry();
    await heldRetry;
    const change = route.request().postDataJSON();
    current = { ...current, ...change, escrow: escrowOf(change) };
    return route.fulfill({ json: { grant: current } });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html`);
  const rowButton = page.getByRole('button', { name: 'Invite a guest Lend your addons' });
  await rowButton.click();
  await expect(page.locator('li.guest-line')).toContainText('Alex');
  await expect(page.getByRole('alert')).toContainText(
    'Some guest sharing settings may be out of date.',
  );

  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.click();
  await retryStarted;
  await expect(page.getByRole('alert')).toContainText(
    'Some guest sharing settings may be out of date.',
  );
  await expect(retry).toHaveAttribute('aria-busy', 'true');
  releaseRetry();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(rowButton).toBeFocused();
  expect(puts).toBe(2);
});

test('a failed initial guest list has a working retry without inventing an empty state', async ({
  page,
}) => {
  let lists = 0;
  await page.route('**/lib/*/grants', (route) => {
    lists += 1;
    return lists === 1
      ? route.fulfill({ status: 500, json: { error: 'temporary' } })
      : route.fulfill({ json: { grants: [] } });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html`);
  const rowButton = page.getByRole('button', { name: 'Invite a guest Lend your addons' });
  await rowButton.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByText('No one yet.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('No one yet.')).toBeVisible();
  await expect(rowButton).toBeFocused();
  expect(lists).toBe(2);
});

test('a replacement household retires published guests and a held old retry', async ({ page }) => {
  let releaseOldRetry;
  const heldOldRetry = new Promise((resolve) => {
    releaseOldRetry = resolve;
  });
  let sawOldRetry;
  const oldRetryStarted = new Promise((resolve) => {
    sawOldRetry = resolve;
  });
  const requests = [];
  let oldPuts = 0;
  let replacement = grant({ gid: 'd1d2d3d4', name: 'Replacement guest' });
  await page.route('**/lib/*/grants', (route) => {
    const url = route.request().url();
    requests.push(url);
    return route.fulfill({
      json: {
        grants: url.includes('f'.repeat(32))
          ? [grant({ name: 'Old household guest', escrow: 'f'.repeat(64) })]
          : [replacement],
      },
    });
  });
  await page.route('**/lib/*/grants/*', async (route) => {
    const url = route.request().url();
    if (url.includes('f'.repeat(32))) {
      oldPuts += 1;
      if (oldPuts === 1)
        return route.fulfill({ status: 500, json: { error: 'old-household-failure' } });
      sawOldRetry();
      await heldOldRetry;
      return route.fulfill({ status: 500, json: { error: 'late-old-household-failure' } });
    }
    const change = route.request().postDataJSON();
    replacement = { ...replacement, ...change, escrow: escrowOf(change) };
    return route.fulfill({ json: { grant: replacement } });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html?replacement`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.locator('li.guest-line')).toContainText('Old household guest');
  await expect(page.getByRole('alert')).toContainText(
    'Some guest sharing settings may be out of date.',
  );
  await page.getByRole('button', { name: 'Try again' }).click();
  await oldRetryStarted;
  await page.getByRole('button', { name: 'Replace household' }).click();
  await expect(page.getByText('Old household guest')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  releaseOldRetry();
  await expect(page.locator('li.guest-line')).toContainText('Replacement guest');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(requests.filter((url) => url.includes('d'.repeat(32)))).toHaveLength(2);
});

test('a held old new-link response cannot publish its invite code after household replacement', async ({
  page,
}) => {
  let releaseCode;
  const heldCode = new Promise((resolve) => {
    releaseCode = resolve;
  });
  let sawCode;
  const codeStarted = new Promise((resolve) => {
    sawCode = resolve;
  });
  let oldLists = 0;
  let oldGrant = grant({ name: 'Old household guest' });
  let replacementGrant = grant({ gid: 'd1d2d3d4', name: 'Replacement guest' });
  await page.route('**/lib/*/grants', (route) => {
    const old = route.request().url().includes('f'.repeat(32));
    if (old) oldLists += 1;
    return route.fulfill({ json: { grants: [old ? oldGrant : replacementGrant] } });
  });
  await page.route('**/lib/*/grants/*', (route) => {
    const change = route.request().postDataJSON();
    if (route.request().url().includes('f'.repeat(32))) {
      oldGrant = { ...oldGrant, ...change, escrow: escrowOf(change) };
      return route.fulfill({ json: { grant: oldGrant } });
    }
    replacementGrant = { ...replacementGrant, ...change, escrow: escrowOf(change) };
    return route.fulfill({ json: { grant: replacementGrant } });
  });
  await page.route('**/lib/*/grants/*/code', async (route) => {
    sawCode();
    await heldCode;
    return route.fulfill({
      json: { code: NEW_CODE, devicesRaised: false, grant: oldGrant },
    });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html?replacement`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.locator('li.guest-line')).toContainText('Old household guest');
  await expect.poll(() => oldLists).toBe(2);
  await page.getByRole('button', { name: 'More actions for Old household guest' }).click();
  await page.getByRole('menuitem', { name: 'New link' }).click();
  await codeStarted;
  await page.getByRole('button', { name: 'Replace household' }).click();
  await expect(page.getByText('Old household guest')).toHaveCount(0);
  releaseCode();
  await expect(page.locator('li.guest-line')).toContainText('Replacement guest');
  await expect(page.getByLabel('Invite code')).toHaveCount(0);
  await expect(page.getByText('Old household guest’s new link.')).toHaveCount(0);
  await page.getByRole('button', { name: 'More actions for Replacement guest' }).click();
  await expect(page.getByRole('menuitem', { name: 'New link' })).toBeVisible();
});

test('a held membership lookup admits only one new-link mutation', async ({ page }) => {
  let posts = 0;
  let listed = grant();
  await page.route('**/lib/*/grants', (route) => route.fulfill({ json: { grants: [listed] } }));
  await page.route('**/lib/*/grants/*', (route) => {
    const change = route.request().postDataJSON();
    listed = { ...listed, ...change, escrow: escrowOf(change) };
    return route.fulfill({ json: { grant: listed } });
  });
  await page.route('**/lib/*/grants/*/code', (route) => {
    posts += 1;
    return route.fulfill({
      json: { code: NEW_CODE, devicesRaised: false, grant: listed },
    });
  });

  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html?hold-membership`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.locator('li.guest-line')).toContainText('Alex');
  await page.getByRole('button', { name: 'Hold next membership' }).click();
  await page.getByRole('button', { name: 'More actions for Alex' }).click();
  const newLink = page.getByRole('menuitem', { name: 'New link' });
  await newLink.evaluate((button) => {
    button.click();
    button.click();
  });
  const release = page.getByRole('button', { name: 'Release membership' });
  await expect(release).toBeEnabled();
  expect(posts).toBe(0);
  await release.click();
  await expect(page.getByLabel('Invite code')).toHaveValue(NEW_CODE);
  expect(posts).toBe(1);
});

/** Opens the guest list with `POST …/code` answered by `reply`, and returns the code calls it saw. */
async function openWithNewLink(page, current, reply) {
  const posts = [];
  let listed = current;
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: E2E_ORIGIN });
  await page.route('**/lib/*/grants', (route) => route.fulfill({ json: { grants: [listed] } }));
  // The opening refresh may heal this fixture grant's deliberately omitted escrow hash. Keep that production
  // recovery request local to the fixture instead of letting it fall through to the E2E server's dead Edge port.
  await page.route('**/lib/*/grants/*', (route) => {
    const change = route.request().postDataJSON();
    listed = { ...listed, ...change, escrow: escrowOf(change) };
    return route.fulfill({ json: { grant: listed } });
  });
  await page.route('**/lib/*/grants/*/code', (route) => {
    posts.push(route.request().postDataJSON());
    return route.fulfill(reply(current));
  });
  await page.goto(`${E2E_ORIGIN}/test/sharing-copy.html`);
  await page.getByRole('button', { name: 'Invite a guest Lend your addons' }).click();
  await expect(page.locator('li.guest-line')).toBeVisible();
  return posts;
}

for (const width of [390, 1280]) {
  test(`New link at ${width}px shows the new link, copyable, and says the old one is dead`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const posts = await openWithNewLink(page, grant(), (g) => ({
      json: { code: NEW_CODE, devicesRaised: false, grant: g },
    }));
    await page.getByRole('button', { name: 'More actions for Alex' }).click();
    await page.getByRole('menuitem', { name: 'New link' }).click();

    const panel = page.getByRole('status').filter({ hasText: 'Alex’s new link.' });
    await expect(panel).toContainText('The previous link no longer works.');
    await expect(panel).not.toContainText('device limit');
    await expect(panel.getByLabel('Invite link')).toHaveValue(`${E2E_ORIGIN}/#invite=${NEW_CODE}`);
    await expect(panel.getByLabel('Invite code')).toHaveValue(NEW_CODE);
    await panel.getByRole('button', { name: 'Copy link' }).click();
    await expect(panel.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      `${E2E_ORIGIN}/#invite=${NEW_CODE}`,
    );
    expect(posts).toHaveLength(1);
    expect(typeof posts[0].codeExpiresAt).toBe('number');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test(`New link at ${width}px says when the device limit went up`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openWithNewLink(page, grant(), (g) => ({
      json: { code: NEW_CODE, devicesRaised: true, grant: { ...g, devices: 2 } },
    }));
    await page.getByRole('button', { name: 'More actions for Alex' }).click();
    await page.getByRole('menuitem', { name: 'New link' }).click();
    const panel = page.getByRole('status').filter({ hasText: 'Alex’s new link.' });
    await expect(panel).toContainText('The previous link no longer works.');
    await expect(panel).toContainText('the device limit went up by one, to 2');
    await expect(page.locator('li.guest-line')).toContainText('1 of 2 devices');
  });

  test(`New link at ${width}px explains a guest that is already at the most devices`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await openWithNewLink(page, grant({ devices: 5, deviceCount: 5 }), () => ({
      status: 409,
      json: { error: 'devices_full' },
    }));
    await page.getByRole('button', { name: 'More actions for Alex' }).click();
    await page.getByRole('menuitem', { name: 'New link' }).click();
    await expect(page.getByRole('alert')).toContainText('already has all 5 devices');
    await expect(page.getByRole('status').filter({ hasText: 'new link.' })).toHaveCount(0);
  });
}

for (const width of [320, 390, 1280]) {
  test(`guest row at ${width}px keeps its status visible and its controls in the menu`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const calls = await open(page);

    const row = page.locator('li.guest-line');
    await expect(row).toContainText('Active · ends in');
    await expect(row).toContainText('1 of 1 device');
    // No control is inline: no select, and no button but the ⋯.
    await expect(row.locator('select')).toHaveCount(0);
    await expect(row.getByRole('button')).toHaveCount(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    const more = page.getByRole('button', { name: 'More actions for Alex' });
    await more.click();
    const menu = page.getByRole('menu', { name: 'More actions for Alex' });
    await expect(menu.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Extend by 7 days' })).toBeVisible();

    // Escape closes it and focus returns to the trigger.
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();

    // The device limit still changes.
    await more.click();
    await menu.getByRole('menuitemradio', { name: 'Allow 3 devices' }).click();
    await expect(row).toContainText('1 of 3 devices');
    // The row updates optimistically; its text can precede the asynchronous membership proof and PUT.
    await expect
      .poll(() => calls.some((call) => call.method === 'PUT' && call.body.devices === 3))
      .toBe(true);
    await expect(more).toBeFocused();

    // Revoke asks first; Cancel keeps the guest and returns focus to the trigger.
    await more.click();
    await menu.getByRole('menuitem', { name: 'Revoke access…' }).click();
    const question = page.getByRole('group', { name: 'Revoke Alex’s access?' });
    await expect(question).toBeVisible();
    await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    await page.keyboard.press('Escape');
    await expect(question).toBeHidden();
    await expect(more).toBeFocused();

    await more.click();
    await menu.getByRole('menuitem', { name: 'Revoke access…' }).click();
    await page
      .getByRole('group', { name: 'Revoke Alex’s access?' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await expect(row).toContainText('Revoked');
    await expect(more).toHaveCount(0);
    await expect.poll(() => calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });
}

for (const ownSettings of [true, false]) {
  test(`revoking a guest ${ownSettings ? 'with' : 'without'} their own settings says whether they are deleted`, async ({
    page,
  }) => {
    await open(page, ownSettings ? { ownSettings } : {});
    const row = page.locator('li.guest-line');
    const deleted = 'Their own source service settings on this access are deleted too.';
    await page.getByRole('button', { name: 'More actions for Alex' }).click();
    await page.getByRole('menuitem', { name: 'Revoke access…' }).click();
    const question = page.getByRole('group', { name: 'Revoke Alex’s access?' });
    await expect(question).toContainText('anything they’re watching ends.');
    if (ownSettings) {
      await expect(row).toContainText('Uses their own source service settings');
      await expect(question).toContainText(deleted);
    } else {
      await expect(row).not.toContainText('own source service settings');
      await expect(question).not.toContainText(deleted);
    }
  });
}

test('a guest can be changed to unlimited devices', async ({ page }) => {
  const calls = await open(page);
  const row = page.locator('li.guest-line');
  const more = page.getByRole('button', { name: 'More actions for Alex' });

  await more.click();
  await page
    .getByRole('menu', { name: 'More actions for Alex' })
    .getByRole('menuitemradio', { name: 'Allow unlimited devices' })
    .click();

  await expect(row).toContainText('1 device · unlimited');
  await expect
    .poll(() => calls.find((call) => call.method === 'PUT' && 'devices' in call.body)?.body)
    .toEqual({
      devices: null,
    });
  await more.click();
  await expect(
    page
      .getByRole('menu', { name: 'More actions for Alex' })
      .getByRole('menuitemradio', { name: 'Allow unlimited devices' }),
  ).toHaveAttribute('aria-checked', 'true');
});
