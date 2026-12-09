import { describe, expect, it } from 'vitest';
import type { Release, Session } from './remux';
import {
  autoSwitchedNotice,
  autoSwitchNotice,
  deliveryUnchangedNotice,
  nothingFits,
  optionLabel,
  pickLabel,
  swapNotice,
  unchangedNotice,
  unplayable,
} from './releaseVerdicts';

const session = (release: Partial<Session['release']> = {}): Session => ({
  playlist: '/remux/s/sid/sig/master.m3u8',
  duration: 7200,
  release: { label: '1080p • WEB-DL', filename: 'b.mkv', size: 1, ...release },
  audioTrack: 0,
  audioTracks: [],
});

describe('swapNotice', () => {
  it('says nothing when the release asked for is the one playing, or none was asked for', () => {
    expect(swapNotice('b.mkv', session())).toBeNull();
    expect(swapNotice(undefined, session())).toBeNull();
  });

  it('says only that it couldn’t play here when den-remux gives no reason', () => {
    expect(swapNotice('a.mkv', session(), () => '4K • REMUX')).toBe(
      'Couldn’t play 4K • REMUX in this browser — playing 1080p • WEB-DL instead.',
    );
  });

  it('gives den-remux’s reason, and its account of what was asked for over the page’s', () => {
    const swapped = session({ requested: { filename: 'a.mkv', why: 'Dolby Vision profile 5' } });
    expect(swapNotice(undefined, swapped)).toBe(
      'Couldn’t play a.mkv here (Dolby Vision profile 5) — playing 1080p • WEB-DL instead.',
    );
    expect(swapNotice('x.mkv', swapped, (f) => `label of ${f}`)).toContain('label of a.mkv');
  });

  it('is silent when den-remux names the very release that plays as the requested one', () => {
    expect(swapNotice('b.mkv', session({ requested: { filename: 'b.mkv' } }))).toBeNull();
  });
});

describe('autoSwitchNotice', () => {
  it('names why, and counts in once the release list has loaded enough to', () => {
    expect(autoSwitchNotice('decode', '1080p • WEB-DL', 2, 5)).toBe(
      '1080p • WEB-DL couldn’t play here — trying another release… (2 of 5)',
    );
    expect(autoSwitchNotice('delivery', '4K • REMUX', 1)).toBe(
      '4K • REMUX is too slow for this connection — trying another release…',
    );
  });
});

describe('autoSwitchedNotice', () => {
  it('says what moved and why, past tense once it has landed', () => {
    expect(autoSwitchedNotice('decode', '1080p • WEB-DL', '720p • WEB')).toBe(
      '1080p • WEB-DL couldn’t play here — playing 720p • WEB instead.',
    );
    expect(autoSwitchedNotice('delivery', '4K • REMUX', '1080p • WEB-DL')).toBe(
      '4K • REMUX was too slow for this connection — playing 1080p • WEB-DL instead.',
    );
  });
});

describe('unplayable', () => {
  const list: Release[] = [
    { label: 'a', filename: 'a.mkv', plays: 'no', why: 'no HDR here' },
    { label: 'b', filename: 'b.mkv', plays: 'convert' },
    { label: 'c', filename: 'c.mkv', plays: 'no' },
    { label: 'd', filename: 'd.mkv', plays: 'yes' },
  ];

  it('holds the releases that won’t play, with their reasons', () => {
    expect([...unplayable(list)]).toEqual([
      ['a.mkv', 'no HDR here'],
      ['c.mkv', ''],
    ]);
  });

  it('fails open: no verdicts disable nothing', () => {
    expect(unplayable(null).size).toBe(0);
    expect(unplayable(undefined).size).toBe(0);
    expect(unplayable([]).size).toBe(0);
  });
});

describe('optionLabel', () => {
  it('marks what won’t play, and what is converted, and leaves the rest alone', () => {
    expect(optionLabel({ label: 'a', filename: 'a', plays: 'no' })).toBe('a — can’t play here');
    expect(optionLabel({ label: 'a', filename: 'a', plays: 'convert' })).toBe('a — converted');
    expect(optionLabel({ label: 'a', filename: 'a', plays: 'yes' })).toBe('a');
  });
  it('reads scout’s bullets as the Sources panel does, the pack it came from included', () => {
    expect(
      optionLabel({
        label: '4K • WEB-DL • Dolby Vision • Atmos • 11 GB · from a 105 GB pack',
        filename: 'a',
        plays: 'yes',
      }),
    ).toBe('4K · WEB-DL · Dolby Vision · Atmos · 11 GB · from a 105 GB pack');
  });
});

