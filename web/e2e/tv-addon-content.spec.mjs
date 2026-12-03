import { test } from '@playwright/test';
import { installAvplayInitScript } from './avplay-fixture.mjs';
import { E2E_ORIGIN } from './base-url.mjs';
import { completeAddonJourney, routeAddonContent } from './addon-content-fixture.mjs';
import { newEdge } from './guest-edge.mjs';

test('hosted LG and supported Samsung browse and play generic addon content', async ({ page }) => {
  if (process.env.DEN_TV_PLATFORM === 'tizen') await installAvplayInitScript(page);
  const edge = newEdge();
  const routed = await routeAddonContent(page, edge);
  await completeAddonJourney(page, edge, routed, `${E2E_ORIGIN}/`, { remote: true });
});
