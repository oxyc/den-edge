import { findAtlas, findReel, findScout, type Addon } from './scout';
import { findRemux } from './remuxRoute';
import type { Routes } from './routes';

/** Publish independent services as they answer. A playback route can be unreachable while the
 * same-origin discovery addons work. Disposal also prevents old settings overwriting new ones. */
export function discoverServices(
  installed: string[],
  routes: Routes,
  publish: {
    /** Omitted by a guest: with no receiver the probe is never issued, so the playback services cannot be
     * discovered at all. Stronger than relying on an empty plugin list — `findRemux` reads the routes
     * table and never consults plugins. Undefined when the configured playback server could not be reached. */
    scout?: (value: Addon | null | undefined) => void;
    /** Undefined when atlas could not be reached at all, which says nothing about whether there is one. */
    atlas: (value: Addon | null | undefined) => void;
    reel: (value: Addon | null) => void;
    remux?: (value: string | null) => void;
  },
): () => void {
  let current = true;
  const accept = <T>(work: Promise<T | null>, receive: (value: T | null) => void) => {
    void work.then(
      (value) => {
        if (current) receive(value);
      },
      () => {
        if (current) receive(null);
      },
    );
  };
  if (publish.scout) accept(findScout(installed, routes), publish.scout);
  accept(findAtlas(installed, routes), publish.atlas);
  accept(findReel(installed, routes), publish.reel);
  if (publish.remux) accept(findRemux(routes.remux ?? []), publish.remux);
  return () => {
    current = false;
  };
}
