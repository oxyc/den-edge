// Durable Hearth downloads (hearth-jobs-v1): clients resolve targets, submit one command, and render
// Hearth's neutral job records without running a client-side download scheduler or leaking provider telemetry.
import { test, expect, chromium } from '@playwright/test';
import { guardNetwork, routeTmdb } from './network.mjs';
import { E2E_ORIGIN } from './base-url.mjs';

const movie = {
  id: 42,
  imdb_id: 'tt42',
  title: 'The Movie',
  poster_path: '/poster.jpg',
  backdrop_path: '/backdrop.jpg',
  release_date: '2026-01-01',
  overview: 'A movie that needs a download.',
  genres: [{ name: 'Drama' }],
};

function createFakeHearthJobs(initialPhase = 'active') {
  let seq = 1;
  let phase = initialPhase;
  const requests = [];
  const references = [];
  const jobs = [];
  const targets = new Map();
  const commands = [];
  const resolves = [];

  const advertisement = () => ({
    version: 1,
    targetResolution: 1,
    minimumClientGeneration: 1,
    cutoverId: 'cut_e2e_1',
    phase,
  });

  const snapshot = () => ({
    denJobs: advertisement(),
    records: {
      requests,
      references,
      jobs: jobs.map((j) => (phase === 'freezing' ? { ...j, actions: [] } : j)),
    },
    targets: [...targets.values()],
  });

  return {
    commands,
    resolves,
    setPhase(next) {
      phase = next;
    },
    seedJob({
      requestKind = 'film',
      requestId = `req_${seq++}`,
      referenceId = `ref_${seq++}`,
      jobId = `job_${seq++}`,
      targetRef = `target_${seq++}`,
      state = 'active',
      progress,
      actions,
      descriptor,
    }) {
      if (!requests.some((r) => r.requestId === requestId)) {
        requests.push({
          requestId,
          kind: requestKind,
          target: {
            kind: requestKind,
            ref: requestKind === 'season' ? `target_s_${requestId}` : targetRef,
          },
          status:
            state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'active',
          requestedAt: 1_700_000_000_000 + seq,
        });
      }
      references.push({
        referenceId,
        requestId,
        jobId,
        status:
          state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'active',
      });
      jobs.push({
        jobId,
        target: descriptor.target,
        state,
        attempt: 1,
        ...(progress ? { progress } : {}),
        actions:
          actions ??
          (state === 'failed'
            ? ['retry', 'cancel']
            : state === 'completed' || state === 'cancelled'
              ? []
              : ['cancel']),
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000 + seq,
      });
      targets.set(descriptor.target.ref, descriptor);
    },
    async route(route) {
      const req = route.request();
      const url = new URL(req.url());
      if (phase === 'legacy') {
        return route.fulfill({ status: 404, json: { error: 'not_found' } });
      }
      if (req.method() === 'GET' && url.pathname === '/den/cfg/jobs') {
        return route.fulfill({ json: snapshot() });
      }
      if (req.method() === 'POST' && url.pathname === '/den/cfg/jobs/targets/resolve') {
        const body = JSON.parse(req.postData());
        resolves.push(body);
        const r = body.request;
        if (r.kind === 'film') {
          const target = { kind: 'film', ref: `target_film_${r.content.id}` };
          const descriptor = {
            target,
            content: r.content,
            video: r.video,
            name: 'The Movie',
            artwork: { poster: '/poster.jpg' },
          };
          targets.set(target.ref, descriptor);
          return route.fulfill({ json: { target, descriptor } });
        }
        if (r.kind === 'season') {
          const target = { kind: 'season', ref: `target_season_${r.content.id}_${r.group.id}` };
          const descriptor = {
            target,
            content: r.content,
            group: r.group,
            name: 'Rebecka Martinsson',
            season: 2,
            artwork: { poster: '/poster.jpg' },
          };
          targets.set(target.ref, descriptor);
          return route.fulfill({ json: { target, descriptor } });
        }
        return route.fulfill({ status: 400, json: { error: 'bad_target_resolution' } });
      }
      if (req.method() === 'POST' && url.pathname === '/den/cfg/jobs') {
        if (phase === 'freezing') {
          return route.fulfill({ status: 503, json: { error: 'jobs_cutover_in_progress' } });
        }
        const body = JSON.parse(req.postData());
        commands.push(body);
        if (body.type === 'start') {
          const t = body.arguments.target;
          const requestId = `req_${seq++}`;
          if (t.kind === 'film') {
            const refId = `ref_${seq++}`;
            const jobId = `job_${seq++}`;
            requests.push({
              requestId,
              kind: 'film',
              target: t,
              status: 'active',
              requestedAt: body.arguments.requestedAt,
            });
            references.push({ referenceId: refId, requestId, jobId, status: 'active' });
            jobs.push({
              jobId,
              target: t,
              state: 'active',
              attempt: 1,
              progress: { completedBytes: 400 * 1024 ** 2, totalBytes: 1024 ** 3 },
              actions: ['cancel'],
              createdAt: body.arguments.requestedAt,
              updatedAt: body.arguments.requestedAt,
            });
            return route.fulfill({
              json: {
                commandId: body.commandId,
                denJobs: advertisement(),
                requestId,
                referenceIds: [refId],
                jobIds: [jobId],
              },
            });
          }
          if (t.kind === 'season') {
            requests.push({
              requestId,
              kind: 'season',
              target: t,
              status: 'active',
              requestedAt: body.arguments.requestedAt,
            });
            const epSpecs = [
              {
                ep: 1,
                state: 'active',
                progress: { completedBytes: 500 * 1024 ** 2, totalBytes: 1024 ** 3 },
                actions: ['cancel'],
              },
              { ep: 2, state: 'failed', actions: ['retry', 'cancel'] },
              { ep: 3, state: 'wanted', actions: ['cancel'] },
            ];
            const referenceIds = [];
            const jobIds = [];
            for (const spec of epSpecs) {
              const refId = `ref_${seq++}`;
              const jobId = `job_${seq++}`;
              const epTarget = { kind: 'episode', ref: `target_ep_2_${spec.ep}` };
              targets.set(epTarget.ref, {
                target: epTarget,
                content: { namespace: 'tmdb', type: 'tv', id: '70742' },
                video: {
                  content: { namespace: 'tmdb', type: 'tv', id: '70742' },
                  id: `episode:2:${spec.ep}`,
                },
                name: 'Rebecka Martinsson',
                videoTitle: `Part ${spec.ep}`,
                season: 2,
                episode: spec.ep,
                artwork: { poster: '/poster.jpg' },
              });
              references.push({ referenceId: refId, requestId, jobId, status: 'active' });
              jobs.push({
                jobId,
                target: epTarget,
                state: spec.state,
                attempt: 1,
                ...(spec.progress ? { progress: spec.progress } : {}),
                actions: spec.actions,
                createdAt: body.arguments.requestedAt,
                updatedAt: body.arguments.requestedAt + spec.ep,
              });
              referenceIds.push(refId);
              jobIds.push(jobId);
            }
            return route.fulfill({
              json: {
                commandId: body.commandId,
                denJobs: advertisement(),
                requestId,
                referenceIds,
                jobIds,
              },
            });
          }
        }
        if (body.type === 'retry') {
          const job = jobs.find((j) => j.jobId === body.arguments.jobId);
          if (job) {
            job.state = 'queued';
            job.attempt += 1;
            job.actions = ['cancel'];
            delete job.progress;
            job.updatedAt = body.arguments.at;
          }
          return route.fulfill({
            json: {
              commandId: body.commandId,
              denJobs: advertisement(),
              jobId: body.arguments.jobId,
              attempt: job?.attempt ?? 2,
            },
          });
        }
        if (body.type === 'cancel') {
          const cancelledReferenceIds = [];
          if (body.arguments.requestId) {
            const r = requests.find((x) => x.requestId === body.arguments.requestId);
            if (r) r.status = 'cancelled';
            for (const ref of references.filter((x) => x.requestId === body.arguments.requestId)) {
              ref.status = 'cancelled';
              cancelledReferenceIds.push(ref.referenceId);
              const job = jobs.find((j) => j.jobId === ref.jobId);
              if (job) {
                job.state = 'cancelled';
                job.actions = [];
                delete job.progress;
              }
            }
          } else if (body.arguments.referenceId) {
            const ref = references.find((x) => x.referenceId === body.arguments.referenceId);
            if (ref) {
              ref.status = 'cancelled';
              cancelledReferenceIds.push(ref.referenceId);
              const job = jobs.find((j) => j.jobId === ref.jobId);
              if (job) {
                job.state = 'cancelled';
                job.actions = [];
                delete job.progress;
              }
            }
          }
          return route.fulfill({
            json: {
              commandId: body.commandId,
              denJobs: advertisement(),
              cancelledReferenceIds,
            },
          });
        }
        return route.fulfill({ status: 400, json: { error: 'bad_command' } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  };
}

async function setupRoutes(page, hearth) {
  await guardNetwork(page);
  await routeTmdb(page, (r) => r.fulfill({ json: movie }));
  await page.route('https://image.tmdb.org/**', (r) =>
    r.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="342" height="513"><rect width="342" height="513" fill="blue"/></svg>',
    }),
  );
  await page.route('**/den/cfg/jobs**', (route) => hearth.route(route));
}

test('film download resolves on Hearth, renders neutral state, and survives reload in another browser context', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  });
  try {
    const hearth = createFakeHearthJobs('active');
    const contextA = await browser.newContext();
    const pageA = await contextA.newPage();
    await setupRoutes(pageA, hearth);
    await pageA.goto(`${E2E_ORIGIN}/test/downloads.html?page=title`);

    await pageA.getByRole('button', { name: 'Download', exact: true }).click();
    await expect(pageA.getByText('Downloading 39%')).toBeVisible({ timeout: 15_000 });
    expect(hearth.resolves).toHaveLength(1);
    expect(hearth.commands).toHaveLength(1);
    expect(hearth.commands[0]).toMatchObject({
      type: 'start',
      arguments: { kind: 'film', target: { kind: 'film', ref: 'target_film_42' } },
    });
    await contextA.close();

    // Closing the originating tab never interrupts Hearth; a second browser sees the same durable job.
    const contextB = await browser.newContext();
    const pageB = await contextB.newPage();
    await setupRoutes(pageB, hearth);
    await pageB.goto(`${E2E_ORIGIN}/test/downloads.html?page=downloads`);
    const card = pageB.locator('[data-download]').first();
    await expect(card).toContainText('The Movie');
    await expect(card).toContainText('Downloading 39%');
    await expect(card).toContainText('400 MB / 1.0 GB');
    await expect(card).not.toContainText('TorBox');
    await expect(card).not.toContainText('seed');
    await expect(card.getByRole('button', { name: 'Cancel download' })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await contextB.close();
  } finally {
    await browser.close();
  }
});

