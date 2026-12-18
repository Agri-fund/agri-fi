import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AmlRulesService } from './aml-rules.service';
import { TransactionMonitoringService } from './transaction-monitoring.service';
import { SanctionsScreeningService } from './sanctions-screening.service';
import { RegulatoryReportingService } from './regulatory-reporting.service';
import { SanctionsReviewQueueService } from './sanctions-review-queue.service';

/**
 * Scheduled AML work (#1217). Everything here is advisory: a job that throws
 * would otherwise stop the others, so each one catches and logs. The behavioural
 * detectors, screening and filing logic all live in their services so the same
 * code runs on the schedule and from the admin endpoints.
 */
@Injectable()
export class AmlMonitoringCronService {
  private readonly logger = new Logger(AmlMonitoringCronService.name);
  private sweepInFlight = false;
  private slaScanInFlight = false;

  constructor(
    private readonly rulesService: AmlRulesService,
    private readonly monitoringService: TransactionMonitoringService,
    private readonly screeningService: SanctionsScreeningService,
    private readonly reportingService: RegulatoryReportingService,
    private readonly reviewQueueService: SanctionsReviewQueueService,
  ) {}

  /**
   * Hourly behavioural sweep over the last hour of flows. The first run on a
   * fresh database also seeds the shipped rule set, so monitoring starts
   * working without an operator having to POST the rules first.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async runHourlySweep(): Promise<void> {
    if (!this.monitoringService.isEnabled) return;
    if (this.sweepInFlight) {
      this.logger.warn(
        'Previous AML sweep is still running; skipping this tick',
      );
      return;
    }
    this.sweepInFlight = true;
    try {
      await this.rulesService.ensureDefaults();
      const result = await this.monitoringService.runSweep({
        windowStart: new Date(Date.now() - 60 * 60_000),
        windowEnd: new Date(),
        trigger: 'scheduled',
      });
      if (result.alertsRaised > 0) {
        this.logger.log(
          `AML sweep raised ${result.alertsRaised} alert(s) over ${result.flowsEvaluated} flow(s)`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Scheduled AML sweep failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
    } finally {
      this.sweepInFlight = false;
    }
  }

  /** Daily re-screen of every verified subject against the stored lists. */
  @Cron(CronExpression.EVERY_DAY_AT_2AM)
  async runDailyRescreen(): Promise<void> {
    if (!this.monitoringService.isEnabled) return;
    try {
      const summary = await this.screeningService.rescreenVerifiedUsers();
      this.logger.log(
        `AML re-screen: ${summary.screened} screened, ${summary.matches} match(es), ${summary.reviews} review(s)`,
      );
    } catch (error) {
      this.logger.error(
        `Scheduled re-screen failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }

  /**
   * Periodic SLA scan over the sanctions review queue (#1545). Open queue
   * items are compared against the configured jurisdiction/risk-tier
   * thresholds; breaches trigger escalation, operational alerts and audit
   * events. Advisory like the other jobs: failures are logged and swallowed so
   * the remaining scheduled AML work keeps running.
   */
  @Cron(CronExpression.EVERY_10_MINUTES)
  async runReviewQueueSlaScan(): Promise<void> {
    if (!this.monitoringService.isEnabled) return;
    if (this.slaScanInFlight) {
      this.logger.warn(
        'Previous sanctions review queue SLA scan is still running; skipping this tick',
      );
      return;
    }
    this.slaScanInFlight = true;
    try {
      const summary = await this.reviewQueueService.scanSlaBreaches({
        trigger: 'scheduled',
      });
      if (summary.breaches > 0) {
        this.logger.warn(
          `Sanctions review queue SLA scan: ${summary.breaches} breach(es) across ${summary.scanned} open item(s), ${summary.escalated} escalated`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Scheduled sanctions review queue SLA scan failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
    } finally {
      this.slaScanInFlight = false;
    }
  }

  /**
   * Retries filings that never got an acceptance. Only relevant when the API
   * channel is configured; the manual-portal path leaves nothing pending, so
   * this is a cheap no-op in that deployment.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async retryPendingSubmissions(): Promise<void> {
    try {
      const due = await this.reportingService.dueForRetry();
      const apiDriven = due.filter(
        (submission) => submission.channel === 'api',
      );
      if (apiDriven.length === 0) return;
      for (const submission of apiDriven) {
        try {
          await this.reportingService.retry(submission.id);
        } catch (error) {
          this.logger.warn(
            `Retry of submission ${submission.submissionNumber} failed: ${(error as Error).message}`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `Submission retry pass failed: ${(error as Error).message}`,
        (error as Error).stack,
      );
    }
  }
}
