<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import type { PageSnapshot } from './lib/pageSnapshot';
  import type * as TouchNavigation from './lib/touchNavigation';
  import RoutePage from './components/RoutePage.svelte';
  import { Navigation, appPath, foreignProfileEntry, nearest, routeKey } from './lib/navigation';
  import { pageTitle } from './lib/pageTitle';
  import { parseRoute, type Route } from './lib/route';
  import { swapOnNavigation } from './lib/release';
  import { currentAppPath } from './lib/runtimeUrl';
  import { clearTabName } from './lib/tabName.svelte';

  let {
    children,
    onchange,
    profile = '',
  }: {
    children: Snippet<[Route, boolean]>;
    onchange: (route: Route) => void;
    /** The active profile's session key. Entries stamped with another one are never traversed back into. */
    profile?: string;
  } = $props();
  // The parent keys this entire scope by the typed active profile, including all retained pages and data.
  const navigation = new Navigation(
    __DEN_TV_PACKAGED__ ? currentAppPath() : location.pathname + location.search,
  );
  let current = $state.raw(navigation.current);
  let pages = $state.raw([...navigation.pages.values()]);
  let revision = 0;
  let restoring = false;
  let requestedKey = routeKey(navigation.current.route);
  let requestedPageKey = navigation.current.key;
  /** The page whose arrival fades in (`RoutePage`), or none where something has already moved it. */
  let entering = $state.raw<string | null>(null);
  let loadingSnapshot = $state.raw<PageSnapshot | null>(null);
  /** Page copies and Den's own swipe, loaded only where there is touch (`touchNavigation.ts`). */
  let touch = $state.raw<typeof TouchNavigation | null>(null);

  onMount(() => {
    const previous = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    let scope = crypto.randomUUID();
    let position = 0;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Imperative history bookkeeping; only the explicit current/pages state drives rendering.
    const entries = new Map<number, { routeKey: string; pageKey: string }>([
      [0, { routeKey: routeKey(current.route), pageKey: current.key }],
    ]);
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Frozen DOM cache is outside Svelte rendering and must not create reactive dependencies.
    const snapshots = new Map<string, PageSnapshot>();
    /** The page just left, whose snapshot the next update takes (`follow`). */
    let unsaved: string | null = null;
    /**
     * Keep the page where it was just put until the viewer does something.
     *
     * A poster tapped while Home was still gliding from a fling opened its title at the top, and the glide carried
     * on — on the title, which then slid down by the rest of it. The scroll that follows a navigation and comes
     * from no new touch, wheel or key, while the page was still moving as it was left, is that glide, and is
     * undone until it stops — a frame with no movement — or any of those inputs hands scrolling back. Scrolls
     * made after a page has settled, by the page itself or anything else, are left alone.
     */
    let releaseScroll = () => {};
    /**
     * Whether the document moved within the last frame or two, as a page left mid-glide did. Counted in frames,
     * not milliseconds: a slow device's frames can each outlast any fixed time, and its glide would read as settled.
     */
    let moving = false;
    let settle = 0;
    const scrolled = () => {
      moving = true;
      cancelAnimationFrame(settle);
      settle = requestAnimationFrame(
        () => (settle = requestAnimationFrame(() => (moving = false))),
      );
    };
    window.addEventListener('scroll', scrolled, { passive: true });
    const holdScroll = (x: number, y: number, gliding: boolean) => {
      releaseScroll();
      if (!gliding) return;
      let quiet = 0;
      const pin = () => {
        quiet = 0;
        if (window.scrollX !== x || window.scrollY !== y)
          window.scrollTo({ left: x, top: y, behavior: 'instant' });
      };
      const watch = () => {
        if (++quiet > 2) return release();
        frame = requestAnimationFrame(watch);
      };
      let frame = requestAnimationFrame(watch);
      const inputs = ['touchstart', 'wheel', 'keydown', 'pointerdown'] as const;
      const release = () => {
        cancelAnimationFrame(frame);
        window.removeEventListener('scroll', pin);
        for (const type of inputs) window.removeEventListener(type, release, true);
        releaseScroll = () => {};
      };
      window.addEventListener('scroll', pin, { passive: true });
      for (const type of inputs)
        window.addEventListener(type, release, { capture: true, passive: true });
      releaseScroll = release;
    };
    let swiping = false;
    let stopLoading = () => {};
    function watchLoading(snapshot: PageSnapshot | null, ticket: number) {
      const page = document.querySelector<HTMLElement>('[data-route-page][data-active="true"]');
      // A snapshot exists only once `touch` has loaded: it is what made it.
      const loaded = touch;
      if (!snapshot || !loaded || !page?.querySelector('[data-route-loading]')) return;
      loadingSnapshot = snapshot;
      let settling = false;
      const ready = () => {
        if (settling || page.querySelector('[data-route-loading]')) return;
        settling = true;
        void loaded.prepareSwipeLanding().then(() => {
          if (ticket !== revision) return;
          if (page.querySelector('[data-route-loading]')) {
            settling = false;
            return;
          }
          observer.disconnect();
          loadingSnapshot = null;
        });
      };
      const observer = new MutationObserver(ready);
      observer.observe(page, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-route-loading'],
      });
      stopLoading = () => observer.disconnect();
      ready();
    }
    const ownProfile = untrack(() => profile);
    history.replaceState(
      { ...history.state, denNavigation: { scope, position, profile: ownProfile } },
      '',
    );
    const destination = (offset: number) =>
      snapshots.get(entries.get(position + offset)?.pageKey ?? '');
    const previewDestination = (offset: number, direction: 1 | -1) => {
      const saved = destination(offset);
      if (!saved) return null;
      // Retained pages can receive data while hidden. Prepare their current layout, rather
      // than handing off from an old clone to a newer live page.
      const prepared = saved.refresh();
      return touch?.previewHistory(prepared, direction) ?? null;
    };
    const inScope = () => history.state?.denNavigation?.scope === scope;
    // Den's own swipe between pages, except where the browser has one (`browserSwipesBack`). Without it no page
    // left is ever shown again as a snapshot, so Back need not copy the page it leaves.
    let swipes = false;
    let stopSwipe = () => {};
    let mounted = true;
    // A copy is shown only by a touch swipe or a loading cover. Without touch only the cover could show one, and
    // the capture was ~33 ms of every tap at 4x CPU on den.example's Home; there the new page's own spinner shows.
    // Neither happens without touch, so there nothing for them loads. A page left before it has loaded waits for it
    // (`update`), so that page is still copied and can be swiped back to.
    const copies = !__DEN_TV__ && navigator.maxTouchPoints > 0;
    const touchReady: Promise<typeof TouchNavigation | null> = copies
      ? import('./lib/touchNavigation').then(
          (module) => {
            if (!mounted) return null;
            touch = module;
            swipes = !module.browserSwipesBack(
              navigator,
              () => matchMedia('(display-mode: standalone)').matches,
            );
            if (swipes)
              stopSwipe = module.swipeHistory(document, {
                back: {
                  canNavigate: () => inScope() && position > 0 && !!destination(-1),
                  navigate: () => {
                    swiping = true;
                    writeAddress();
                    history.back();
                  },
                  preview: () => previewDestination(-1, 1),
                },
                forward: {
                  canNavigate: () => inScope() && !!destination(1),
                  navigate: () => {
                    swiping = true;
                    writeAddress();
                    history.forward();
                  },
                  preview: () => previewDestination(1, -1),
                },
              });
            return module;
          },
          (error: unknown) => {
            console.warn('den: page swipe could not be loaded', error);
            return null;
          },
        )
      : Promise.resolve(null);
    onchange(current.route);
    const address = __DEN_TV_PACKAGED__
      ? currentAppPath
      : () => location.pathname + location.search;
    /**
     * An address the route has already moved to but the entry does not say yet: a query typed a letter at a time.
     * The route is the one truth every page reads, and it moves with each letter; the entry follows once typing
     * pauses (`ADDRESS_WAIT_MS`), because Safari refuses a page more than 100 history writes in ten seconds. It is
     * written before any other navigation leaves this entry, and when the page is left, so a new entry, Back or a
     * reload always starts from what was typed. A traversal drops it: the entry it was for is no longer current.
     */
    let unwritten: { path: string; timer: ReturnType<typeof setTimeout> } | undefined;
    const ADDRESS_WAIT_MS = 300;
    const writeAddress = () => {
      if (!unwritten) return;
      clearTimeout(unwritten.timer);
      const { path } = unwritten;
      unwritten = undefined;
      if (address() !== path) history.replaceState(history.state, '', path);
    };
    const dropAddress = () => {
      clearTimeout(unwritten?.timer);
      unwritten = undefined;
    };
    function scrollToTop() {
      window.scrollTo({
        top: 0,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }
    function updateCurrentRoute(route: Route) {
      const updated = { ...navigation.current, route };
      navigation.current = updated;
      navigation.pages.set(updated.key, updated);
      current = updated;
      pages = [...navigation.pages.values()];
      onchange(updated.route);
    }
    async function follow(path: string, push: boolean, replace = false, native = false) {
      if (push && appPath(path, location.href) === null) return;
      // A newer release is kept: the page opened next is loaded whole, onto it, rather than drawn in place
      // (`release.ts`). Not for a query growing by a letter, which opens nothing.
      if (!replace) {
        if (push) writeAddress();
        if (swapOnNavigation(push ? path : null)) return;
      }
      const nextRoute = parseRoute(path);
      const key = routeKey(nextRoute);
      // The same page at a new address: a search query that grew by a letter is not somewhere a person
      // navigated to, and giving it a history entry would bury the page they came from under the spelling
      // of what they typed. The entry is rewritten in place and the page keeps its scroll and its state.
      if (replace && key === requestedKey && routeKey(current.route) === key) {
        clearTimeout(unwritten?.timer);
        unwritten = { path, timer: setTimeout(writeAddress, ADDRESS_WAIT_MS) };
        // Only the route and, once typing pauses, the address. The page itself is the one already on screen, so
        // its scroll, its snapshot and its place in the ledger are left exactly as they are.
        updateCurrentRoute(nextRoute);
        return;
      }
      if (push) writeAddress();
      else dropAddress();
      if (!push) {
        const state = history.state?.denNavigation;
        if (state?.scope === scope && entries.get(state.position)?.routeKey === key) {
          position = state.position;
        } else {
          // Address-bar hash changes and entries from an earlier mount have no ledger entry.
          // Start a fresh segment at the actual route instead of treating it as the old Home.
          scope = crypto.randomUUID();
          position = 0;
          entries.clear();
          entries.set(position, { routeKey: key, pageKey: key });
          history.replaceState(
            { ...history.state, denNavigation: { scope, position, profile: ownProfile } },
            '',
          );
        }
      }
      if (
        key === requestedKey &&
        routeKey(current.route) === key &&
        (push || entries.get(position)?.pageKey === requestedPageKey)
      ) {
        // Search is one page at many addresses. Opening a chip or switching Movies and Series is somewhere
        // a person went, so it gets its own entry, and Back returns to the chip before it — on the same
        // page, which keeps its scroll and its state as it does while a query is typed. People is browsed the
        // same way, and so are the year Watched shows and the season a series page shows.
        if (
          key !== 'search' &&
          key !== 'people' &&
          key !== 'watchlist' &&
          !key.startsWith('title/')
        ) {
          // Choosing the page already open, from its tab or the logo, goes back to its top.
          if (push) scrollToTop();
          return;
        }
        if (push) {
          if (address() === path) {
            scrollToTop();
            return;
          }
          position++;
          for (const at of entries.keys()) if (at >= position) entries.delete(at);
          entries.set(position, { routeKey: key, pageKey: requestedPageKey });
          history.pushState({ denNavigation: { scope, position, profile: ownProfile } }, '', path);
        }
        updateCurrentRoute(nextRoute);
        return;
      }
      requestedKey = key;
      if (push || !swiping) {
        // The preview belongs to the history position where the gesture began. A competing
        // navigation invalidates it before an asynchronous finish can traverse a different entry.
        document.dispatchEvent(new Event('den:swipe-cancel'));
        swiping = false;
      }
      // Loading covers may depict a different route. Never save that cover as this page's history.
      const cover = loadingSnapshot;
      stopLoading();
      loadingSnapshot = null;
      if (!restoring) {
        navigation.save(window.scrollX, window.scrollY);
        unsaved = current.key;
      } else if (unsaved === null) {
        // The navigation before this one has already put its page on screen and is still restoring it (each `tick`
        // waits a frame): that page is left now, and is copied for a swipe back like any other. Its saved position
        // is the one it is being restored to, not wherever the window is mid-restore.
        unsaved = current.key;
      }
      restoring = true;
      if (push && address() !== path) {
        // Clear the outgoing page's custom tab name and sync document.title before updating history:
        // WKWebView (iOS Safari / Brave) snapshots document.title synchronously at pushState/replaceState time,
        // so leaving the previous title until the async page capture and mount finishes sticks the old title
        // onto the new navigation entry.
        clearTabName();
        document.title = pageTitle(nextRoute);
        const pageKey =
          key.startsWith('title/') || key.startsWith('person/') || key.startsWith('service/')
            ? crypto.randomUUID()
            : key;
        if (replace) {
          entries.set(position, { routeKey: key, pageKey });
          history.replaceState(
            { denNavigation: { scope, position, profile: ownProfile } },
            '',
            path,
          );
        } else {
          position++;
          for (const at of entries.keys()) if (at >= position) entries.delete(at);
          entries.set(position, { routeKey: key, pageKey });
          history.pushState({ denNavigation: { scope, position, profile: ownProfile } }, '', path);
        }
      }
      const visitKey = entries.get(position)?.pageKey ?? key;
      requestedPageKey = visitKey;
      const gliding = moving;
      const ticket = ++revision;
      // No animation of Den's own where the browser has just animated the page itself: its swipe back on iOS
      // (`hasUAVisualTransition`), or Den's own swipe, whose preview already moved it.
      const animate = !(
        native ||
        swiping ||
        matchMedia('(prefers-reduced-motion: reduce)').matches ||
        document.hidden
      );
      const update = async () => {
        // The page being left is measured here rather than in the tap that left it, which it held up by tens
        // of milliseconds on a phone. It is still the page on screen: no update has changed it yet, including
        // one a quicker navigation has overtaken, which is why that one measures it too before giving way.
        // A copy is for a swipe to show, or for a loading cover over a page opened. Going Back with no swipe of
        // Den's own, neither can follow, and the copy is skipped.
        const loaded = touch ?? (copies ? await touchReady : null);
        const captured = loaded && (push || swipes) ? loaded.capturePage() : null;
        if (unsaved !== null) {
          if (captured) snapshots.set(unsaved, captured);
          unsaved = null;
        }
        if (ticket !== revision) return;
        const outgoing = cover ?? captured;
        entering = animate ? visitKey : null;
        current = navigation.visit(path, visitKey);
        // Selecting a detail is a new visit; history traversal restores the saved position.
        // Top-level tabs still retain their browsing position when selected explicitly.
        if (
          push &&
          (current.route.page === 'title' ||
            current.route.page === 'person' ||
            current.route.page === 'addon')
        ) {
          navigation.save(0, 0);
        }
        navigation.prune(nearest(entries, position));
        for (const key of snapshots.keys()) if (!navigation.pages.has(key)) snapshots.delete(key);
        pages = [...navigation.pages.values()];
        onchange(current.route);
        await tick();
        if (ticket !== revision) return;
        window.scrollTo({ left: current.x, top: current.y, behavior: 'instant' });
        if (
          import.meta.env.DEN_E2E &&
          (window as Window & { __denScrollRestoreDiagnostics?: boolean })
            .__denScrollRestoreDiagnostics
        ) {
          // Preserve the landing and its limit before the diagnostic makes any layout-dependent geometry reads.
          const resulting = { x: window.scrollX, y: window.scrollY };
          const scrollRoot = document.scrollingElement ?? document.documentElement;
          const max = {
            x: Math.max(0, scrollRoot.scrollWidth - scrollRoot.clientWidth),
            y: Math.max(0, scrollRoot.scrollHeight - scrollRoot.clientHeight),
          };
          const activePage = document.querySelector<HTMLElement>(
            '[data-route-page][data-active="true"]',
          );
          const pageRect = activePage?.getBoundingClientRect();
          const target = window as Window & { __denScrollRestoreTimeline?: unknown[] };
          const timeline = (target.__denScrollRestoreTimeline ??= []);
          timeline.push({
            at: performance.now(),
            route: address(),
            requested: { x: current.x, y: current.y },
            resulting,
            max,
            routePage: activePage
              ? {
                  height: pageRect?.height ?? 0,
                  scrollHeight: activePage.scrollHeight,
                  clientHeight: activePage.clientHeight,
                }
              : null,
            rows: Array.from(activePage?.querySelectorAll<HTMLElement>('[data-row-id]') ?? []).map(
              (row) => {
                const rect = row.getBoundingClientRect();
                const style = getComputedStyle(row);
                return {
                  id: row.dataset.rowId ?? null,
                  layoutState: row.dataset.layoutState ?? null,
                  geometry: {
                    top: rect.top,
                    bottom: rect.bottom,
                    width: rect.width,
                    height: rect.height,
                  },
                  placement: {
                    placed: row.classList.contains('placed'),
                    near: row.classList.contains('near'),
                  },
                  containment: {
                    contentVisibility: style.contentVisibility,
                    contain: style.contain,
                    containIntrinsicSize: style.containIntrinsicSize,
                  },
                };
              },
            ),
          });
          if (timeline.length > 32) timeline.splice(0, timeline.length - 32);
        }
        holdScroll(current.x, current.y, gliding);
        // Flush RoutePage's nested-scroll restoration before the new snapshot is captured.
        await tick();
        if (ticket === revision) {
          watchLoading(outgoing, ticket);
          await tick();
          if (ticket !== revision) return;
          restoring = false;
          if (swiping) {
            await touch?.prepareSwipeLanding();
            if (ticket !== revision) return;
            swiping = false;
            document.dispatchEvent(new Event('den:swipe-restored'));
          }
        }
      };
      await update();
    }
    const backRequested = () => {
      writeAddress();
      if (inScope() && position > 0) history.back();
      else void follow('/', true);
    };
    // Back to the entry before this page's run of entries, in one traversal.
    const outRequested = () => {
      writeAddress();
      const here = entries.get(position)?.routeKey;
      let first = position;
      while (first > 0 && entries.get(first - 1)?.routeKey === here) first--;
      if (inScope() && first > 0) history.go(first - 1 - position);
      else void follow('/', true);
    };
    const requested = (event: Event) => {
      const { path, replace } = (event as CustomEvent<{ path: string; replace?: boolean }>).detail;
      void follow(path, true, replace);
    };
    const traversed = (event: PopStateEvent) => {
      // Back into a page another profile opened would show that page to this one; land on Home instead, in place.
      if (foreignProfileEntry(history.state, ownProfile)) history.replaceState(null, '', '/');
      void follow(
        address(),
        false,
        false,
        (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition,
      );
    };
    const clicked = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const anchor = (event.target as Element)?.closest?.('a');
      if (
        !anchor ||
        anchor.hasAttribute('download') ||
        (anchor.target && anchor.target !== '_self')
      )
        return;
      const path = appPath(anchor.href, location.href);
      if (path === null) return;
      event.preventDefault();
      void follow(path, true);
    };
    document.addEventListener('click', clicked);
    document.addEventListener('den:navigate', requested);
    document.addEventListener('den:back', backRequested);
    document.addEventListener('den:back-out', outRequested);
    window.addEventListener('popstate', traversed);
    window.addEventListener('pagehide', writeAddress);
    // The shell's bar can ask for a page before this listens (`App.svelte` holds it until now).
    document.dispatchEvent(new Event('den:routing'));
    return () => {
      mounted = false;
      writeAddress();
      window.removeEventListener('pagehide', writeAddress);
      stopLoading();
      stopSwipe();
      revision++;
      history.scrollRestoration = previous;
      document.removeEventListener('click', clicked);
      document.removeEventListener('den:navigate', requested);
      document.removeEventListener('den:back', backRequested);
      document.removeEventListener('den:back-out', outRequested);
      window.removeEventListener('popstate', traversed);
      window.removeEventListener('scroll', scrolled);
      releaseScroll();
    };
  });
</script>

{#each pages as page (page.key)}
  <RoutePage active={current.key === page.key} entering={entering === page.key}>
    <!-- One page's error stays that page's: without a boundary it reached the root and took every page down,
         including one kept out of sight. -->
    <svelte:boundary onerror={(error) => console.error('den: a page failed', error)}>
      {@render children(page.route, current.key === page.key)}
      {#snippet failed(_, reset)}
        <div class="failed" role="alert">
          <p>Something went wrong on this page.</p>
          <button onclick={reset}>Try again</button>
        </div>
      {/snippet}
    </svelte:boundary>
  </RoutePage>
{/each}

{#if loadingSnapshot && touch}
  <touch.LoadingSnapshot snapshot={loadingSnapshot} />
{/if}

<style>
  .failed {
    padding-top: 24px;
    color: var(--muted);
  }

  .failed button {
    min-height: 44px;
    padding: 8px 0;
    border: 0;
    background: none;
    color: var(--accent);
    cursor: pointer;
  }

  .failed button:focus-visible {
    outline: var(--ring-width) solid var(--focus-ring);
    outline-offset: 3px;
  }
</style>
