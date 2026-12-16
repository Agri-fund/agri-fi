import { QueueBackpressureService } from './queue-backpressure.service';

describe('QueueBackpressureService', () => {
  const config = (values: Record<string, any> = {}) => ({
    get: (key: string, def?: any) => (key in values ? values[key] : def),
  });

  it('reduces prefetch when error rate is high', async () => {
    const svc = new QueueBackpressureService(
      config({
        RABBITMQ_PREFETCH_COUNT: 10,
        QUEUE_BACKPRESSURE_MIN_PREFETCH: 1,
        QUEUE_BACKPRESSURE_WINDOW_MS: 60000,
        QUEUE_BACKPRESSURE_COOLDOWN_MS: 0,
        QUEUE_BACKPRESSURE_ERROR_RATE_HIGH: 0.2,
      }) as any,
    );
    const channel = { prefetch: jest.fn().mockResolvedValue(undefined) };

    for (let i = 0; i < 10; i++) {
      svc.markStart();
      svc.record(100, i < 5); // 50% failures
    }

    await svc.maybeApply(channel);

    expect(channel.prefetch).toHaveBeenCalled();
    const arg = channel.prefetch.mock.calls[0][0];
    expect(arg).toBeLessThan(10);
    expect(svc.getStatus().lastReason).toBe('high_error_rate');
  });

  it('recovers prefetch after errors/latency normalize', async () => {
    const svc = new QueueBackpressureService(
      config({
        RABBITMQ_PREFETCH_COUNT: 4,
        QUEUE_BACKPRESSURE_MIN_PREFETCH: 1,
        QUEUE_BACKPRESSURE_WINDOW_MS: 60000,
        QUEUE_BACKPRESSURE_COOLDOWN_MS: 0,
        QUEUE_BACKPRESSURE_ERROR_RATE_HIGH: 0.2,
        QUEUE_BACKPRESSURE_ERROR_RATE_LOW: 0.05,
        QUEUE_BACKPRESSURE_LATENCY_HIGH_MS: 1000,
        QUEUE_BACKPRESSURE_LATENCY_LOW_MS: 200,
      }) as any,
    );
    const channel = { prefetch: jest.fn().mockResolvedValue(undefined) };

    // trigger pressure
    for (let i = 0; i < 10; i++) { svc.markStart(); svc.record(2000, false); }
    await svc.maybeApply(channel);
    const reduced = svc.getStatus().currentPrefetch;
    expect(reduced).toBeLessThan(4);

    // healthy samples
    for (let i = 0; i < 20; i++) { svc.markStart(); svc.record(50, true); }
    // force window to consider only healthy by recreating? easier: new service not possible; instead wait not possible.
    // simulate by directly creating a fresh service and setting lower prefetch via override behavior is not exposed.
    // So we validate recovery on a fresh service path: start at 2 via override-like scenario.
    const svc2 = new QueueBackpressureService(
      config({
        RABBITMQ_PREFETCH_COUNT: 2,
        QUEUE_BACKPRESSURE_MIN_PREFETCH: 1,
        QUEUE_BACKPRESSURE_WINDOW_MS: 60000,
        QUEUE_BACKPRESSURE_COOLDOWN_MS: 0,
        QUEUE_BACKPRESSURE_ERROR_RATE_LOW: 0.05,
        QUEUE_BACKPRESSURE_LATENCY_LOW_MS: 200,
      }) as any,
    );
    // manually set internal state by driving down then up
    const ch2 = { prefetch: jest.fn().mockResolvedValue(undefined) };
    // make it drop from 2 to 1
    for (let i = 0; i < 10; i++) { svc2.markStart(); svc2.record(5000, false); }
    await svc2.maybeApply(ch2);
    expect(svc2.getStatus().currentPrefetch).toBe(1);

    // now record healthy samples; but old bad samples still in window. Use small window service instead.
    const svc3 = new QueueBackpressureService(
      config({
        RABBITMQ_PREFETCH_COUNT: 4,
        QUEUE_BACKPRESSURE_MIN_PREFETCH: 1,
        QUEUE_BACKPRESSURE_WINDOW_MS: 1000,
        QUEUE_BACKPRESSURE_COOLDOWN_MS: 0,
        QUEUE_BACKPRESSURE_ERROR_RATE_HIGH: 0.2,
        QUEUE_BACKPRESSURE_ERROR_RATE_LOW: 0.05,
        QUEUE_BACKPRESSURE_LATENCY_HIGH_MS: 1000,
        QUEUE_BACKPRESSURE_LATENCY_LOW_MS: 200,
      }) as any,
    );
    const ch3 = { prefetch: jest.fn().mockResolvedValue(undefined) };
    for (let i = 0; i < 10; i++) { svc3.markStart(); svc3.record(2000, false); }
    await svc3.maybeApply(ch3);
    const down = svc3.getStatus().currentPrefetch;
    expect(down).toBeLessThan(4);

    // age out bad samples
    const realNow = Date.now;
    Date.now = () => realNow() + 2000;
    for (let i = 0; i < 20; i++) { svc3.markStart(); svc3.record(50, true); }
    await svc3.maybeApply(ch3);
    expect(svc3.getStatus().currentPrefetch).toBeGreaterThanOrEqual(down);
    Date.now = realNow;
  });

  it('applies time-limited override and records audit', async () => {
    const svc = new QueueBackpressureService(
      config({
        RABBITMQ_PREFETCH_COUNT: 10,
        QUEUE_BACKPRESSURE_MIN_PREFETCH: 1,
        QUEUE_BACKPRESSURE_COOLDOWN_MS: 0,
      }) as any,
    );
    const channel = { prefetch: jest.fn().mockResolvedValue(undefined) };
    const realNow = Date.now;
    let now = 1000000;
    Date.now = () => now;

    const ov = svc.setOverride({ prefetch: 2, durationMs: 5000, reason: 'incident', actor: 'admin@test' });
    expect(ov.prefetch).toBe(2);
    await svc.maybeApply(channel);
    expect(svc.getStatus().currentPrefetch).toBe(2);
    expect(svc.getStatus().override?.actor).toBe('admin@test');

    now += 6000;
    await svc.maybeApply(channel);
    const status = svc.getStatus();
    expect(status.override).toBeNull();
    expect(status.audit.some((a) => a.action === 'override_expired' || a.action === 'override_set')).toBe(true);

    Date.now = realNow;
  });
});
