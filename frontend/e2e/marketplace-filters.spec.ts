import { test, expect } from '@playwright/test';

test.describe('Marketplace filters and deep links', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/en/marketplace');
  });

  test('applies filters from URL parameters on initial load', async ({ page }) => {
    await page.goto('/en/marketplace?commodity=cocoa&sortBy=highest_roi');
    
    // Verify the cocoa filter is selected
    const cocoaButton = page.getByRole('button', { name: /cocoa/i });
    await expect(cocoaButton).toHaveClass(/bg-emerald-50/);
    
    // Verify the sort option is selected
    const sortSelect = page.locator('select').filter({ has: page.getByText(/Highest ROI/) });
    await expect(sortSelect).toHaveValue('highest_roi');
  });

  test('preserves filters when navigating back and forward', async ({ page }) => {
    // Apply a filter
    await page.getByRole('button', { name: /wheat/i }).click();
    await page.waitForURL('**/marketplace?commodity=wheat**');
    
    // Navigate to a deal detail
    const firstDeal = page.locator('[role="link"]').first();
    const dealUrl = await firstDeal.getAttribute('href');
    await firstDeal.click();
    await page.waitForURL(`**${dealUrl}**`);
    
    // Go back
    await page.goBack();
    await page.waitForURL('**/marketplace?commodity=wheat**');
    
    // Verify filter is still applied
    const wheatButton = page.getByRole('button', { name: /wheat/i });
    await expect(wheatButton).toHaveClass(/bg-emerald-50/);
  });

  test('combines multiple filter types in URL', async ({ page }) => {
    await page.goto('/en/marketplace?commodity=coffee,cocoa&duration=3-6+months&status=open&sortBy=closing_soon');
    
    // Verify all filters are applied
    const coffeeButton = page.getByRole('button', { name: /coffee/i });
    const cocoaButton = page.getByRole('button', { name: /cocoa/i });
    await expect(coffeeButton).toHaveClass(/bg-emerald-50/);
    await expect(cocoaButton).toHaveClass(/bg-emerald-50/);
    
    // Verify duration filter
    const durationRadio = page.locator('input[type="radio"]').filter({ 
      has: page.getByText(/3-6 months/) 
    });
    await expect(durationRadio).toBeChecked();
  });

  test('ignores invalid filter parameters safely', async ({ page }) => {
    await page.goto('/en/marketplace?commodity=invalid,cocoa&duration=bad-duration&sortBy=invalid_sort&riskRating=BadRating');
    
    // Page should load without error
    await expect(page.locator('h1')).toContainText('Marketplace');
    
    // Only valid commodity should be selected
    const cocoaButton = page.getByRole('button', { name: /cocoa/i });
    await expect(cocoaButton).toHaveClass(/bg-emerald-50/);
    
    // Invalid params should not appear in the URL
    const url = page.url();
    expect(url).not.toContain('invalid');
    expect(url).not.toContain('bad-duration');
    expect(url).not.toContain('invalid_sort');
    expect(url).not.toContain('BadRating');
  });

  test('shares filtered marketplace via URL', async ({ context, page }) => {
    // User 1: Set up filters
    await page.goto('/en/marketplace');
    await page.getByRole('button', { name: /maize/i }).click();
    await page.locator('select').nth(1).selectOption('Medium'); // Risk rating
    
    // Get the filtered URL
    const filteredUrl = page.url();
    
    // User 2: Open same filtered URL in a new tab
    const page2 = await context.newPage();
    await page2.goto(filteredUrl);
    
    // Verify filters are applied without user action
    const maizeButton = page2.getByRole('button', { name: /maize/i });
    await expect(maizeButton).toHaveClass(/bg-emerald-50/);
  });

  test('updates URL when filters are changed via UI', async ({ page }) => {
    await page.goto('/en/marketplace');
    
    // Click a commodity filter
    await page.getByRole('button', { name: /soybean/i }).click();
    await page.waitForURL('**/marketplace?commodity=soybean**');
    
    // Change sort order
    const sortSelect = page.locator('select').nth(2); // Last select is sort
    await sortSelect.selectOption('highest_roi');
    await page.waitForURL('**sortBy=highest_roi**');
    
    // Verify URL contains both filters
    expect(page.url()).toContain('commodity=soybean');
    expect(page.url()).toContain('sortBy=highest_roi');
  });

  test('handles URL-encoded special characters in search', async ({ page }) => {
    await page.goto('/en/marketplace?q=test%20search');
    
    // Verify search input is populated
    const searchInput = page.locator('input[placeholder="Search deals..."]');
    await expect(searchInput).toHaveValue('test search');
  });

  test('clears filters and URL when reset button is clicked', async ({ page }) => {
    await page.goto('/en/marketplace?commodity=cocoa&status=open');
    
    // Click reset button
    await page.getByRole('button', { name: /reset/i }).click();
    
    // URL should be clean (no query params)
    await page.waitForURL('**/marketplace$', { timeout: 2000 });
    expect(page.url()).not.toContain('?');
    expect(page.url()).not.toContain('commodity');
    expect(page.url()).not.toContain('status');
  });
});
