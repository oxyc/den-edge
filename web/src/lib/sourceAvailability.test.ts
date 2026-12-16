import { describe, expect, it } from 'vitest';
import {
  playVerdict,
  sourceIsDead,
  sourceRank,
  startOrder,
  type SourceFacts,
} from './sourceAvailability';

const source = (
  filename: string,
  readiness: SourceFacts['readiness'],
  actions: SourceFacts['actions'] = readiness === 'ready' ? ['play'] : [],
) => ({ filename, readiness, actions });

describe('source ranking', () => {
  it('never starts a source that is not ready while a ready one exists', () => {
    const sources = [
      source('prepare.mkv', 'unavailable', ['prepare']),
      source('preparing.mkv', 'preparing'),
      source('unknown.mkv', 'unknown'),
      source('ready.mkv', 'ready'),
    ];
    expect(startOrder(sources)[0]?.filename).toBe('ready.mkv');
    // Still true once the ready one is left: the prepare-able ones follow, in the list's own order.
    expect(startOrder(sources, ['ready.mkv']).map((s) => s.filename)).toEqual([
      'prepare.mkv',
      'preparing.mkv',
    ]);
  });

  it('keeps the list order inside a group and tries every ready source first', () => {
    const sources = [
      source('a.mkv', 'preparing'),
      source('b.mkv', 'ready'),
      source('c.mkv', 'unavailable', ['prepare']),
      source('d.mkv', 'ready'),
    ];
    expect(startOrder(sources).map((s) => s.filename)).toEqual([
      'b.mkv',
      'd.mkv',
      'a.mkv',
      'c.mkv',
    ]);
  });

  it('never tries a source that can never be delivered, nor one that grants nothing', () => {
    const sources = [
      source('gone.mkv', 'unavailable'),
      source('silent.mkv', 'unknown'),
      source('ready-without-play.mkv', 'ready', []),
    ];
    expect(startOrder(sources)).toEqual([]);
    expect(sourceRank(sources[0]!)).toBeNull();
    expect(sourceRank(sources[1]!)).toBe(2);
  });
});

describe('the Play button verdict', () => {
  it('is ready when any source is ready', () => {
    expect(
      playVerdict([source('a', 'unavailable'), source('b', 'preparing'), source('c', 'ready')]),
    ).toBe('ready');
  });

  it('is prepare when nothing is ready but one is preparing or may be prepared', () => {
    expect(playVerdict([source('a', 'unavailable'), source('b', 'preparing')])).toBe('prepare');
    expect(playVerdict([source('a', 'unavailable', ['prepare'])])).toBe('prepare');
  });

  it('is none only when every source is undeliverable', () => {
    expect(playVerdict([source('a', 'unavailable'), source('b', 'unavailable')])).toBe('none');
  });

  it('makes no claim without a list, or when nothing says anything', () => {
    expect(playVerdict(undefined)).toBe('unknown');
    expect(playVerdict(null)).toBe('unknown');
    expect(playVerdict([])).toBe('unknown');
    expect(playVerdict([source('a', 'unknown'), source('b', 'unavailable')])).toBe('unknown');
  });
});

describe('a dead source', () => {
  it('is a 404, or a source-scoped failure retrying does not change', () => {
    expect(sourceIsDead({ httpStatus: 404 })).toBe(true);
    expect(sourceIsDead({ scope: 'source', code: 'not_found' })).toBe(true);
    expect(sourceIsDead({ scope: 'source', code: 'failed' })).toBe(true);
  });

  it('is not one that is only warming up, busy or on the way', () => {
    expect(
      sourceIsDead({ httpStatus: 409, scope: 'source', code: 'temporarily_unavailable' }),
    ).toBe(false);
    expect(sourceIsDead({ httpStatus: 200 })).toBe(false);
    expect(sourceIsDead({ httpStatus: 503, scope: 'service', code: 'failed' })).toBe(false);
  });
});
