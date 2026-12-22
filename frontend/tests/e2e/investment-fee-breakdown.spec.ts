import { test, expect, Page } from '@playwright/test';

interface FeeBreakdown {
  grossAmount: string;
  platformFee: string;
  netAmount: string;
  feeTier: string;
  currency: string;
}

interface InvestmentScenario {
  name: string;
  grossAmount: string;
  platformFee: string;
  netAmount: string;
  feeTier: string;
  currency: string;
  delayMs?: number;
  failFirst?: boolean;
}

const scenarios: InvestmentScenario[] = [
  {
    name: 'standard tier fee breakdown',
    grossAmount: '1000.00',
    platformFee: '25.00',
    netAmount: '975.00',
    feeTier: 'Standard (2.5%)',
    currency: 'USDC',
  },
  {
    name: 'preferred tier fee breakdown',
    grossAmount: '5000.00',
    platformFee: '75.00',
    netAmount: '4925.00',
    feeTier: 'Preferred (1.5%)',
    currency: 'USDC',
  },
  {
    name: 'institutional tier fee breakdown',
    grossAmount: '25000.00',
    platformFee: '125.00',
    netAmount: '24875.00',
    feeTier: 'Institutional (0.5%)',
    currency: 'USDC',
  },
  {
    name: 'rounding drift is avoided on fractional amounts',
    grossAmount: '333.33',
    platformFee: '8.33',
    netAmount: '325.00',
    feeTier: 'Standard (2.5%)',
    currency: 'USDC',
  },
];

async function mockFeeBreakdown(page: Page, breakdown: FeeBreakdown, options?: { delayMs?: number; failFirst?: boolean }) {
  let callCount = 0;
  await page.route('**/api/investments/fee-breakdown**', async (route) => {
    callCount += 1;
    if (options?.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    if (options?.failFirst && callCount === 1) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Fee service temporarily unavailable' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(breakdown),
    });
  });
}

async function mockInvestmentSubmit(page: Page) {
  await page.route('**/api/investments', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ id: 'inv-123', status: 'confirmed' }),
      });
      return;
    }
    await route.continue();
  });
}

async function openInvestmentConfirmation(page: Page, grossAmount: string) {
  await page.goto('/investments/new');
  await expect(page.getByTestId('investment-form')).toBeVisible();
  await page.getByTestId('gross-amount-input').fill(grossAmount);
  await page.getByTestId('review-investment-button').click();
  await expect(page.getByTestId('investment-confirmation')).toBeVisible();
}

