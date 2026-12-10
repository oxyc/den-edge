import { expect, test } from '@playwright/test';
import { E2E_ORIGIN } from './base-url.mjs';

// A directional press measures the controls it can move between. Retained route pages are hidden, not removed, and
// hold most of a TV's controls; a press must not read layout for them, and must measure each live control once.

const ROWS = 12;
const COLUMNS = 30;
const RETAINED_PAGES = 2;
const RETAINED_ROWS = 20;

async function build(page) {
  await page.goto(`${E2E_ORIGIN}/test/spatial-navigation.html`);
  await page.evaluate(
    ({ rows, columns, retained, retainedRows }) => {
      const grid = (name, count, hidden) =>
        `<div data-route-page ${hidden ? 'hidden inert' : ''} data-active="${!hidden}" style="position:relative;height:${count * 40}px">` +
        Array.from({ length: count }, (_, row) =>
          Array.from(
            { length: columns },
            (_, column) =>
              `<a href="/${name}/${row}/${column}" aria-label="${name} ${row}-${column}" ` +
              `style="position:absolute;display:block;width:60px;height:30px;top:${row * 40}px;left:${column * 70}px"></a>`,
          ).join(''),
        ).join('') +
        `</div>`;
      document.body.style.margin = '0';
      document.body.innerHTML =
        grid('home', rows, false) +
        Array.from({ length: retained }, (_, index) =>
          grid(`kept${index}`, retainedRows, true),
        ).join('');
    },
    { rows: ROWS, columns: COLUMNS, retained: RETAINED_PAGES, retainedRows: RETAINED_ROWS },
  );
}

test('a press reads layout once for each live control and never for a retained page', async ({
  page,
}) => {
  await build(page);
  const result = await page.evaluate(
    ({ rows, columns }) => {
      const from = document.querySelector('[aria-label="home 3-5"]');
      from.focus();
      const reads = { rects: 0, styles: 0, inRetained: 0 };
      const inRetained = (node) => !!node?.closest?.('[hidden]');
      const nativeRect = Element.prototype.getBoundingClientRect;
      const nativeStyle = window.getComputedStyle;
      Element.prototype.getBoundingClientRect = function () {
        reads.rects++;
        if (inRetained(this)) reads.inRetained++;
        return nativeRect.call(this);
      };
      window.getComputedStyle = function (node, ...rest) {
        reads.styles++;
        if (inRetained(node)) reads.inRetained++;
        return nativeStyle.call(this, node, ...rest);
      };
      let moved;
      try {
        moved = window.moveFocus('right', undefined, 'auto');
      } finally {
        Element.prototype.getBoundingClientRect = nativeRect;
        window.getComputedStyle = nativeStyle;
      }
      return {
        moved,
        focus: document.activeElement.getAttribute('aria-label'),
        live: rows * columns,
        ...reads,
      };
    },
    { rows: ROWS, columns: COLUMNS },
  );

  expect(result.moved).toBe(true);
  expect(result.focus).toBe('home 3-6');
  expect(result.inRetained, 'layout reads on controls of hidden retained pages').toBe(0);
  // One rectangle per live control (shared by the visibility test and by scoring), and one style per live control
  // plus the few ancestors above them.
  expect(result.rects).toBeLessThanOrEqual(result.live + 2);
  expect(result.styles).toBeLessThanOrEqual(result.live + 5);
});
