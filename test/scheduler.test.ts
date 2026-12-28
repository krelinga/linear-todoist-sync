import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMetrics } from '../src/metrics.js';
import type { LinearPort } from '../src/clients/linear.js';
import type { TodoistPort } from '../src/clients/todoist.js';

const runPollCycle = vi.fn().mockResolvedValue(undefined);
const runDigestJob = vi.fn().mockResolvedValue('success');

vi.mock('../src/reconcile/poll.js', () => ({
  runPollCycle: (...args: unknown[]) => runPollCycle(...args),
}));
vi.mock('../src/digest/digest.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runDigestJob: (...args: unknown[]) => runDigestJob(...args),
}));

// Imported after the mocks above so scheduler.ts picks up the mocked modules.
const { startScheduler } = await import('../src/scheduler.js');

/** The scheduler only forwards this; it never looks inside (colors design §5). */
const COLORS = {
  stateColors: new Map([['in progress', 'blue' as const]]),
  defaultStateColor: 'charcoal' as const,
};

function fakePorts() {
  return {
    linear: {} as LinearPort,
    todoist: {} as TodoistPort,
    metrics: createMetrics(),
  };
}

describe('startScheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
    runPollCycle.mockReset().mockResolvedValue(undefined);
    runDigestJob.mockReset().mockResolvedValue('success');
  });

  it('runs an immediate poll on startup rather than waiting for the first interval', async () => {
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.waitFor(() => expect(runPollCycle).toHaveBeenCalledTimes(1));
    } finally {
      scheduler.stop();
    }
  });

  it('polls again after the configured interval elapses', async () => {
    vi.useFakeTimers();
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(runPollCycle).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.stop();
    }
  });

  it('does not run the digest immediately if the configured time has not yet passed today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T05:00:00.000Z'));
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 3600,
        digestTime: '07:00',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runDigestJob).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
    }
  });

  it('runs the digest immediately on startup if the configured time already passed today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T08:00:00.000Z'));
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 3600,
        digestTime: '07:00',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runDigestJob).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
    }
  });

  it('does not run the digest twice on the same local day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T07:00:00.000Z'));
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 100_000,
        digestTime: '07:00',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runDigestJob).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000 * 60 * 5); // 5 hours later, still the same UTC day
      expect(runDigestJob).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
    }
  });

  it('runs the digest again once the local date rolls over', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T23:59:30.000Z'));
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 100_000,
        digestTime: '00:00',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      const firstRunCount = runDigestJob.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000); // crosses midnight UTC
      expect(runDigestJob.mock.calls.length).toBeGreaterThan(firstRunCount);
    } finally {
      scheduler.stop();
    }
  });

  it('shares one lock between poll and digest so they never run concurrently', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-10T07:00:00.000Z'));
    const order: string[] = [];
    runPollCycle.mockImplementation(async () => {
      order.push('poll-start');
      await Promise.resolve();
      order.push('poll-end');
    });
    runDigestJob.mockImplementation(async () => {
      order.push('digest-start');
      await Promise.resolve();
      order.push('digest-end');
      return 'success';
    });
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '07:00',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      // Whichever ran first must have fully finished before the other started.
      expect(order).toEqual(['poll-start', 'poll-end', 'digest-start', 'digest-end']);
    } finally {
      scheduler.stop();
    }
  });

  it('labels a requested poll as webhook-triggered', async () => {
    vi.useFakeTimers();
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenLastCalledWith(
        expect.objectContaining({ trigger: 'scheduled' }),
      );
      scheduler.requestPoll();
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenLastCalledWith(
        expect.objectContaining({ trigger: 'webhook' }),
      );
    } finally {
      scheduler.stop();
    }
  });

  // Otherwise a scheduled poll would fire seconds after a webhook already reconciled the same
  // state, spending a full cycle to discover there is nothing to do.
  it('pushes the fallback timer out when a webhook triggers a poll', async () => {
    vi.useFakeTimers();
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(50_000); // 10s short of the scheduled poll
      scheduler.requestPoll();
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenCalledTimes(2);

      // The original fallback would have fired here; it should have been re-armed instead.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(runPollCycle).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(50_000);
      expect(runPollCycle).toHaveBeenCalledTimes(3);
    } finally {
      scheduler.stop();
    }
  });

  it('stops both timers so no further calls happen after stop()', async () => {
    vi.useFakeTimers();
    const { linear, todoist, metrics } = fakePorts();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear,
      todoist,
      metrics,
    });
    await vi.advanceTimersByTimeAsync(0);
    scheduler.stop();
    const callsAtStop = runPollCycle.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runPollCycle.mock.calls.length).toBe(callsAtStop);
  });
});

