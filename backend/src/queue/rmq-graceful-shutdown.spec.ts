import {
  DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
  RmqChannelLike,
  RmqGracefulShutdownCoordinator,
  RmqMessageLike,
  resolveShutdownDrainTimeoutMs,
  sleepWithAbort,
} from './rmq-graceful-shutdown';

function createMockChannel(events: string[] = []): RmqChannelLike & {
  ack: jest.Mock;
  nack: jest.Mock;
  cancel: jest.Mock;
  prefetch: jest.Mock;
} {
  return {
    ack: jest.fn((msg: any) => {
      events.push(`ack:${msg?.fields?.deliveryTag ?? 'unknown'}`);
    }),
    nack: jest.fn((msg: any, _allUpTo?: boolean, requeue?: boolean) => {
      events.push(
        `nack:${msg?.fields?.deliveryTag ?? 'unknown'}:requeue=${Boolean(requeue)}`,
      );
    }),
    cancel: jest.fn(async (consumerTag: string) => {
      events.push(`cancel:${consumerTag}`);
    }),
    prefetch: jest.fn(async (count: number) => {
      events.push(`prefetch:${count}`);
    }),
  };
}

function createMessage(
  deliveryTag: number,
  consumerTag = 'ctag-worker-1',
  redelivered = false,
): RmqMessageLike {
  return {
    fields: { deliveryTag, consumerTag, redelivered },
    properties: { correlationId: `corr-${deliveryTag}` },
  };
}

