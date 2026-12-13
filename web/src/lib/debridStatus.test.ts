import { describe, expect, it } from 'vitest';
import { debridNotice, debridReportOf, readDebridState } from './debridStatus';

describe('debridReportOf', () => {
  it.each(['ok', 'slow', 'down'] as const)('reads %s', (state) => {
    expect(debridReportOf({ status: 'ok', debrid: { provider: 'torbox', state } })).toEqual({
      state,
    });
  });

  it('keeps the display name Hearth sends beside the id', () => {
    expect(
      debridReportOf({ debrid: { provider: 'torbox', providerName: 'TorBox', state: 'down' } }),
    ).toEqual({ state: 'down', providerName: 'TorBox' });
  });

  it.each([[''], ['  '], [42], [null]])('ignores a providerName of %j', (providerName) => {
    expect(debridReportOf({ debrid: { providerName, state: 'slow' } })).toEqual({ state: 'slow' });
  });

  it.each([[{ status: 'ok' }], [{ debrid: { state: 'melting' } }], [null], ['ok']])(
    'says nothing of %j',
    (health) => expect(debridReportOf(health)).toBeNull(),
  );
});

describe('readDebridState', () => {
  const answering = (body: unknown, asked: string[]) =>
    (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response(JSON.stringify(body));
    }) as typeof fetch;

  it('asks the playback addon’s Hearth mount', async () => {
    const asked: string[] = [];
    const fetchImpl = answering({ debrid: { state: 'down', providerName: 'TorBox' } }, asked);
    expect(await readDebridState({ install: 'x', base: '/den/cfg' }, fetchImpl)).toEqual({
      state: 'down',
      providerName: 'TorBox',
    });
    expect(asked).toEqual(['/den/health']);
  });

  it.each(['/den/~a1b2c3d4', '/scout/scoutcfg'])('asks nothing for %s', async (base) => {
    const asked: string[] = [];
    const fetchImpl = answering({ debrid: { state: 'down' } }, asked);
    expect(await readDebridState({ install: 'x', base }, fetchImpl)).toBeNull();
    expect(asked).toEqual([]);
  });

  it('is null when the read fails', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('offline');
    }) as typeof fetch;
    expect(await readDebridState({ install: 'x', base: '/den/cfg' }, fetchImpl)).toBeNull();
  });
});

it('says something only of a slow or down service', () => {
  expect(debridNotice('down')).toContain('isn’t responding');
  expect(debridNotice('slow')).toContain('slow');
  expect(debridNotice('ok')).toBeNull();
  expect(debridNotice(null)).toBeNull();
  expect(debridNotice('ok', 'TorBox')).toBeNull();
});

it('names the source service by its role when Hearth sends no name', () => {
  expect(debridNotice('down')).toBe(
    'Your source service isn’t responding right now — playback may fail.',
  );
  expect(debridNotice('slow', null)).toBe(
    'Your source service is slow right now — streams may take longer to start.',
  );
});

it('names the provider Hearth reports', () => {
  expect(debridNotice('down', 'TorBox')).toBe(
    'TorBox isn’t responding right now — playback may fail.',
  );
  expect(debridNotice('slow', 'Real-Debrid')).toBe(
    'Real-Debrid is slow right now — streams may take longer to start.',
  );
});
