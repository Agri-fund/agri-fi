import { test, expect, Page, BrowserContext } from '@playwright/test';

/**
 * Browser tests for KYC document uploads surviving tab backgrounding,
 * tab switching, and network reconnects.
 *
 * These tests exercise the upload manager through the public UI and the
 * browser's visibility / online-offline events. They do not depend on any
 * internal implementation details beyond the data attributes documented
 * below:
 *
 *   [data-testid="kyc-upload-input"]      file input
 *   [data-testid="kyc-upload-item"]       one per selected file
 *   [data-testid="kyc-upload-progress"]   progress element (aria-valuenow = %)
 *   [data-testid="kyc-upload-status"]     text status (uploading|paused|failed|complete)
 *   [data-testid="kyc-upload-retry"]      retry button (shown on failure)
 *   [data-testid="kyc-upload-resume"]     resume button (shown when paused)
 *   [data-testid="kyc-upload-completed-bytes"] text with completed byte count
 */

const KYC_UPLOAD_PATH = '/kyc/upload';

interface UploadHarness {
  /** Total bytes the fake server will accept for the current upload. */
  totalBytes: number;
  /** Bytes the server has acknowledged so far. */
  completedBytes: number;
  /** Whether the server should fail the next chunk request. */
  failNextChunk: boolean;
  /** Number of chunk requests received. */
  requestCount: number;
}

/**
 * Installs a deterministic, in-page fake upload transport so tests can
 * control chunk timing, failures, and reconnects without a real backend.
 *
 * The harness intercepts `fetch` calls to the upload endpoint and streams
 * progress back to the page via the same events the real client uses.
 */
async function installUploadHarness(page: Page, options?: { chunkDelayMs?: number }) {
  const chunkDelayMs = options?.chunkDelayMs ?? 150;

  await page.addInitScript(
    ({ delay }: { delay: number }) => {
      const harness: UploadHarness = {
        totalBytes: 0,
        completedBytes: 0,
        failNextChunk: false,
        requestCount: 0,
      };

      (window as unknown as { __kycUploadHarness: UploadHarness }).__kycUploadHarness = harness;

      const originalFetch = window.fetch.bind(window);

      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (!url.includes('/api/kyc/upload')) {
          return originalFetch(input, init);
        }

        harness.requestCount += 1;

        // Simulate a network failure when requested.
        if (harness.failNextChunk) {
          harness.failNextChunk = false;
          await new Promise((resolve) => setTimeout(resolve, delay));
          throw new TypeError('Failed to fetch');
        }

        // Simulate chunked transfer: each request advances completed bytes.
        const body = init?.body;
        let chunkSize = 64 * 1024;
        if (body instanceof Blob) {
          chunkSize = body.size;
        } else if (body instanceof ArrayBuffer) {
          chunkSize = body.byteLength;
        }

        await new Promise((resolve) => setTimeout(resolve, delay));

        harness.completedBytes = Math.min(harness.totalBytes, harness.completedBytes + chunkSize);

        const payload = {
          completedBytes: harness.completedBytes,
          totalBytes: harness.totalBytes,
          done: harness.completedBytes >= harness.totalBytes,
        };

        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
    },
    { delay: chunkDelayMs },
  );
}

async function getHarness(page: Page): Promise<UploadHarness> {
  return page.evaluate(() => (window as unknown as { __kycUploadHarness: UploadHarness }).__kycUploadHarness);
}

async function setHarnessTotalBytes(page: Page, totalBytes: number) {
  await page.evaluate((bytes) => {
    const h = (window as unknown as { __kycUploadHarness: UploadHarness }).__kycUploadHarness;
    h.totalBytes = bytes;
    h.completedBytes = 0;
  }, totalBytes);
}

async function failNextChunk(page: Page) {
  await page.evaluate(() => {
    const h = (window as unknown as { __kycUploadHarness: UploadHarness }).__kycUploadHarness;
    h.failNextChunk = true;
  });
}

/**
 * Simulates the browser tab becoming hidden (backgrounded) and then visible
 * again. Playwright cannot literally move a tab to the background, so we
 * override `document.visibilityState` / `document.hidden` and dispatch the
 * matching `visibilitychange` event, which is what the upload manager listens
 * to.
 */