test('season download submits one durable Hearth intent and enforces Retry, Cancel episode, and Cancel season', async ({
  page,
}) => {
  const hearth = createFakeHearthJobs('active');
  await setupRoutes(page, hearth);
  await page.goto(`${E2E_ORIGIN}/test/downloads.html?page=season`);

  await page.getByRole('button', { name: 'Download season 2' }).click();
  await expect(page.locator('[data-download]')).toHaveCount(3, { timeout: 15_000 });
  expect(hearth.resolves).toHaveLength(1);
  expect(hearth.commands).toHaveLength(1);
  expect(hearth.commands[0].arguments.kind).toBe('season');

  // Neutral states for active, failed, and unaired wanted episodes.
  await expect(page.getByText('Downloading 48%')).toBeVisible();
  await expect(page.getByText('Download failed')).toBeVisible();
  await expect(page.getByText('Waiting for a release', { exact: true })).toBeVisible();

  // Only the failed job advertises Retry.
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.locator('.download-status').getByText('Queued', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0);

  // Cancel one episode leaves the other two.
  await page.getByRole('button', { name: 'Cancel episode' }).first().click();
  await expect(page.locator('[data-download]')).toHaveCount(2);

  // Cancel season cancels the whole season request.
  await page.getByRole('button', { name: 'Cancel season' }).first().click();
  await expect(page.locator('[data-download]')).toHaveCount(0);
  await expect(page.getByText(/No downloads yet/)).toBeVisible();
});

