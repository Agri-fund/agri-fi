#!/usr/bin/env node

const baseUrl = (process.env.SYNTHETIC_BASE_URL || 'http://localhost:3001').replace(/\/$/, '');
const journeys = [
  ['signup', process.env.SYNTHETIC_SIGNUP_URL || '/v1/health'],
  ['investment', process.env.SYNTHETIC_INVESTMENT_URL || '/v1/health/ready'],
  ['payout', process.env.SYNTHETIC_PAYOUT_URL || '/v1/health/ready'],
  ['document_upload', process.env.SYNTHETIC_DOCUMENT_URL || '/v1/health'],
];

async function run() {
  let failed = false;
  for (const [name, path] of journeys) {
    const started = Date.now();
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        signal: AbortSignal.timeout(10_000),
      });
      const durationMs = Date.now() - started;
      if (!response.ok) {
        failed = true;
        console.error(`FAIL ${name}: HTTP ${response.status} in ${durationMs}ms`);
      } else {
        console.log(`PASS ${name}: HTTP ${response.status} in ${durationMs}ms`);
      }
    } catch (error) {
      failed = true;
      console.error(`FAIL ${name}: ${error.message}`);
    }
  }
  if (failed) process.exit(1);
}

run();
