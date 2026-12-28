import { Lock } from './lock.js';
import { runPollCycle, type PollTrigger } from './reconcile/poll.js';
import type { PlanConfig } from './reconcile/plan.js';
import {
  newDigestProgress,
  runDigestJob,
  type DigestOutcome,
  type DigestProgress,
} from './digest/digest.js';
import { errorFields } from './errors.js';
import { logger } from './logger.js';
import type { LinearPort } from './clients/linear.js';
import type { TodoistPort } from './clients/todoist.js';
import type { Metrics } from './metrics.js';

export type SchedulerConfig = {
  pollIntervalSeconds: number;
  digestTime: string;
  digestTimezone: string;
  /** State-to-colour mapping, passed straight through to each poll cycle. */
  colors: PlanConfig;
};

export type SchedulerDeps = {
  config: SchedulerConfig;
  linear: LinearPort;
  todoist: TodoistPort;
  metrics: Metrics;
};

/** How often to check whether it's time for today's digest - independent of the poll interval. */
const DIGEST_CHECK_INTERVAL_MS = 60_000;

/**
 * A failed digest is tried again on this cadence rather than waiting for tomorrow (§7). The
 * per-request backoff in retry.ts gives up after about 15 seconds, so without this an upstream
 * outage lasting a minute at digest time costs a whole day. Bounded at two hours so a failure
 * that is not transient stops logging errors and is left to the digest metrics.
 */
const DIGEST_RETRY_INTERVAL_MS = 10 * 60_000;
const DIGEST_MAX_RETRIES = 12;

/**
 * Starts the two internal schedules (§3): a poll loop on `pollIntervalSeconds`, and a once-daily
 * digest check. Both run through the same Lock so they never overlap (§5.3) - whichever is
 * scheduled to start simply waits for the other to finish. Both also run once immediately on
 * startup rather than waiting for the first interval to elapse: a fresh start should backfill
 * right away (§2.3), and a digest time that's already passed today shouldn't wait until tomorrow.
 */
export type Scheduler = {
  stop: () => void;
  /**
   * Runs a reconciliation cycle now, labelled as webhook-triggered. Callers are expected to
   * have coalesced already (see webhook/nudge.ts) - this does no debouncing of its own.
   */
  requestPoll: () => void;
};

export function startScheduler(deps: SchedulerDeps): Scheduler {
  const lock = new Lock();
  let lastDigestLocalDate: string | null = null;
  // Held as a time rather than derived from the date, so a digest scheduled late in the evening
  // can still be retried after midnight.
  let digestRetry: { atMs: number; retry: number; progress: DigestProgress } | null = null;
  let pollTimer: NodeJS.Timeout | null = null;

  const armPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
    }
    pollTimer = setTimeout(() => runPoll('scheduled'), deps.config.pollIntervalSeconds * 1000);
  };

  const runPoll = (trigger: PollTrigger): void => {
    // Re-armed from now rather than on a fixed interval, so a webhook-triggered cycle pushes the
    // fallback out instead of leaving a scheduled poll to fire seconds later over state that was
    // just reconciled.
    armPollTimer();
    lock
      .run(() =>
        runPollCycle({
          linear: deps.linear,
          todoist: deps.todoist,
          metrics: deps.metrics,
          colors: deps.config.colors,
          trigger,
        }),
      )
      .catch((err: unknown) => {
        // runPollCycle catches its own failures, so reaching here means a bug in the cycle's own
        // bookkeeping rather than an API failure - worth distinguishing from 'Poll cycle failed'.
        logger.error('Unhandled poll cycle error', { trigger, ...errorFields(err) });
      });
  };

  const scheduleDigestRetry = (
    outcome: DigestOutcome,
    date: string,
    retry: number,
    progress: DigestProgress,
  ): void => {
    // The date check covers a run that finished after the next day's digest had already been
    // queued behind it: that one supersedes any retry of this one.
    if (outcome === 'success' || date !== lastDigestLocalDate) {
      return;
    }
    const fields = { digestLocalDate: date, retriesUsed: retry, maxRetries: DIGEST_MAX_RETRIES };
    if (outcome === 'failed-unsafe-to-rerun') {
      logger.warn('Digest will not be retried today: a rerun could repeat a comment', fields);
      return;
    }
    if (retry >= DIGEST_MAX_RETRIES) {
      logger.error('Digest retries exhausted; next attempt is the next scheduled digest', fields);
      return;
    }
    digestRetry = { atMs: Date.now() + DIGEST_RETRY_INTERVAL_MS, retry: retry + 1, progress };
    logger.warn('Digest failed; will retry', {
      ...fields,
      retryInSeconds: DIGEST_RETRY_INTERVAL_MS / 1000,
    });
  };

  const checkDigest = (): void => {
    const { date, time } = currentLocalDateTime(deps.config.digestTimezone);
    if (date !== lastDigestLocalDate && time >= deps.config.digestTime) {
      lastDigestLocalDate = date;
      runDigest(date, 0, newDigestProgress());
    } else if (
      lastDigestLocalDate !== null &&
      digestRetry !== null &&
      Date.now() >= digestRetry.atMs
    ) {
      runDigest(lastDigestLocalDate, digestRetry.retry, digestRetry.progress);
    }
  };

  const runDigest = (date: string, retry: number, progress: DigestProgress): void => {
    digestRetry = null;
    lock
      .run(() =>
        runDigestJob(
          { linear: deps.linear, todoist: deps.todoist, metrics: deps.metrics },
          progress,
        ),
      )
      .then((outcome) => scheduleDigestRetry(outcome, date, retry, progress))
      .catch((err: unknown) => {
        logger.error('Unhandled digest job error', {
          digestLocalDate: date,
          digestTimezone: deps.config.digestTimezone,
          ...errorFields(err),
        });
      });
  };

  runPoll('scheduled');
  checkDigest();

  const digestTimer = setInterval(checkDigest, DIGEST_CHECK_INTERVAL_MS);

  return {
    stop: () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      clearInterval(digestTimer);
    },
    requestPoll: () => runPoll('webhook'),
  };
}

function currentLocalDateTime(timeZone: string): { date: string; time: string } {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date());
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  // Some Intl implementations report midnight as "24" with hour12: false.
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
  };
}