describe('startScheduler - colour config pass-through', () => {
  it('forwards the state colours to every poll cycle it starts', async () => {
    // The one piece of wiring nothing else covers: config -> scheduler -> runPollCycle. Tests
    // are outside tsconfig's `include`, so a dropped field here would not fail typecheck, and
    // the symptom in production would be no colouring at all rather than an error.
    vi.useFakeTimers();
    const scheduler = startScheduler({
      config: {
        pollIntervalSeconds: 60,
        digestTime: '23:59',
        digestTimezone: 'UTC',
        colors: COLORS,
      },
      linear: {} as LinearPort,
      todoist: {} as TodoistPort,
      metrics: createMetrics(),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenLastCalledWith(expect.objectContaining({ colors: COLORS }));

      // And on the webhook-triggered path, which builds its own deps object.
      scheduler.requestPoll();
      await vi.advanceTimersByTimeAsync(0);
      expect(runPollCycle).toHaveBeenLastCalledWith(
        expect.objectContaining({ colors: COLORS, trigger: 'webhook' }),
      );
    } finally {
      scheduler.stop();
      vi.useRealTimers();
    }
  });
});

describe('startScheduler - digest retry', () => {
  const MINUTE = 60_000;

  function startAt(now: string, digestTime: string) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    return startScheduler({
      config: { pollIntervalSeconds: 100_000, digestTime, digestTimezone: 'UTC', colors: COLORS },
      ...fakePorts(),
    });
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runDigestJob.mockReset().mockResolvedValue('success');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries a failed digest after 10 minutes, then stops once it succeeds', async () => {
    runDigestJob.mockResolvedValueOnce('failed');
    const scheduler = startAt('2026-08-10T07:00:00.000Z', '07:00');
    try {
      await vi.advanceTimersByTimeAsync(9 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.stop();
    }
  });

  it('gives up after 12 retries, and starts afresh the next day', async () => {
    runDigestJob.mockResolvedValue('failed');
    const scheduler = startAt('2026-08-10T07:00:00.000Z', '07:00');
    try {
      await vi.advanceTimersByTimeAsync(23 * 60 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(13);
      await vi.advanceTimersByTimeAsync(75 * MINUTE); // 07:15 the next day
      expect(runDigestJob).toHaveBeenCalledTimes(15);
      // Retries share one day's progress; the next day must not inherit it.
      const progress = runDigestJob.mock.calls.map((call) => call[1]);
      expect(new Set(progress.slice(0, 13)).size).toBe(1);
      expect(progress[13]).not.toBe(progress[0]);
    } finally {
      scheduler.stop();
    }
  });

  it('does not retry a run that would repeat a comment', async () => {
    runDigestJob.mockResolvedValue('failed-unsafe-to-rerun');
    const scheduler = startAt('2026-08-10T07:00:00.000Z', '07:00');
    try {
      await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(1);
    } finally {
      scheduler.stop();
    }
  });

  it('still retries when the digest time is close enough to midnight to cross it', async () => {
    runDigestJob.mockResolvedValueOnce('failed');
    const scheduler = startAt('2026-08-10T23:55:00.000Z', '23:55');
    try {
      await vi.advanceTimersByTimeAsync(11 * MINUTE);
      expect(runDigestJob).toHaveBeenCalledTimes(2);
    } finally {
      scheduler.stop();
    }
  });
});
