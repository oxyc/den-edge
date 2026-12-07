import { describe, expect, it } from 'vitest';
import { jobFacts, jobHeadline, jobPhase, jobTrouble } from './downloadStatus';
import type { HearthDownloadItem } from './hearthJobs';

const item = (overrides: Partial<HearthDownloadItem> = {}): HearthDownloadItem => ({
  key: 'ref_1',
  requestId: 'req_1',
  requestKind: 'film',
  referenceId: 'ref_1',
  jobId: 'job_1',
  target: { kind: 'film', ref: 'target_1' },
  state: 'active',
  attempt: 1,
  actions: ['cancel'],
  canRetry: false,
  canCancel: true,
  requestedAt: 1,
  createdAt: 1,
  updatedAt: 2,
  name: 'One',
  ...overrides,
});

describe('neutral Hearth download presentation', () => {
  it('formats neutral state headlines and coarse byte progress without provider telemetry', () => {
    const active = item({
      state: 'active',
      fraction: 0.42,
      progress: { completedBytes: 420 * 1024 ** 2, totalBytes: 1024 ** 3 },
    });
    expect(jobHeadline(active)).toBe('Downloading 42%');
    expect(jobPhase(active)).toBe('downloading');
    expect(jobTrouble(active)).toBe(false);
    expect(jobFacts(active)).toEqual(['420 MB / 1.0 GB']);
  });

  it('maps every neutral Hearth state cleanly', () => {
    expect(jobHeadline(item({ state: 'queued' }))).toBe('Queued');
    expect(jobPhase(item({ state: 'queued' }))).toBe('queued');
    expect(jobHeadline(item({ state: 'wanted' }))).toBe('Waiting for a release');
    expect(jobHeadline(item({ state: 'completed' }))).toBe('Ready to play');
    expect(jobPhase(item({ state: 'completed' }))).toBe('ready');
    expect(jobHeadline(item({ state: 'failed' }))).toBe('Download failed');
    expect(jobPhase(item({ state: 'failed' }))).toBe('trouble');
    expect(jobTrouble(item({ state: 'failed' }))).toBe(true);
    expect(jobHeadline(item({ state: 'cancelled' }))).toBe('Cancelled');
  });

  it('includes episode video titles alongside coarse byte counts', () => {
    const ep = item({
      state: 'active',
      videoTitle: 'Pilot',
      progress: { completedBytes: 512 * 1024 ** 2 },
    });
    expect(jobFacts(ep)).toEqual(['Pilot', '512 MB']);
  });
});
