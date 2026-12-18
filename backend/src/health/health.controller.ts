import { Controller, Get, Optional, UseGuards } from '@nestjs/common';
import {
  HealthCheckService,
  HealthCheck,
  TypeOrmHealthIndicator,
  MemoryHealthIndicator,
  DiskHealthIndicator,
} from '@nestjs/terminus';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { SkipThrottle } from '@nestjs/throttler';
import { RabbitmqHealthIndicator } from './rabbitmq.health-indicator';
import { StellarHealthIndicator } from './stellar.health-indicator';
import { RedisHealthIndicator } from './redis.health-indicator';
import { DocumentScanHealthIndicator } from './document-scan.health-indicator';
import { MetricsIpGuard } from '../metrics/metrics-ip.guard';
import { SorobanService } from '../soroban/soroban.service';

@ApiTags('health')
@Controller({ path: 'health', version: '1' })
@SkipThrottle() // Health check is called by Kubernetes liveness/readiness probes — exempt from rate limiting
export class HealthController {
  constructor(
    private health: HealthCheckService,
    private db: TypeOrmHealthIndicator,
    private rabbitmq: RabbitmqHealthIndicator,
    private stellar: StellarHealthIndicator,
    private redis: RedisHealthIndicator,
    private documentScan: DocumentScanHealthIndicator,
    private memory: MemoryHealthIndicator,
    private disk: DiskHealthIndicator,
    private config: ConfigService,
    @Optional() private soroban?: SorobanService,
  ) {}

  private getDeploymentMetadata() {
    const normalize = (value: unknown, maxLength = 256): string | null => {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > maxLength) return null;
      return /^[A-Za-z0-9._:/+-]+$/.test(trimmed) ? trimmed : null;
    };

