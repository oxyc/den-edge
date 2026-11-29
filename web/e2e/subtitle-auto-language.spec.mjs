// A viewer who never set Settings' subtitle language gets the automatic choice: den-core's `subtitle_pick`, the rule
// the Apple apps use (oxyc/den-edge#1480). den-remux offers renditions in the viewer's languages and in English, all
// DEFAULT=NO (`subs::plan`), so whichever shows by itself is the player's own doing. A signed-in profile's language
// is its interface language; a guest's is the browser's first.
//
// WebKit is what an iPhone plays HLS through — natively, with no hls.js in the way (`nativeHls.ts`: any WebKit
// browser, not only Safari's own UA) — so this is the engine whose own `<video>`.textTracks the pick has to drive.
import { test, expect, webkit } from '@playwright/test';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { guardNetwork, routeTmdb } from './network.mjs';
import { showsSubtitles, subtitleChoice, subtitlesButton } from './player-options.mjs';
import { E2E_ORIGIN } from './base-url.mjs';

const ORIGIN = E2E_ORIGIN;
const hls = new URL('./media/hls/', import.meta.url);
const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nHello.\n';
// An iPhone's own WebKit build: `nativeHls.ts` gates on `navigator.vendor`, not the viewport, so this UA is
// what actually matters — Playwright's `devices['iPhone …']` sets `isMobile`, which triggered unrelated
// network probing here; a plain context with this UA is what an iPhone's Safari or Chrome sends, either way.
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ' +
  'Version/18.0 Mobile/15E148 Safari/604.1';

const audio = (language) => [{ language, name: null, channels: 2, commentary: false }];
/** Fauda S1E3's own shape: Hebrew audio, no Swedish rendition anywhere, English the only one offered. */
const foreignAudioSession = {
  sid: 's1',
  playlist: '/direct/s/s1/sig/master.m3u8',
  duration: 60,
  release: { label: 'Fixture 1080p', filename: 'fixture.mkv', size: 1 },
  video: { codec: 'h264', transcoded: false },
  audioTrack: 0,
  audioTracks: audio('heb'),
  subtitles: [{ language: 'en', name: 'English' }],
};

/** What `playlist::master` writes for each subtitle rendition: DEFAULT=NO, never auto-selected by the engine itself —
 * the player has to turn one on through `video.textTracks`, not rely on the playlist alone. */
const masterFor = (subtitles) => `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-INDEPENDENT-SEGMENTS
${subtitles
  .map(
    (sub, i) =>
      `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${sub.name}",LANGUAGE="${sub.language}",DEFAULT=NO,AUTOSELECT=YES,FORCED=NO,URI="sub${i}.m3u8"`,
  )
  .join('\n')}
#EXT-X-STREAM-INF:BANDWIDTH=1000000,AVERAGE-BANDWIDTH=1000000,CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"
media.m3u8
`;
const subMedia = (i) => `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:60
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:60.0,
sub${i}.vtt
#EXT-X-ENDLIST
`;

async function mockSession(page, session = foreignAudioSession) {
  await guardNetwork(page);
  await routeTmdb(page, (r) => r.fulfill({ json: { imdb_id: 'tt42' } }));
  await page.route(`${ORIGIN}/skipdb/**`, (r) => r.fulfill({ status: 404, json: {} }));
  await page.route(`${ORIGIN}/config`, (r) => r.fulfill({ json: {} }));
  await page.route(`${ORIGIN}/direct/session`, (r) => r.fulfill({ status: 201, json: session }));
  await page.route(`${ORIGIN}/direct/releases`, (r) => r.fulfill({ json: { releases: [] } }));
  await page.route(`${ORIGIN}/direct/s/**`, async (r) => {
    const request = r.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'DELETE') return r.fulfill({ status: 204 });
    if (request.method() === 'POST') return r.fulfill({ status: 204 });
    const name = path.split('/').pop();
    if (name === 'master.m3u8')
      return r.fulfill({
        contentType: 'application/vnd.apple.mpegurl',
        body: masterFor(session.subtitles),
      });
    const sub = /^sub(\d+)\.(m3u8|vtt)$/.exec(name);
    if (sub?.[2] === 'm3u8')
      return r.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: subMedia(sub[1]) });
    if (sub?.[2] === 'vtt') return r.fulfill({ contentType: 'text/vtt', body: vtt });
    return r.fulfill({
      contentType: name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4',
      body: await readFile(new URL(name, hls)),
    });
  });
}

/** The showing text track's language, or null: whichever `video.textTracks` has `mode === 'showing'`. */
function shownLanguage() {
  const video = document.querySelector('.player video');
  for (const track of video?.textTracks ?? []) if (track.mode === 'showing') return track.language;
  return null;
}