describe('pickLabel', () => {
  it('is the quality and the size, without the pack', () => {
    expect(pickLabel({ label: '4K • WEB-DL • Dolby Vision • 11 GB · from a 105 GB pack' })).toBe(
      '4K · 11 GB',
    );
    expect(pickLabel({ label: '1080p • WEB-DL • 13.2 GB' })).toBe('1080p · 13.2 GB');
  });
  it('is the quality alone where no size is named', () => {
    expect(pickLabel({ label: '720p • WEB' })).toBe('720p');
    expect(pickLabel({ label: 'Fixture 1080p' })).toBe('Fixture 1080p');
  });
});

describe('unchangedNotice', () => {
  it('says a change could not be made as a copy only when no copy would do', () => {
    for (const failure of ['none', 'noCopy', 'noFit', 'transcode'] as const) {
      expect(nothingFits(failure)).toBe(true);
      expect(unchangedNotice(failure)).toBe(
        'That can’t be played here as it is, so this carries on as it was.',
      );
    }
  });

  it('gives den-remux’s own reason for any other refusal', () => {
    for (const failure of [
      'unreachable',
      'busy',
      'starting',
      'login',
      'ended',
      'public',
      'ipv6',
      'cast',
      'request',
      'sourceUnavailable',
      'timedOut',
      'temporarilyUnavailable',
      'protocol',
    ] as const)
      expect(nothingFits(failure), failure).toBe(false);
    expect(unchangedNotice('unreachable')).toContain('Couldn’t reach Den’s player');
    expect(unchangedNotice('busy')).toContain('already playing as much as it can');
    // Distinct from `busy`: nothing of anyone else's is holding the slot, only this browser's or
    // install's own last attempt still opening.
    expect(unchangedNotice('starting')).toContain('finishing this browser');
    expect(unchangedNotice('login')).toContain('key');
    expect(unchangedNotice('request')).toContain('couldn’t use that request');
    expect(unchangedNotice('sourceUnavailable')).toContain('available playback paths');
    expect(unchangedNotice('timedOut')).toContain('took too long');
    expect(unchangedNotice('temporarilyUnavailable')).toContain('temporarily unavailable');
    expect(unchangedNotice('protocol')).toContain('answer this page couldn’t use');
    expect(unchangedNotice('ended', 'Your access to Kim’s library ended')).toBe(
      'Your access to Kim’s library ended, so this carries on as it was.',
    );
  });

  // A cast refused by Hearth read "Den’s player couldn’t use that request" (2026-11-08), which blamed the page for
  // what was the receiver.
  it('names Hearth’s reason for refusing a direct stream instead of blaming the request', () => {
    const refused = (cause?: string) =>
      unchangedNotice('request', null, { code: 'direct_unavailable', cause });
    expect(refused('torbox_receiver_unsupported')).toBe(
      'The receiver can’t play this release as your source service streams it, so this carries on as it was.',
    );
    expect(refused('torbox_dolby_vision_unsupported')).toContain('Dolby Vision');
    expect(refused('torbox_item_not_found')).toContain(
      'Your source service no longer has this release',
    );
    expect(refused('torbox_unreachable')).toContain(
      'Your source service couldn’t prepare that change',
    );
    expect(refused()).toContain('no source service');
    expect(refused()).not.toContain('couldn’t use that request');
  });

  it('never names the provider behind a cause code', () => {
    for (const cause of [
      'torbox_receiver_unsupported',
      'torbox_dolby_vision_unsupported',
      'torbox_item_not_found',
      'torbox_unreachable',
      undefined,
    ])
      expect(unchangedNotice('request', null, { code: 'direct_unavailable', cause })).not.toMatch(
        /torbox/i,
      );
  });
});

describe('deliveryUnchangedNotice', () => {
  it('names the path that refused and the one that carries on', () => {
    expect(deliveryUnchangedNotice('direct', 'request')).toBe(
      'Your source couldn’t play this release directly just now, so it carries on through Den Remux.',
    );
    expect(deliveryUnchangedNotice('converted', 'transcode')).toBe(
      'Den Remux couldn’t play this release just now, so it carries on directly from your source.',
    );
  });

  it('says ended access as itself', () => {
    expect(deliveryUnchangedNotice('direct', 'ended', 'Your access to Kim’s library ended')).toBe(
      'Your access to Kim’s library ended, so this carries on as it was.',
    );
  });
});