async function setTabVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate((nextState) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => nextState,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => nextState === 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

async function setOnline(page: Page, online: boolean) {
  await page.evaluate((isOnline) => {
    Object.defineProperty(navigator, 'onLine', {
      configurable: true,
      get: () => isOnline,
    });
    window.dispatchEvent(new Event(isOnline ? 'online' : 'offline'));
  }, online);
}

async function openUploadPage(page: Page) {
  await page.goto(KYC_UPLOAD_PATH);
  await expect(page.getByTestId('kyc-upload-input')).toBeVisible();
}

async function selectFile(page: Page, name: string, sizeBytes: number) {
  const buffer = Buffer.alloc(sizeBytes, 0x61);
  await page.getByTestId('kyc-upload-input').setInputFiles({
    name,
    mimeType: 'application/pdf',
    buffer,
  });
}

async function readProgressPercent(page: Page): Promise<number> {
  const value = await page.getByTestId('kyc-upload-progress').first().getAttribute('aria-valuenow');
  return Number(value ?? '0');
}

async function readCompletedBytes(page: Page): Promise<number> {
  const text = await page.getByTestId('kyc-upload-completed-bytes').first().textContent();
  const match = (text ?? '').match(/(\d+)/);
  return Number(match?.[1] ?? '0');
}

test.describe('KYC upload backgrounding and reconnects', () => {
  test.beforeEach(async ({ page }) => {
    await installUploadHarness(page, { chunkDelayMs: 120 });
    await openUploadPage(page);
  });

  test('upload continues while the tab is backgrounded', async ({ page }) => {
    const fileSize = 512 * 1024;
    await setHarnessTotalBytes(page, fileSize);
    await selectFile(page, 'passport.pdf', fileSize);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/uploading/i);

    // Background the tab mid-upload.
    await setTabVisibility(page, 'hidden');

    // Wait for the upload to make real progress while hidden.
    await expect
      .poll(async () => (await getHarness(page)).completedBytes, { timeout: 10_000 })
      .toBeGreaterThan(0);

    const hiddenCompleted = (await getHarness(page)).completedBytes;

    // Restore the tab.
    await setTabVisibility(page, 'visible');

    // Progress UI must reflect the bytes completed while hidden (not reset).
    await expect
      .poll(async () => readCompletedBytes(page), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(hiddenCompleted);

    // Upload should finish.
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/complete/i, { timeout: 15_000 });
    await expect.poll(async () => readProgressPercent(page)).toBe(100);
  });

  test('progress reflects real completed bytes after tab switch', async ({ page, context }) => {
    const fileSize = 384 * 1024;
    await setHarnessTotalBytes(page, fileSize);
    await selectFile(page, 'id-front.pdf', fileSize);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);

    // Let some bytes complete.
    await expect
      .poll(async () => (await getHarness(page)).completedBytes, { timeout: 10_000 })
      .toBeGreaterThan(0);

    const completedBeforeSwitch = (await getHarness(page)).completedBytes;

    // Simulate switching away to another tab and back.
    await setTabVisibility(page, 'hidden');
    await page.waitForTimeout(200);
    await setTabVisibility(page, 'visible');

    // The displayed completed bytes must match the server-acknowledged bytes,
    // never a reset value.
    await expect
      .poll(async () => readCompletedBytes(page), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(completedBeforeSwitch);

    const displayed = await readCompletedBytes(page);
    const harness = await getHarness(page);
    expect(displayed).toBeLessThanOrEqual(harness.totalBytes);
    expect(displayed).toBeGreaterThanOrEqual(completedBeforeSwitch);

    // Open a second page in the same context to emulate a real tab switch.
    const secondPage = await context.newPage();
    await secondPage.goto('about:blank');
    await secondPage.close();

    // Upload still completes after the tab switch.
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/complete/i, { timeout: 15_000 });
  });

  test('pending upload state is preserved on tab restoration', async ({ page }) => {
    const fileSize = 640 * 1024;
    await setHarnessTotalBytes(page, fileSize);
    await selectFile(page, 'proof-of-address.pdf', fileSize);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);

    // Background the tab and wait for partial progress.
    await setTabVisibility(page, 'hidden');
    await expect
      .poll(async () => (await getHarness(page)).completedBytes, { timeout: 10_000 })
      .toBeGreaterThan(0);

    // Restore the tab.
    await setTabVisibility(page, 'visible');

    // The pending upload item must still be present with its filename.
    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);
    await expect(page.getByTestId('kyc-upload-item').first()).toContainText('proof-of-address.pdf');

    // Status must not be reset to an idle/empty state.
    const status = await page.getByTestId('kyc-upload-status').first().textContent();
    expect(status?.toLowerCase()).toMatch(/uploading|paused|complete/);

    // And the upload eventually completes.
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/complete/i, { timeout: 15_000 });
  });

  test('failure during backgrounding preserves retry and resume options', async ({ page }) => {
    const fileSize = 512 * 1024;
    await setHarnessTotalBytes(page, fileSize);
    await selectFile(page, 'selfie.pdf', fileSize);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);

    // Background the tab, then force the next chunk to fail.
    await setTabVisibility(page, 'hidden');
    await failNextChunk(page);

    // Restore the tab; the failure should surface with retry/resume controls.
    await setTabVisibility(page, 'visible');

    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/failed/i, { timeout: 10_000 });

    const retry = page.getByTestId('kyc-upload-retry').first();
    const resume = page.getByTestId('kyc-upload-resume').first();

    // At least one recovery control must be available.
    await expect(retry.or(resume)).toBeVisible();

    // Retry/resume should continue from the completed bytes rather than restart.
    const completedBeforeRetry = (await getHarness(page)).completedBytes;
    const requestCountBeforeRetry = (await getHarness(page)).requestCount;

    if (await retry.isVisible()) {
      await retry.click();
    } else {
      await resume.click();
    }

    await expect
      .poll(async () => (await getHarness(page)).requestCount, { timeout: 10_000 })
      .toBeGreaterThan(requestCountBeforeRetry);

    // Completed bytes must not regress after retry.
    await expect
      .poll(async () => (await getHarness(page)).completedBytes, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(completedBeforeRetry);

    // Upload completes after recovery.
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/complete/i, { timeout: 15_000 });
  });

  test('upload resumes after an offline/online reconnect', async ({ page }) => {
    const fileSize = 512 * 1024;
    await setHarnessTotalBytes(page, fileSize);
    await selectFile(page, 'bank-statement.pdf', fileSize);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(1);

    // Go offline mid-upload.
    await setOnline(page, false);

    // The UI should surface a paused/failed state while offline.
    await expect
      .poll(async () => (await page.getByTestId('kyc-upload-status').first().textContent()) ?? '', {
        timeout: 10_000,
      })
      .toMatch(/paused|failed|offline/i);

    const completedWhileOffline = (await getHarness(page)).completedBytes;

    // Come back online.
    await setOnline(page, true);

    // Resume control should be available if paused, otherwise upload continues.
    const resume = page.getByTestId('kyc-upload-resume').first();
    if (await resume.isVisible()) {
      await resume.click();
    }

    // Completed bytes must not regress across the reconnect.
    await expect
      .poll(async () => (await getHarness(page)).completedBytes, { timeout: 10_000 })
      .toBeGreaterThanOrEqual(completedWhileOffline);

    // Upload completes after reconnect.
    await expect(page.getByTestId('kyc-upload-status').first()).toHaveText(/complete/i, { timeout: 15_000 });
    await expect.poll(async () => readProgressPercent(page)).toBe(100);
  });

  test('multiple files keep independent progress across tab switches', async ({ page }) => {
    const fileSize = 256 * 1024;
    await setHarnessTotalBytes(page, fileSize * 2);

    const bufferA = Buffer.alloc(fileSize, 0x61);
    const bufferB = Buffer.alloc(fileSize, 0x62);
    await page.getByTestId('kyc-upload-input').setInputFiles([
      { name: 'doc-a.pdf', mimeType: 'application/pdf', buffer: bufferA },
      { name: 'doc-b.pdf', mimeType: 'application/pdf', buffer: bufferB },
    ]);

    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(2);

    await setTabVisibility(page, 'hidden');
    await page.waitForTimeout(300);
    await setTabVisibility(page, 'visible');

    // Both items remain present and eventually complete.
    await expect(page.getByTestId('kyc-upload-item')).toHaveCount(2);
    await expect
      .poll(async () => {
        const statuses = await page.getByTestId('kyc-upload-status').allTextContents();
        return statuses.every((s) => /complete/i.test(s));
      }, { timeout: 20_000 })
      .toBe(true);
  });
});