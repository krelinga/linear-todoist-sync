import { extractHttpStatus, httpRetryClassifier, withRetry } from '../retry.js';
import { isMarkerAttachment } from '../naming.js';
import { ContextualError, errorFields, withContext, type ErrorContext } from '../errors.js';
import { logger } from '../logger.js';
import type { Metrics } from '../metrics.js';
import type {
  CreateAttachmentInput,
  LinearAttachmentSummary,
  LinearIssueSummary,
  UpdateAttachmentInput,
} from '../types.js';

// --- Minimal structural shapes of the parts of @linear/sdk this service reads. Kept narrow
// and separate from the SDK's own classes so a plain fake object can implement them in tests;
// a real `LinearClient` instance from @linear/sdk satisfies this interface structurally. ---

export interface RawWorkflowState {
  type: string;
  name: string;
}

export interface RawAttachment {
  id: string;
  url: string;
  title: string;
  subtitle?: string | null;
  metadata: Record<string, unknown>;
}

export interface RawIssueRelation {
  type: string;
  relatedIssue: Promise<RawIssue | undefined> | undefined;
}

export interface RawIssue {
  id: string;
  identifier: string;
  title: string;
  url: string;
  updatedAt: Date;
  state: Promise<RawWorkflowState> | undefined;
  attachments(): Promise<{ nodes: RawAttachment[] }>;
  relations(): Promise<{ nodes: RawIssueRelation[] }>;
}

export interface RawConnection<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
}

export interface RawAttachmentPayload {
  attachment: Promise<RawAttachment> | undefined;
}

/** Only the filter shape this service actually constructs (a subset of Linear's IssueFilter). */
export type IssueStateTypeFilter = { state: { type: { eq: string } } };

export interface LinearSdkClient {
  issues(variables: {
    filter?: IssueStateTypeFilter;
    after?: string;
  }): Promise<RawConnection<RawIssue>>;
  issue(id: string): Promise<RawIssue>;
  createAttachment(input: Record<string, unknown>): Promise<RawAttachmentPayload>;
  updateAttachment(id: string, input: Record<string, unknown>): Promise<unknown>;
  createComment(input: Record<string, unknown>): Promise<unknown>;
  deleteAttachment(id: string): Promise<unknown>;
}

export interface LinearPort {
  getStartedIssues(): Promise<LinearIssueSummary[]>;
  getIssue(id: string): Promise<LinearIssueSummary | null>;
  getMarkerAttachments(issueId: string): Promise<LinearAttachmentSummary[]>;
  getDuplicateOf(issueId: string): Promise<LinearIssueSummary | null>;
  createAttachment(input: CreateAttachmentInput): Promise<LinearAttachmentSummary>;
  updateAttachment(id: string, input: UpdateAttachmentInput): Promise<void>;
  deleteAttachment(id: string): Promise<void>;
  createComment(issueId: string, body: string): Promise<void>;
}

/**
 * The parts of an issue's workflow state this service reads. Resolved together because they
 * come from one lazy SDK promise - the state's name is what a project color is keyed on
 * (colors design §3) and reading it alongside the type costs nothing extra.
 */
type ResolvedState = { type: string; name: string };

function toSummary(issue: RawIssue, state: ResolvedState): LinearIssueSummary {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    stateType: state.type,
    stateName: state.name,
    updatedAt: issue.updatedAt.toISOString(),
  };
}

/** Keeps log lines scannable when a comment body (e.g. a full digest) is long. */
function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function toAttachmentSummary(attachment: RawAttachment): LinearAttachmentSummary {
  return {
    id: attachment.id,
    url: attachment.url,
    title: attachment.title,
    subtitle: attachment.subtitle ?? null,
    metadata: attachment.metadata,
  };
}

export class LinearClient implements LinearPort {
  constructor(
    private readonly sdk: LinearSdkClient,
    private readonly metrics?: Metrics,
  ) {}

