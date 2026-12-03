import { test } from '@playwright/test';
import { installAvplayInitScript } from './avplay-fixture.mjs';
import { E2E_ORIGIN } from './base-url.mjs';
import { completeAddonJourney, routeAddonContent } from './addon-content-fixture.mjs';
import { newEdge } from './guest-edge.mjs';

const API = 'https://den-tv-api.example.invalid';
const SERVICE = 'https://den-tv-service.example.invalid';
const ENTRY = `${E2E_ORIGIN}/package/index.html`;

test('packaged supported Samsung browses and plays generic addon content across its service origin', async ({
  page,
}) => {
  test.skip(
    process.env.DEN_TIZEN_VERSION === '3.0',
    'Tizen 3 has no supported HLS playback engine',
  );
  await installAvplayInitScript(page);
  const edge = newEdge();
  const routed = await routeAddonContent(page, edge, {
    api: API,
    service: SERVICE,
    cors: true,
  });
  await page.route(`${E2E_ORIGIN}/package/**`, (route) => route.continue());
  await completeAddonJourney(page, edge, routed, ENTRY, { remote: true });
});
