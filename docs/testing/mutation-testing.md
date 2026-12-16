# Mutation Testing for Investment & Payout Ledger Logic

Coverage shows code ran; mutation testing shows tests would *fail* if the logic were wrong.
Config: [`backend/stryker.conf.json`](../../backend/stryker.conf.json). Workflow: `.github/workflows/mutation-testing.yml`.

## Targets

| Concern | Files |
| --- | --- |
| Balance / payout splits | `escrow/payout-split.ts`, `escrow/escrow.service.ts`, `escrow/milestone-partial-release.service.ts` |
| Rounding / fees | `investments/fee-calculator.service.ts`, `escrow/payout-split.ts` |
| Refunds / failures | `escrow/failed-payments.service.ts`, `investments/investments.service.ts` |
| Idempotency | `queue/idempotency.service.ts` |

## Running

```bash
cd backend
npm i --no-save @stryker-mutator/core @stryker-mutator/jest-runner @stryker-mutator/typescript-checker
npx stryker run                                   # full scoped suite
npx stryker run --mutate src/escrow/payout-split.ts   # single file
```

## CI

The workflow runs on PRs touching the target directories (and manually). It uploads
`backend/reports/mutation/` (HTML + JSON) and the raw log as the `mutation-report` artifact
(30 days), and records total runtime in the job summary. The build breaks below a score of 50.

## Surviving mutants

Every surviving mutant in a changed file must be either killed by a new/updated test or
justified in the PR description (equivalent mutant, e.g. log-only change). Do not raise
`break` thresholds or exclude mutants to silence them without reviewer sign-off.

## Baseline

Thresholds: high 80, low 60, break 50. **Baseline score: not yet recorded** — the first
`workflow_dispatch` run on `main` should be recorded here (date, score, runtime) and the
`break` threshold raised to baseline − 5.

| Date | Score | Runtime | Notes |
| --- | --- | --- | --- |
| _pending first CI run_ | – | – | – |