test('Downloads handles freezing read-only mode, unavailable servers, and 426 stale-tab reload guard', async ({
  page,
}) => {
  const hearth = createFakeHearthJobs('freezing');
  hearth.seedJob({
    state: 'active',
    progress: { completedBytes: 256 * 1024 ** 2, totalBytes: 1024 ** 3 },
    descriptor: {
      target: { kind: 'film', ref: 'target_frozen' },
      content: { namespace: 'tmdb', type: 'movie', id: '42' },
      name: 'The Movie',
    },
  });
  await setupRoutes(page, hearth);
  await page.goto(`${E2E_ORIGIN}/test/downloads.html?page=downloads`);
  await expect(page.getByText(/temporarily read-only/)).toBeVisible();
  await expect(page.locator('[data-download]').first()).toContainText('The Movie');
  await expect(page.getByRole('button', { name: /Cancel|Retry/ })).toHaveCount(0);

  hearth.setPhase('legacy');
  await page.goto(`${E2E_ORIGIN}/test/downloads.html?page=downloads`);
  await expect(page.getByText(/Downloads aren’t available on this server yet/)).toBeVisible();

  // 426 client_reload_required triggers one reload, and a repeated 426 latches reload notice without looping.
  let gets = 0;
  await page.unroute('**/den/cfg/jobs**');
  await page.route('**/den/cfg/jobs**', (route) => {
    gets++;
    return route.fulfill({
      status: 426,
      json: { error: 'client_reload_required', minimumClientGeneration: 2, reload: true },
    });
  });
  await page.goto(`${E2E_ORIGIN}/test/downloads.html?page=downloads`);
  await expect(page.getByRole('alert')).toContainText('Reload Den to manage downloads.');
  expect(gets).toBeLessThanOrEqual(2);
});
