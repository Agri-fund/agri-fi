import { expect, test, type Page } from '@playwright/test';

async function dismissNextDevErrors(page: Page) {
  const hideErrors = page.getByRole('button', { name: 'Hide Errors' });
  if (await hideErrors.isVisible()) {
    await hideErrors.evaluate((button) => {
      const root = button.getRootNode();
      if (root instanceof ShadowRoot) root.host.remove();
    });
  }
}

test.describe('visual regression baselines', () => {
  test('transparency page renders seeded API data', async ({ page }) => {
    await page.route('**/api/trade-deals*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{
          id: 'visual-deal-1',
          commodity: 'Cocoa',
          totalValue: 10000,
          totalInvested: 2500,
          status: 'open',
          sorobanCampaignContractId: null,
          stellarAssetTxId: null,
          tokenSymbol: 'COCOA',
          createdAt: '2026-01-01T00:00:00.000Z',
        }]),
      });
    });
    await page.goto('/en/transparency');
    await expect(page.getByRole('heading', { name: 'Blockchain Transparency' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Cocoa' })).toBeVisible();
    await page.locator('main').screenshot({ path: 'visual-test-results/transparency-seeded.png' });
  });

  test('help center desktop', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/en/help');
    await expect(page.getByRole('heading', { name: 'Help Center' })).toBeVisible();
    await dismissNextDevErrors(page);
    await expect(page.locator('main')).toHaveScreenshot('help-center-desktop.png');
  });

  test('help center mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/en/help');
    await expect(page.getByRole('heading', { name: 'Help Center' })).toBeVisible();
    await dismissNextDevErrors(page);
    await expect(page.locator('main')).toHaveScreenshot('help-center-mobile.png');
  });

  test('login page desktop', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/en/login');
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await dismissNextDevErrors(page);
    await expect(page.locator('div.min-h-screen.flex').first()).toHaveScreenshot(
      'login-desktop.png',
    );
  });

  test('login page mobile', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/en/login');
    await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
    await dismissNextDevErrors(page);
    await expect(page.locator('div.min-h-screen.flex').first()).toHaveScreenshot(
      'login-mobile.png',
    );
  });

  test('progressive deal image keeps layout stable on a slow network', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route('**/api/trade-deals*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'slow-image-deal',
            commodity: 'Cocoa',
            quantity: 100,
            quantity_unit: 'kg',
            total_value: 10000,
            total_invested: 2500,
            token_count: 1000,
            tokens_remaining: 750,
            token_symbol: 'COCOA',
            status: 'open',
            delivery_date: '2026-12-31T00:00:00.000Z',
            created_at: '2026-01-01T00:00:00.000Z',
            cover_image_url: 'https://images.example.com/slow-cocoa.jpg',
          },
        ]),
      });
    });

    let releaseImage = () => {};
    const imageGate = new Promise<void>((resolve) => {
      releaseImage = resolve;
    });
    await page.route('**/_next/image**', async (route) => {
      await imageGate;
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#86efac"/></svg>',
      });
    });

    await page.goto('/en/marketplace', { waitUntil: 'domcontentloaded' });
    const imageWrapper = page.locator('[data-testid="progressive-image"]').first();
    await expect(imageWrapper).toBeVisible();
    const before = await imageWrapper.boundingBox();
    expect(before).not.toBeNull();
    await expect(page.locator('[data-testid="progressive-image-placeholder"]').first()).toBeVisible();

    releaseImage();
    await expect(page.locator('[data-testid="progressive-image"] img').first()).toBeVisible();
    const after = await imageWrapper.boundingBox();
    expect(after?.height).toBe(before?.height);
    expect(after?.width).toBe(before?.width);
    await imageWrapper.screenshot({ path: 'visual-test-results/progressive-image-slow.png' });
  });

  test('progressive image shows an accessible retry when the asset is missing', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.route('**/api/trade-deals*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 'missing-image-deal',
            commodity: 'Coffee',
            quantity: 50,
            quantity_unit: 'kg',
            total_value: 5000,
            total_invested: 1000,
            token_count: 500,
            tokens_remaining: 400,
            token_symbol: 'COFFEE',
            status: 'open',
            delivery_date: '2026-12-31T00:00:00.000Z',
            created_at: '2026-01-01T00:00:00.000Z',
            cover_image_url: 'https://images.example.com/missing-coffee.jpg',
          },
        ]),
      });
    });
    await page.route('**/_next/image**', (route) => route.abort());

    await page.goto('/en/marketplace', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('img', { name: 'Coffee cover photo' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' }).first()).toBeVisible();
    await page.locator('[data-testid="progressive-image"]').first().screenshot({
      path: 'visual-test-results/progressive-image-missing.png',
    });
  });
});