  /**
   * `operation` and `context` name the GraphQL call and the arguments it was given. Linear's own
   * errors describe the failure but never its subject, so without this an "Entity not found"
   * reaches the log with no indication of which issue or attachment it was about.
   */
  private async call<T>(
    operation: string,
    context: ErrorContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    const stopTimer = this.metrics?.apiRequestDurationSeconds.startTimer({ service: 'linear' });
    try {
      const result = await withRetry(fn, {
        classify: httpRetryClassifier,
        // Without this a failure that exhausted its retries logs exactly like one never retried.
        onRetry: ({ error, attempt, maxAttempts, waitMs }) =>
          logger.warn('Linear API request failed; retrying', {
            system: 'linear',
            operation,
            ...context,
            httpStatus: extractHttpStatus(error),
            attempt,
            maxAttempts,
            waitMs: Math.round(waitMs),
            ...errorFields(error),
          }),
      });
      this.metrics?.apiRequestsTotal.inc({ service: 'linear', result: 'success' });
      return result;
    } catch (err) {
      const status = extractHttpStatus(err);
      this.metrics?.apiRequestsTotal.inc({
        service: 'linear',
        result: status === 429 ? 'rate_limited' : 'error',
      });
      throw new ContextualError(
        'Linear API request failed',
        { system: 'linear', operation, ...context, httpStatus: status },
        err,
      );
    } finally {
      stopTimer?.();
    }
  }

  private async resolveState(issue: RawIssue): Promise<ResolvedState> {
    // `issue.state` is a lazy SDK promise that can reject on its own. Not routed through `call`:
    // it is an already-created promise, so retrying would re-await the same settled result, and
    // it belongs to the request `call` already counted rather than being a request of its own.
    const state = await withContext(
      'Failed to resolve the workflow state of a Linear issue',
      { system: 'linear', operation: 'issue.state', issueId: issue.id, issue: issue.identifier },
      async () => issue.state,
    );
    // An unresolvable state keeps the pre-existing 'unknown' type rather than throwing. The
    // name gets the same treatment, and '' is deliberate: it matches no configured state, so
    // such an issue takes the default color and shows up in the unmapped gauge rather than
    // silently borrowing some other state's color.
    return { type: state?.type ?? 'unknown', name: state?.name ?? '' };
  }

