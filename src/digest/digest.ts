import { defaultDigestSince } from './window.js';
import { discover } from '../reconcile/discover.js';
import { formatDigestComment } from './format.js';
import { buildAttachmentMetadata, getLastDigestAt } from '../naming.js';
import { errorFields } from '../errors.js';
import { logger } from '../logger.js';
import type { LinearPort } from '../clients/linear.js';
import type { TodoistPort } from '../clients/todoist.js';
import type { Metrics } from '../metrics.js';
import type { IssueMapping } from '../types.js';

export type DigestDeps = {
  linear: LinearPort;
  todoist: TodoistPort;
  metrics: Metrics;
};

/**
 * How a run ended, for the scheduler to decide whether to try again today (§7).
 *
 * `failed-unsafe-to-rerun` means the only failures left are ones a rerun could make worse, by
 * repeating a comment - see `DigestProgress.unsafe`.
 */
export type DigestOutcome = 'success' | 'failed' | 'failed-unsafe-to-rerun';

/**
 * Which issues one day's digest has already dealt with, by issue id. Shared by a run and its
 * retries so that a retry only touches what still needs it, and discarded with them: this is not
 * a cache of mapping state, and every run still discovers its mappings afresh (§5).
 */
export type DigestProgress = {
  /** Finished. Digesting these again would report the last few minutes as a separate comment. */
  digested: Set<string>;
  /**
   * Posting a comment was attempted, but the digest did not finish. The comment may be on the
   * issue whatever the error says, since a lost response or a 504 looks the same either way.
   */
  unsafe: Set<string>;
};

export function newDigestProgress(): DigestProgress {
  return { digested: new Set(), unsafe: new Set() };
}

/**
 * The daily digest job (§7): for each active mapping, report Todoist tasks completed since the
 * last run as a Linear comment, then advance the watermark. Shares its discovery pass with the
 * poll cycle's logic (an "active mapping" is exactly what discover.ts already knows how to find)
 * but runs on its own schedule - the scheduler (a later commit) is responsible for making sure
 * this never overlaps a poll cycle, since both write to the same Linear attachment (§5.3).
 */
export async function runDigestJob(
  deps: DigestDeps,
  progress: DigestProgress = newDigestProgress(),
): Promise<DigestOutcome> {
  let retryableFailure = false;
  try {
    const snapshot = await discover(deps.linear, deps.todoist);
    const activeMappings = snapshot.mappings.filter(
      (mapping) =>
        mapping.matchedProject &&
        !mapping.matchedProject.isArchived &&
        !progress.digested.has(mapping.issue.id) &&
        !progress.unsafe.has(mapping.issue.id),
    );
    for (const mapping of activeMappings) {
      try {
        await runDigestForMapping(mapping, deps, progress);
        progress.digested.add(mapping.issue.id);
      } catch (err) {
        const retryable = !progress.unsafe.has(mapping.issue.id);
        retryableFailure ||= retryable;
        logger.error('Failed to run digest for mapping', {
          issue: mapping.issue.identifier,
          issueId: mapping.issue.id,
          issueUrl: mapping.issue.url,
          todoistProject: mapping.matchedProject?.name,
          todoistProjectId: mapping.matchedProject?.id,
          retryable,
          ...errorFields(err),
        });
      }
    }
  } catch (err) {
    retryableFailure = true;
    // Thrown out of discovery, before any individual mapping was reached - so unlike the
    // per-mapping error above, no single issue is to blame and none were digested.
    logger.error('Digest job failed', errorFields(err));
  }
  // An unsafe failure from an earlier run still counts, or a retry that merely skipped that
  // issue would report the day's digest as healthy.
  const success = !retryableFailure && progress.unsafe.size === 0;
  deps.metrics.lastDigestResult.set(success ? 1 : 0);
  if (success) {
    deps.metrics.lastDigestRunTimestampSeconds.set(Date.now() / 1000);
    return 'success';
  }
  return retryableFailure ? 'failed' : 'failed-unsafe-to-rerun';
}

async function runDigestForMapping(
  mapping: IssueMapping,
  deps: DigestDeps,
  progress: DigestProgress,
): Promise<void> {
  const { issue, matchedProject: project, attachment } = mapping;
  if (!project || !attachment) {
    // No card to read/write the watermark from - the poll loop will self-heal it (§5.4);
    // this mapping's digest just picks back up once that happens.
    return;
  }

  const lastDigestAt = getLastDigestAt(attachment.metadata) ?? defaultDigestSince();
  const completedTasks = await deps.todoist.getCompletedTasksSince(project.id, lastDigestAt);
  if (completedTasks.length === 0) {
    return; // §7 point 3: nothing to report, no comment and no metadata write.
  }

  const { sections } = await deps.todoist.getOutstandingTasks(project.id);
  const body = formatDigestComment(completedTasks, sections);
  // Marked before posting rather than on failure, so that no error from here until the watermark
  // is advanced, of any kind, can lead to a second copy of this comment.
  progress.unsafe.add(issue.id);
  await deps.linear.createComment(issue.id, body);

  await deps.linear.updateAttachment(attachment.id, {
    title: attachment.title,
    ...(attachment.subtitle !== null ? { subtitle: attachment.subtitle } : {}),
    metadata: buildAttachmentMetadata(new Date().toISOString()),
  });
  progress.unsafe.delete(issue.id);
  deps.metrics.digestCommentsPostedTotal.inc();
}
