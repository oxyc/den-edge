// What a third-party addon gives Den, in a line for Settings › Plugins: from its manifest's resources, their types and
// its catalogs, as Den Hearth projects them (den-spec read-resources-v1 §2). Only what Hearth can invoke counts.

import { i18n } from '../lib/i18n.svelte';
import type { ReadAddon } from '../lib/addonContent';

/** A resource by its Stremio name; any other is shown as the addon names it. Catalogs are counted on their own. */
const WHAT: Record<string, () => string> = {
  stream: () => i18n.phrase('Streams'),
  subtitles: () => i18n.phrase('Subtitles'),
  meta: () => i18n.phrase('Details'),
};
/** A content type by its Stremio name; an addon's own type is shown as it names it. */
const TYPES: Record<string, () => string> = {
  movie: () => i18n.phrase('movies'),
  series: () => i18n.phrase('series'),
  channel: () => i18n.phrase('channels'),
  tv: () => i18n.phrase('TV'),
};

export function addonProvides(addon: ReadAddon): string {
  const parts = addon.resources
    .filter(
      (resource) =>
        resource.name !== 'catalog' &&
        (resource.support === 'executable' || resource.support === 'tested'),
    )
    .map((resource) => {
      const what = WHAT[resource.name]?.() ?? resource.name;
      const types = resource.types.map((type) => TYPES[type]?.() ?? type);
      return types.length
        ? i18n.format('plugins.resourceFor', '{what} for {types}', {
            what,
            types: types.join(', '),
          })
        : what;
    });
  const catalogs = addon.catalogs.length;
  if (catalogs)
    parts.push(
      i18n.format(
        catalogs === 1 ? 'plugins.catalogCount.one' : 'plugins.catalogCount.other',
        catalogs === 1 ? '{count} catalog' : '{count} catalogs',
        { count: catalogs },
      ),
    );
  return parts.length ? parts.join(' · ') : i18n.phrase('Nothing Den can use yet');
}