  async getStartedIssues(): Promise<LinearIssueSummary[]> {
    const issues: RawIssue[] = [];
    let after: string | undefined;
    for (;;) {
      const variables: { filter?: IssueStateTypeFilter; after?: string } = {
        filter: { state: { type: { eq: 'started' } } },
      };
      if (after !== undefined) {
        variables.after = after;
      }
      const page = await this.call('issues', { stateFilter: 'started', after }, () =>
        this.sdk.issues(variables),
      );
      issues.push(...page.nodes);
      if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) {
        break;
      }
      after = page.pageInfo.endCursor;
    }
    return Promise.all(
      issues.map(async (issue) => toSummary(issue, await this.resolveState(issue))),
    );
  }

  async getIssue(id: string): Promise<LinearIssueSummary | null> {
    const issue = await this.getIssueRaw(id);
    return issue ? toSummary(issue, await this.resolveState(issue)) : null;
  }

  /**
   * Every card this service owns on the issue, in the order Linear returns them.
   *
   * Plural rather than "find the first" because an issue can legitimately end up holding more
   * than one: **marking an issue a duplicate moves the duplicate's attachments onto the
   * canonical issue** (#1, verified live - the moved card arrives *ahead* of the issue's own in
   * Linear's ordering). Taking the first match silently adopted the wrong card and maintained
   * it from then on. Deciding which one to keep needs the Todoist project to compare against,
   * which only the reconciler has, so this returns all of them and does not choose.
   */
  async getMarkerAttachments(issueId: string): Promise<LinearAttachmentSummary[]> {
    const issue = await this.getIssueRaw(issueId);
    if (!issue) {
      return [];
    }
    const { nodes } = await this.call(
      'issue.attachments',
      { issueId, issue: issue.identifier },
      () => issue.attachments(),
    );
    return nodes.filter((a) => isMarkerAttachment(a.metadata)).map(toAttachmentSummary);
  }

  /**
   * The issue this one was marked a duplicate *of*, or null if it was not.
   *
   * Linear models this as a directed relation on the duplicate itself - `relations()` on the
   * duplicate yields `type: "duplicate"` pointing at the canonical issue, and the canonical
   * issue sees the same relation through `inverseRelations()`. Read from this side so one call
   * answers it.
   *
   * Only needed when a mapping is being closed out (§5.5), so the cost is per archive rather
   * than per cycle.
   */
  async getDuplicateOf(issueId: string): Promise<LinearIssueSummary | null> {
    const issue = await this.getIssueRaw(issueId);
    if (!issue) {
      return null;
    }
    const { nodes } = await this.call('issue.relations', { issueId, issue: issue.identifier }, () =>
      issue.relations(),
    );
    const duplicate = nodes.find((relation) => relation.type === 'duplicate');
    const related = await duplicate?.relatedIssue;
    return related ? toSummary(related, await this.resolveState(related)) : null;
  }

  async deleteAttachment(id: string): Promise<void> {
    await this.call('attachmentDelete', { attachmentId: id }, () => this.sdk.deleteAttachment(id));
    logger.info('Deleted Linear attachment', { system: 'linear', attachmentId: id });
  }

  /**
   * The issue, or null if Linear says there is no such issue.
   *
   * "No such issue" is a 4xx, and the status for it arrives in the GraphQL error body rather
   * than on the response - see `graphqlErrorStatuses` in retry.ts, which is what makes the
   * check below reachable at all. Every caller depends on this returning null rather than
   * throwing: discovery looks up the issue a Todoist project's description points at, and an
   * issue that has been deleted and purged is precisely the state §5.1's `[LOST] ` rename
   * exists for.
   */
  private async getIssueRaw(id: string): Promise<RawIssue | null> {
    try {
      return await this.call('issue', { issueId: id }, () => this.sdk.issue(id));
    } catch (err) {
      const status = extractHttpStatus(err);
      if (status !== undefined && status >= 400 && status < 500) {
        return null;
      }
      throw err;
    }
  }

  async createAttachment(input: CreateAttachmentInput): Promise<LinearAttachmentSummary> {
    const payload = await this.call(
      'attachmentCreate',
      { issueId: input.issueId, title: input.title, url: input.url },
      () =>
        this.sdk.createAttachment({
          issueId: input.issueId,
          title: input.title,
          url: input.url,
          iconUrl: input.iconUrl,
          subtitle: input.subtitle,
          metadata: input.metadata,
        }),
    );
    const attachment = await payload.attachment;
    if (!attachment) {
      throw new ContextualError('Linear attachmentCreate returned no attachment', {
        system: 'linear',
        operation: 'attachmentCreate',
        issueId: input.issueId,
        title: input.title,
        url: input.url,
      });
    }
    logger.info('Created Linear attachment', {
      system: 'linear',
      issueId: input.issueId,
      title: input.title,
      url: input.url,
    });
    return toAttachmentSummary(attachment);
  }

  async updateAttachment(id: string, input: UpdateAttachmentInput): Promise<void> {
    await this.call('attachmentUpdate', { attachmentId: id, title: input.title }, () =>
      this.sdk.updateAttachment(id, {
        title: input.title,
        subtitle: input.subtitle,
        metadata: input.metadata,
      }),
    );
    logger.info('Updated Linear attachment', {
      system: 'linear',
      attachmentId: id,
      title: input.title,
      subtitle: input.subtitle,
    });
  }

  async createComment(issueId: string, body: string): Promise<void> {
    await this.call('commentCreate', { issueId, bodyLength: body.length }, () =>
      this.sdk.createComment({ issueId, body }),
    );
    logger.info('Posted Linear comment', {
      system: 'linear',
      issueId,
      bodyPreview: truncate(body, 120),
    });
  }
}