    return {
      imageDigest: normalize(this.config.get('DEPLOYMENT_IMAGE_DIGEST')),
      commitSha: normalize(this.config.get('DEPLOYMENT_COMMIT_SHA'), 64),
      releaseId: normalize(this.config.get('DEPLOYMENT_RELEASE_ID')),
    };
  }

  private addDeploymentMetadata<T>(result: T): T & { deployment: ReturnType<HealthController['getDeploymentMetadata']> } {
    if (Array.isArray(result)) {
      return result as T & { deployment: ReturnType<HealthController['getDeploymentMetadata']> };
    }
    return { ...(result as object), deployment: this.getDeploymentMetadata() } as T & {
      deployment: ReturnType<HealthController['getDeploymentMetadata']>;
    };
  }

  private getDiskThresholdPercent(): number {
    const configured = Number(
      this.config.get('HEALTH_DISK_THRESHOLD_PERCENT', '90'),
    );
    return Number.isFinite(configured)
      ? Math.min(100, Math.max(1, configured))
      : 90;
  }

  @Get('live')
  @ApiOperation({
    summary: 'Liveness probe',
    description:
      'Returns 200 as long as the Node.js process is running. Performs no ' +
      'dependency checks, so a downstream outage never causes Kubernetes to ' +
      'restart the pod.',
  })
  @ApiResponse({ status: 200, description: 'Process is alive' })
  checkLive() {
    return { status: 'ok', deployment: this.getDeploymentMetadata() };
  }

  @Get('blockchain')
  @ApiOperation({
    summary: 'On-chain contract pause status',
    description:
      'Reports pause state for configured Soroban campaign contracts.',
  })
  async checkBlockchain() {
    if (!this.soroban) {
      return this.addDeploymentMetadata({
        status: 'unknown',
        blockchain: { contracts: [] },
      });
    }

    const configured = String(
      this.config.get('SOROBAN_MONITORED_CONTRACT_IDS', ''),
    )
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const contracts = await Promise.all(
      configured.map((contractId) =>
        this.soroban!.getContractPauseStatus(contractId),
      ),
    );
    const paused = contracts.filter((contract) => contract.paused).length;
    return this.addDeploymentMetadata({
      status: paused > 0 ? 'paused' : 'ok',
      blockchain: { paused, contracts },
    });
  }

  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Readiness probe',
    description:
      'Checks PostgreSQL, Redis and RabbitMQ. Returns 503 if any dependency ' +
      'is down so Kubernetes stops routing traffic to the pod.',
  })
  @ApiResponse({ status: 200, description: 'All dependencies healthy' })
  @ApiResponse({ status: 503, description: 'One or more dependencies unavailable' })
  async checkReady() {
    const result = await this.health.check([
      () => this.db.pingCheck('database'),
      () => this.redis.isHealthy('redis'),
      () => this.rabbitmq.isHealthy('rabbitmq'),
    ]);
    return this.addDeploymentMetadata(result);
  }

  @Get()
  @HealthCheck()
  @ApiOperation({
    summary: 'Health check for database, queue, and system resources',
    description:
      'Legacy combined health check kept for backward compatibility. ' +
      'Kubernetes probes should use /health/live and /health/ready instead.',
  })
  @ApiResponse({ status: 200, description: 'All services healthy' })
  @ApiResponse({ status: 503, description: 'Service unavailable' })
  async check() {
    const result = await this.health.check([
      () => this.db.pingCheck('database'),
      // Checks the live ClientProxy connection used by QueueService so that
      // a broker outage is reflected immediately rather than on the next
      // publish attempt.
      () => this.rabbitmq.isHealthy('rabbitmq'),
      () => this.memory.checkHeap('memory_heap', 150 * 1024 * 1024),
      () => this.memory.checkRSS('memory_rss', 150 * 1024 * 1024),
      () =>
        this.disk.checkStorage('disk', {
          path: '/',
          thresholdPercent: this.getDiskThresholdPercent(),
        }),
    ]);
    return this.addDeploymentMetadata(result);
  }

  @Get('stellar')
  @HealthCheck()
  @ApiOperation({
    summary: 'Stellar Horizon failover health check',
    description:
      'Returns the active Horizon node, its latency, and status of all fallback nodes. ' +
      'Does not perform active health checks; uses cached status from recent operations. ' +
      'Returns 200 if at least one node is healthy, 503 if all nodes are down.',
  })
  @ApiResponse({
    status: 200,
    description: 'At least one Horizon node is healthy',
    schema: {
      example: {
        status: 'ok',
        stellar: {
          status: 'up',
          details: {
            activeNode: {
              url: 'https://horizon.stellar.org',
              latencyMs: 145,
            },
            nodes: [
              {
                url: 'https://horizon.stellar.org',
                healthy: true,
                latencyMs: 145,
                checkedAt: '2024-01-15T10:30:00.000Z',
              },
              {
                url: 'https://horizon-testnet.stellar.org',
                healthy: true,
                latencyMs: 892,
                checkedAt: '2024-01-15T10:29:55.000Z',
              },
            ],
            allNodesHealthy: true,
            anyNodeHealthy: true,
          },
        },
      },
    },
  })
  @ApiResponse({
    status: 503,
    description: 'All Horizon nodes are unreachable',
  })
  async checkStellar() {
    const result = await this.health.check([() => this.stellar.isHealthy('stellar')]);
    return this.addDeploymentMetadata(result);
  }

  @Get('stellar/check')
  @HealthCheck()
  @ApiOperation({
    summary: 'Active Stellar Horizon health check',
    description:
      'Performs live health checks against all Horizon nodes by connecting to each. ' +
      'More expensive than GET /health/stellar but provides current status. ' +
      'Should not be called frequently (use for debugging or on-demand checks).',
  })
  @ApiResponse({
    status: 200,
    description: 'At least one Horizon node is healthy',
  })
  @ApiResponse({
    status: 503,
    description: 'All Horizon nodes are unreachable',
  })
  async checkStellarActive() {
    const result = await this.health.check([() => this.stellar.checkAllNodes('stellar')]);
    return this.addDeploymentMetadata(result);
  }

  @Get('detail')
  @UseGuards(MetricsIpGuard)
  @HealthCheck()
  @ApiOperation({
    summary: 'Detailed health check for all dependencies',
    description:
      'Returns per-dependency status for Postgres, RabbitMQ, Redis, Stellar Horizon, ' +
      'the ClamAV document scanner (documents.scan_available) and system resources. ' +
      'A scanner outage is reported as degraded mode: document uploads fail closed, ' +
      'while liveness/readiness (/health) keeps the backend up. Requires authentication ' +
      'via IP allowlist (same as /metrics). Does not expose internal topology details ' +
      'to the public.',
  })
  @ApiResponse({
    status: 200,
    description: 'All dependencies healthy',
  })
  @ApiResponse({
    status: 503,
    description: 'One or more dependencies unhealthy',
  })
  async checkDetail() {
    const result = await this.health.check([
      () => this.db.pingCheck('database'),
      () => this.rabbitmq.isHealthy('rabbitmq'),
      () => this.redis.isHealthy('redis'),
      () => this.stellar.isHealthy('stellar'),
      () => this.documentScan.isHealthy('documents'),
      () => this.memory.checkHeap('memory_heap', 150 * 1024 * 1024),
      () => this.memory.checkRSS('memory_rss', 150 * 1024 * 1024),
      () =>
        this.disk.checkStorage('disk', {
          path: '/',
          thresholdPercent: this.getDiskThresholdPercent(),
        }),
    ]);
    return this.addDeploymentMetadata(result);
  }
}
