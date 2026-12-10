import { test } from '@playwright/test';
import { completeAddonCatalogJourney, routeAddonCatalogs } from './addon-catalog-fixture.mjs';
import { newEdge } from './guest-edge.mjs';

test('hosted LG and Samsung page a third-party addon catalog with the remote and open its titles', async ({
  page,
}) => {
  const routed = await routeAddonCatalogs(page, newEdge());
  await completeAddonCatalogJourney(page, routed, { remote: true });
});