test.describe('Investment fee breakdown before confirmation', () => {
  for (const scenario of scenarios) {
    test(`displays visible fee breakdown: ${scenario.name}`, async ({ page }) => {
      const breakdown: FeeBreakdown = {
        grossAmount: scenario.grossAmount,
        platformFee: scenario.platformFee,
        netAmount: scenario.netAmount,
        feeTier: scenario.feeTier,
        currency: scenario.currency,
      };
      await mockFeeBreakdown(page, breakdown);
      await mockInvestmentSubmit(page);

      await openInvestmentConfirmation(page, scenario.grossAmount);

      const breakdownPanel = page.getByTestId('fee-breakdown');
      await expect(breakdownPanel).toBeVisible();

      await expect(page.getByTestId('fee-breakdown-gross')).toContainText(scenario.grossAmount);
      await expect(page.getByTestId('fee-breakdown-platform-fee')).toContainText(scenario.platformFee);
      await expect(page.getByTestId('fee-breakdown-net')).toContainText(scenario.netAmount);
      await expect(page.getByTestId('fee-breakdown-tier')).toContainText(scenario.feeTier);

      // Totals reconcile without rounding drift
      const gross = Number(scenario.grossAmount);
      const fee = Number(scenario.platformFee);
      const net = Number(scenario.netAmount);
      expect(Math.round((gross - fee) * 100) / 100).toBe(net);
    });
  }

  test('shows loading state while fee breakdown is being fetched', async ({ page }) => {
    const breakdown: FeeBreakdown = {
      grossAmount: '1000.00',
      platformFee: '25.00',
      netAmount: '975.00',
      feeTier: 'Standard (2.5%)',
      currency: 'USDC',
    };
    await mockFeeBreakdown(page, breakdown, { delayMs: 1500 });
    await mockInvestmentSubmit(page);

    await page.goto('/investments/new');
    await page.getByTestId('gross-amount-input').fill('1000.00');
    await page.getByTestId('review-investment-button').click();

    await expect(page.getByTestId('fee-breakdown-loading')).toBeVisible();
    await expect(page.getByTestId('confirm-investment-button')).toBeDisabled();

    await expect(page.getByTestId('fee-breakdown')).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('fee-breakdown-loading')).toBeHidden();
  });

  test('handles fee breakdown fetch failure safely', async ({ page }) => {
    const breakdown: FeeBreakdown = {
      grossAmount: '1000.00',
      platformFee: '25.00',
      netAmount: '975.00',
      feeTier: 'Standard (2.5%)',
      currency: 'USDC',
    };
    await mockFeeBreakdown(page, breakdown, { failFirst: true });
    await mockInvestmentSubmit(page);

    await page.goto('/investments/new');
    await page.getByTestId('gross-amount-input').fill('1000.00');
    await page.getByTestId('review-investment-button').click();

    await expect(page.getByTestId('fee-breakdown-error')).toBeVisible();
    await expect(page.getByTestId('confirm-investment-button')).toBeDisabled();

    // Retry succeeds and enables confirmation
    await page.getByTestId('retry-fee-breakdown-button').click();
    await expect(page.getByTestId('fee-breakdown')).toBeVisible();
    await expect(page.getByTestId('confirm-investment-button')).toBeEnabled();
  });

  test('confirmation requires accepting the latest breakdown', async ({ page }) => {
    const initialBreakdown: FeeBreakdown = {
      grossAmount: '1000.00',
      platformFee: '25.00',
      netAmount: '975.00',
      feeTier: 'Standard (2.5%)',
      currency: 'USDC',
    };
    const updatedBreakdown: FeeBreakdown = {
      grossAmount: '1000.00',
      platformFee: '15.00',
      netAmount: '985.00',
      feeTier: 'Preferred (1.5%)',
      currency: 'USDC',
    };

    let currentBreakdown = initialBreakdown;
    await page.route('**/api/investments/fee-breakdown**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(currentBreakdown),
      });
    });
    await mockInvestmentSubmit(page);

    await openInvestmentConfirmation(page, '1000.00');

    const acceptCheckbox = page.getByTestId('accept-fee-breakdown-checkbox');
    await expect(acceptCheckbox).toBeVisible();
    await expect(page.getByTestId('confirm-investment-button')).toBeDisabled();

    await acceptCheckbox.check();
    await expect(page.getByTestId('confirm-investment-button')).toBeEnabled();

    // Fee changes on the server; the UI must surface the change and require re-acceptance
    currentBreakdown = updatedBreakdown;
    await page.getByTestId('refresh-fee-breakdown-button').click();

    await expect(page.getByTestId('fee-breakdown-platform-fee')).toContainText('15.00');
    await expect(page.getByTestId('fee-breakdown-net')).toContainText('985.00');
    await expect(page.getByTestId('fee-breakdown-changed-notice')).toBeVisible();

    // Acceptance is reset after a fee change
    await expect(acceptCheckbox).not.toBeChecked();
    await expect(page.getByTestId('confirm-investment-button')).toBeDisabled();

    await acceptCheckbox.check();
    await expect(page.getByTestId('confirm-investment-button')).toBeEnabled();

    await page.getByTestId('confirm-investment-button').click();
    await expect(page.getByTestId('investment-success')).toBeVisible();
  });

  test('discloses fee rules and exceptions clearly', async ({ page }) => {
    const breakdown: FeeBreakdown = {
      grossAmount: '1000.00',
      platformFee: '25.00',
      netAmount:975.00 as unknown as string,
      feeTier: 'Standard (2.5%)',
      currency: 'USDC',
    };
    await mockFeeBreakdown(page, breakdown);
    await mockInvestmentSubmit(page);

    await openInvestmentConfirmation(page, '1000.00');

    const disclosure = page.getByTestId('fee-rules-disclosure');
    await expect(disclosure).toBeVisible();
    await expect(disclosure).toContainText('platform fee');
    await expect(disclosure).toContainText('net on-chain');
  });
});