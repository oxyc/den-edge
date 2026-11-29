import { expect, it } from 'vitest';
import { VisitorActivityProjection, type VisitorActivityStore } from './visitorActivity.svelte';
import type { Title } from './library';

function memoryStore(): VisitorActivityStore {
  const values = new Map<string, unknown>();
  return {
    get: (key) => values.get(key),
    update: async <T>(key: string, change: (current: unknown) => T) => {
      const next = change(values.get(key));
      values.set(key, next);
      return next;
    },
  };
}

const title = (id: number): Title => ({ type: 'movie', id, title: `T${id}` }) as Title;

it('names the titles a visitor disliked, which the rows under a title never offer back', async () => {
  const activity = new VisitorActivityProjection(memoryStore());
  await activity.setReaction(title(1), 'dislike');
  await activity.setReaction(title(2), 'like');
  await activity.setWatched(title(3), true);
  await activity.setReaction(title(4), 'dislike');
  await activity.setReaction(title(4), null);
  expect([...activity.dislikedKeys]).toEqual(['movie:1']);
  expect([...activity.watchedKeys]).toEqual(['movie:3']);
});