/** Plays `session` in a WebKit page with `locale` and the fixture's `query`; hands back the page once it plays. */
async function playing(browser, { locale, query = '', session }) {
  const context = await browser.newContext({ userAgent: IPHONE_UA, locale });
  const page = await context.newPage();
  await mockSession(page, session);
  await page.goto(`${ORIGIN}/test/player.html${query}`);
  await page.waitForFunction(
    () => (document.querySelector('.player video')?.currentTime ?? 0) > 1,
    undefined,
    { timeout: 30_000 },
  );
  return page;
}

test.describe('automatic subtitles', () => {
  test.skip(!existsSync(webkit.executablePath()), 'WebKit is not installed here');

  test('a Swedish guest is shown the release’s only rendition, English, without asking', async () => {
    const browser = await webkit.launch();
    try {
      const page = await playing(browser, { locale: 'sv-SE', query: '?guest' });
      await expect.poll(() => page.evaluate(shownLanguage), { timeout: 10_000 }).toBe('en');
    } finally {
      await browser.close();
    }
  });

  test('a guest gets the browser’s language, a profile its interface language', async () => {
    const browser = await webkit.launch();
    const session = {
      ...foreignAudioSession,
      subtitles: [
        { language: 'en', name: 'English' },
        { language: 'sv', name: 'Swedish' },
      ],
    };
    try {
      const guest = await playing(browser, { locale: 'sv-SE', query: '?guest', session });
      await expect.poll(() => guest.evaluate(shownLanguage), { timeout: 10_000 }).toBe('sv');
      // The same Swedish browser signed in to an English profile: the profile's language decides.
      const profile = await playing(browser, { locale: 'sv-SE', session });
      await expect.poll(() => profile.evaluate(shownLanguage), { timeout: 10_000 }).toBe('en');
    } finally {
      await browser.close();
    }
  });

  test('an English dub of a Hebrew title gets its forced English track', async () => {
    const browser = await webkit.launch();
    const session = {
      ...foreignAudioSession,
      audioTracks: audio('eng'),
      subtitles: [{ language: 'en', name: 'English (Forced)' }],
    };
    try {
      const page = await playing(browser, {
        locale: 'en-US',
        query: '?originalLanguage=he',
        session,
      });
      await expect.poll(() => page.evaluate(shownLanguage), { timeout: 10_000 }).toBe('en');
    } finally {
      await browser.close();
    }
  });

  test('untagged audio of a title in the viewer’s own language gets no subtitles', async () => {
    const browser = await webkit.launch();
    const session = {
      ...foreignAudioSession,
      audioTracks: audio('und'),
      subtitles: [
        { language: 'sv', name: 'Swedish' },
        { language: 'en', name: 'English' },
      ],
    };
    try {
      const page = await playing(browser, {
        locale: 'sv-SE',
        query: '?guest&originalLanguage=sv',
        session,
      });
      await showsSubtitles(page, 'Off');
      expect(await page.evaluate(shownLanguage)).toBeNull();
    } finally {
      await browser.close();
    }
  });

  test('audio in the viewer’s language shows nothing until they pick English themselves', async () => {
    const browser = await webkit.launch();
    try {
      const page = await playing(browser, {
        locale: 'en-US',
        session: { ...foreignAudioSession, audioTracks: audio('eng') },
      });
      expect(await page.evaluate(shownLanguage)).toBeNull();
      await showsSubtitles(page, 'Off');
      await subtitlesButton(page).click();
      await subtitleChoice(page, /English/).click();
      await expect.poll(() => page.evaluate(shownLanguage), { timeout: 10_000 }).toBe('en');
    } finally {
      await browser.close();
    }
  });
});