describe('RmqGracefulShutdownCoordinator (#1490)', () => {
  describe('resolveShutdownDrainTimeoutMs', () => {
    it('returns default when unset or invalid', () => {
      expect(resolveShutdownDrainTimeoutMs(undefined)).toBe(
        DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
      );
      expect(resolveShutdownDrainTimeoutMs('')).toBe(
        DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
      );
      expect(resolveShutdownDrainTimeoutMs('-5')).toBe(
        DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
      );
      expect(resolveShutdownDrainTimeoutMs('not-a-number')).toBe(
        DEFAULT_WORKER_SHUTDOWN_DRAIN_MS,
      );
    });

    it('parses valid bounded drain durations', () => {
      expect(resolveShutdownDrainTimeoutMs('5000')).toBe(5000);
      expect(resolveShutdownDrainTimeoutMs(250)).toBe(250);
      expect(resolveShutdownDrainTimeoutMs('0')).toBe(0);
    });
  });

  it('stops consumption before draining active deliveries and acks completed work', async () => {
    const events: string[] = [];
    const channel = createMockChannel(events);
    const coordinator = new RmqGracefulShutdownCoordinator('TestWorker', 2000);

    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });

    const msg = createMessage(1, 'ctag-alpha');
    coordinator.trackDelivery(channel, msg, 'deal.publish', async (handle) => {
      events.push('job-started:1');
      await jobGate;
      events.push('job-finished:1');
      handle.ack();
    });

    // Initiate shutdown while delivery #1 is still active
    const shutdownPromise = coordinator.beginShutdown('SIGTERM');

    // Allow cancel() microtask to run before releasing the job
    await Promise.resolve();
    await Promise.resolve();

    expect(channel.cancel).toHaveBeenCalledWith('ctag-alpha');
    expect(coordinator.getState()).toBe('draining');

    // Finish the in-flight delivery within the bounded drain window
    releaseJob();
    const report = await shutdownPromise;

    expect(report.timedOut).toBe(false);
    expect(report.cancelledConsumers).toBe(1);
    expect(report.completedCount).toBe(1);
    expect(report.handedOffCount).toBe(0);
    expect(coordinator.getState()).toBe('stopped');

    // Verify strict ordering: consumer cancelled BEFORE job finished & acked
    const cancelIdx = events.indexOf('cancel:ctag-alpha');
    const finishIdx = events.indexOf('job-finished:1');
    const ackIdx = events.indexOf('ack:1');
    expect(cancelIdx).toBeGreaterThan(-1);
    expect(cancelIdx).toBeLessThan(finishIdx);
    expect(finishIdx).toBeLessThan(ackIdx);
  });

  it('immediately nacks with requeue=true for messages arriving after shutdown begins', async () => {
    const channel = createMockChannel();
    const coordinator = new RmqGracefulShutdownCoordinator('TestWorker', 500);

    await coordinator.beginShutdown('SIGTERM');

    const lateMsg = createMessage(2, 'ctag-late');
    const handler = jest.fn();
    const tracked = coordinator.trackDelivery(
      channel,
      lateMsg,
      'investment.fund',
      handler,
    );

    expect(tracked).toBeNull();
    expect(handler).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(lateMsg, false, true);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it('aborts and hands off long-running jobs when bounded drain period expires without double-settling', async () => {
    const channel = createMockChannel();
    const coordinator = new RmqGracefulShutdownCoordinator('TestWorker', 60);

    let observedAborted = false;
    let resolveStuckJob!: () => void;
    const stuckGate = new Promise<void>((resolve) => {
      resolveStuckJob = resolve;
    });

    const msg = createMessage(3, 'ctag-slow');
    const deliveryPromise = coordinator.trackDelivery(
      channel,
      msg,
      'investment.fund',
      async (handle) => {
        handle.signal.addEventListener('abort', () => {
          observedAborted = true;
        });
        await stuckGate;
        // Late attempt to ack after timeout handoff must be ignored (at-most-once)
        handle.ack();
      },
    );

    const report = await coordinator.beginShutdown('SIGTERM');

    expect(report.timedOut).toBe(true);
    expect(report.handedOffCount).toBe(1);
    expect(report.completedCount).toBe(0);
    expect(observedAborted).toBe(true);
    expect(channel.nack).toHaveBeenCalledTimes(1);
    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);

    // Even if the long-running job eventually resolves after handoff, it must NOT double-ack
    resolveStuckJob();
    await deliveryPromise;

    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledTimes(1);
  });

  it('requeues safely if an unhandled error escapes before settlement', async () => {
    const channel = createMockChannel();
    const coordinator = new RmqGracefulShutdownCoordinator('TestWorker', 500);
    const onError = jest.fn();

    const msg = createMessage(4, 'ctag-err');
    await coordinator.trackDelivery(
      channel,
      msg,
      'deal.delivered',
      async () => {
        throw new Error('Unexpected transient DB disconnect');
      },
      { onError },
    );

    expect(onError).toHaveBeenCalledTimes(1);
    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
    expect(channel.ack).not.toHaveBeenCalled();
  });

  it('interrupts retry backoff immediately via sleepWithAbort when shutdown aborts', async () => {
    const controller = new AbortController();
    const startedAt = Date.now();

    const waitPromise = sleepWithAbort(10_000, controller.signal);
    setTimeout(() => controller.abort(), 20);

    const completed = await waitPromise;
    const elapsed = Date.now() - startedAt;

    expect(completed).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });

  describe('deployment restart and retry behavior', () => {
    it('hands off in-flight delivery during rolling restart so replacement worker retries and acks cleanly', async () => {
      // Simulated broker queue preserving redelivery semantics across pod restarts
      const brokerQueue: Array<{
        payload: { investmentId: string };
        deliveryTag: number;
        redelivered: boolean;
      }> = [
        {
          payload: { investmentId: 'inv-99' },
          deliveryTag: 10,
          redelivered: false,
        },
      ];

      const processedBy: string[] = [];

      // ── Worker 1 (old deployment pod receiving SIGTERM mid-flight) ────────
      const worker1Channel: RmqChannelLike = {
        ack: jest.fn(),
        nack: jest.fn((msg: any, _allUpTo?: boolean, requeue?: boolean) => {
          if (requeue) {
            brokerQueue.push({
              payload: msg.payload,
              deliveryTag: msg.fields.deliveryTag + 1,
              redelivered: true,
            });
          }
        }),
        cancel: jest.fn(async () => undefined),
      };

      const worker1 = new RmqGracefulShutdownCoordinator('WorkerPod1', 50);
      const firstDelivery = brokerQueue.shift()!;
      const msg1: RmqMessageLike = {
        fields: {
          deliveryTag: firstDelivery.deliveryTag,
          consumerTag: 'pod-1-ctag',
          redelivered: firstDelivery.redelivered,
        },
        payload: firstDelivery.payload,
      };

      worker1.trackDelivery(
        worker1Channel,
        msg1,
        'investment.fund',
        async (handle) => {
          // Simulate long-running retry loop interrupted by pod termination
          const finishedWait = await sleepWithAbort(5000, handle.signal);
          if (!finishedWait) {
            handle.nack(true);
            return;
          }
          processedBy.push('pod-1');
          handle.ack();
        },
      );

      const report1 = await worker1.beginShutdown('SIGTERM');
      expect(report1.cancelledConsumers).toBe(1);
      expect(report1.timedOut).toBe(true);
      expect(report1.handedOffCount).toBe(1);
      expect(brokerQueue).toHaveLength(1);
      expect(brokerQueue[0].redelivered).toBe(true);

      // ── Worker 2 (new deployment pod picks up redelivered message) ────────
      const worker2Channel = createMockChannel();
      const worker2 = new RmqGracefulShutdownCoordinator('WorkerPod2', 2000);
      const redelivery = brokerQueue.shift()!;
      const msg2: RmqMessageLike = {
        fields: {
          deliveryTag: redelivery.deliveryTag,
          consumerTag: 'pod-2-ctag',
          redelivered: redelivery.redelivered,
        },
        payload: redelivery.payload,
      };

      await worker2.trackDelivery(
        worker2Channel,
        msg2,
        'investment.fund',
        async (handle) => {
          expect(msg2.fields?.redelivered).toBe(true);
          processedBy.push('pod-2');
          handle.ack();
        },
      );

      expect(processedBy).toEqual(['pod-2']);
      expect(worker2Channel.ack).toHaveBeenCalledWith(msg2);
      expect(brokerQueue).toHaveLength(0);
    });
  });
});
