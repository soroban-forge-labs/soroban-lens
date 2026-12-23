import { expect, test } from '@playwright/test';

const SAC = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

test('filters fixture events by contract and topic', async ({ page }) => {
  await page.goto('/?live=false');
  await expect(page.locator('tbody tr[data-event-id]')).toHaveCount(50);

  await page.getByLabel('Contract ID').fill(SAC);
  await expect(page.getByText('36 events for this contract', { exact: true })).toBeVisible();

  const topic = (await page.locator('.topic-chip').first().innerText()).trim();
  await page.getByLabel('Topic').fill(topic);
  await expect(page.locator('.result-meta [aria-live="polite"]')).toContainText(
    `for this contract with topic "${topic}"`,
  );
  await expect(page.getByLabel('Topic')).toHaveValue(topic);
});

test('expands an event to show its decoded details', async ({ page }) => {
  await page.goto('/?live=false');

  const row = page.locator('tbody tr[data-event-id]').first();
  await row.getByRole('button', { name: 'Expand event details' }).click();

  await expect(row).toHaveClass(/is-expanded/);
  await expect(page.locator('tr[data-detail-for]')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Topics', exact: true })).toBeVisible();
  await expect(page.getByText('Raw XDR', { exact: true })).toBeVisible();
});

test('loads the next fixture page', async ({ page }) => {
  await page.goto('/?live=false');
  await expect(page.locator('tbody tr[data-event-id]')).toHaveCount(50);

  await page.getByRole('button', { name: 'Load 50 more' }).click();

  await expect(page.locator('tbody tr[data-event-id]')).toHaveCount(60);
  await expect(page.getByRole('button', { name: 'Load 50 more' })).toHaveCount(0);
});

test('shows the empty state when no fixture events match', async ({ page }) => {
  const query = new URLSearchParams({
    contract: SAC,
    topic: 'e2e-topic-not-in-fixture',
    live: 'false',
  });
  await page.goto(`/?${query}`);

  await expect(
    page.getByText('This contract is indexed, but no events match these filters.', { exact: true }),
  ).toBeVisible();
});

test('shows the API error instead of presenting an empty result as success', async ({ page }) => {
  await page.route(
    (url) => url.origin === 'http://localhost:8080' && url.pathname.endsWith('/events'),
    (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          error: { code: 'unavailable', message: 'Simulated API outage' },
        }),
      }),
  );
  await page.goto('/?live=false');

  await expect(page.getByRole('alert')).toContainText('Simulated API outage');
  await expect(
    page.getByText('The events request failed (see the message above), so these results are not a real answer.', {
      exact: true,
    }),
  ).toBeVisible();
});
