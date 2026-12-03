import { test } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';
import { completeAddonJourney, routeAddonContent } from './addon-content-fixture.mjs';
import { newEdge } from './guest-edge.mjs';

test('browser browses, saves and plays generic configured-addon content', async ({ page }) => {
  const edge = newEdge();
  const routed = await routeAddonContent(page, edge);
  await completeAddonJourney(page, edge, routed, `${E2E_ORIGIN}/`, {
    exerciseHlsFailure: true,
  });
});
