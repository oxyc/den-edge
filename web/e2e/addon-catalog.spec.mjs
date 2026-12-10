import { test } from '@playwright/test';
import { completeAddonCatalogJourney, routeAddonCatalogs } from './addon-catalog-fixture.mjs';
import { newEdge } from './guest-edge.mjs';

test('browser pages a third-party addon catalog on scroll and opens each kind of its titles', async ({
  page,
}) => {
  const routed = await routeAddonCatalogs(page, newEdge());
  await completeAddonCatalogJourney(page, routed);
});
