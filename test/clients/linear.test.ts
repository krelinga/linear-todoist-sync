import { afterEach, describe, expect, it, vi } from 'vitest';
import { LinearClient } from '../../src/clients/linear.js';
import type {
  LinearSdkClient,
  RawAttachment,
  RawAttachmentPayload,
  RawConnection,
  RawIssue,
} from '../../src/clients/linear.js';
import { createMetrics } from '../../src/metrics.js';
import { logger } from '../../src/logger.js';
import { errorFields } from '../../src/errors.js';

vi.mock('../../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  vi.clearAllMocks();
});

function rawIssue(
  overrides: Partial<Omit<RawIssue, 'state' | 'attachments'>> & {
    stateType?: string;
    stateName?: string;
  },
): RawIssue {
  const { stateType, stateName, ...rest } = overrides;
  return {
    id: 'issue-1',
    identifier: 'ENG-1',
    title: 'Fix the thing',
    url: 'https://linear.app/acme/issue/ENG-1',
    updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    state: Promise.resolve({ type: stateType ?? 'started', name: stateName ?? 'In Progress' }),
    attachments: vi.fn().mockResolvedValue({ nodes: [] }),
    relations: vi.fn().mockResolvedValue({ nodes: [] }),
    ...rest,
  };
}

function connection(
  nodes: RawIssue[],
  hasNextPage = false,
  endCursor: string | null = null,
): RawConnection<RawIssue> {
  return { nodes, pageInfo: { hasNextPage, endCursor } };
}

function httpError(status: number): unknown {
  return { status };
}

/**
 * What @linear/sdk actually throws for a lookup of an issue that no longer exists, captured
 * from a live account. The transport status is 200 - GraphQL reports the failure in the body -
 * so only `extensions.statusCode` identifies this as a 4xx.
 */
function entityNotFoundError(): unknown {
  return Object.assign(new Error('Entity not found: Issue - Could not find referenced Issue.'), {
    type: 'InvalidInput',
    status: 200,
    raw: {
      response: {
        errors: [{ message: 'Entity not found: Issue', extensions: { statusCode: 400 } }],
      },
    },
  });
}

describe('LinearClient', () => {
  describe('getStartedIssues', () => {
    it('resolves state type and maps fields', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn().mockResolvedValue(connection([rawIssue({})])),
        issue: vi.fn(),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      const result = await client.getStartedIssues();
      expect(result).toEqual([
        {
          id: 'issue-1',
          identifier: 'ENG-1',
          title: 'Fix the thing',
          url: 'https://linear.app/acme/issue/ENG-1',
          stateType: 'started',
          stateName: 'In Progress',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
      ]);
    });

    it('paginates through multiple pages', async () => {
      const issuesFn = vi
        .fn()
        .mockResolvedValueOnce(connection([rawIssue({ id: 'a' })], true, 'cursor-1'))
        .mockResolvedValueOnce(connection([rawIssue({ id: 'b' })], false, null));
      const sdk: LinearSdkClient = {
        issues: issuesFn,
        issue: vi.fn(),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      const result = await client.getStartedIssues();
      expect(result.map((i) => i.id)).toEqual(['a', 'b']);
      expect(issuesFn).toHaveBeenCalledTimes(2);
      expect(issuesFn.mock.calls[1]?.[0]).toMatchObject({ after: 'cursor-1' });
    });
  });

  describe('getIssue', () => {
    it('returns the issue when found', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockResolvedValue(rawIssue({ stateType: 'completed' })),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      const result = await client.getIssue('ENG-1');
      expect(result?.stateType).toBe('completed');
    });

    it('returns null on a 4xx (not found)', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockRejectedValue(httpError(400)),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(client.getIssue('ENG-404')).resolves.toBeNull();
    });

    it('returns null for the shape Linear really answers a purged issue with', async () => {
      // The regression behind #15: every fake above hands getIssueRaw a bare `{ status: 4xx }`,
      // but Linear answers a GraphQL lookup with HTTP *200* and puts the 400 in the body. The
      // check read the transport status, so this threw instead of returning null - and since
      // discovery looks the issue up for every orphaned project and is all-or-nothing, one
      // purged issue failed the whole cycle on every poll, indefinitely.
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockRejectedValue(entityNotFoundError()),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(client.getIssue('ENG-404')).resolves.toBeNull();
    });

    it('rethrows a 5xx after retries are exhausted rather than treating it as not-found', async () => {
      vi.useFakeTimers();
      try {
        const sdk: LinearSdkClient = {
          issues: vi.fn(),
          issue: vi.fn().mockRejectedValue(httpError(503)),
          createAttachment: vi.fn(),
          updateAttachment: vi.fn(),
          createComment: vi.fn(),
        };
        const client = new LinearClient(sdk);
        const assertion = expect(client.getIssue('ENG-1')).rejects.toBeDefined();
        await vi.runAllTimersAsync();
        await assertion;
        // Four retries follow five attempts, each naming the call it is about.
        expect(logger.warn).toHaveBeenCalledTimes(4);
        expect(logger.warn).toHaveBeenLastCalledWith(
          'Linear API request failed; retrying',
          expect.objectContaining({
            operation: 'issue',
            issueId: 'ENG-1',
            httpStatus: 503,
            attempt: 4,
            maxAttempts: 5,
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('getMarkerAttachments', () => {
    it('returns an empty list when the issue has no marker attachment', async () => {
      const issue = rawIssue({});
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockResolvedValue(issue),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(client.getMarkerAttachments('issue-1')).resolves.toEqual([]);
    });

    it('returns the marker attachment, ignoring attachments this service does not own', async () => {
      const other: RawAttachment = {
        id: 'att-other',
        url: 'https://github.com/acme/repo/pull/1',
        title: 'PR #1',
        subtitle: null,
        metadata: {},
      };
      const marker: RawAttachment = {
        id: 'att-marker',
        url: 'https://todoist.com/showProject?id=123',
        title: '[ENG-1] Fix the thing',
        subtitle: '3 tasks outstanding',
        metadata: { syncApp: 'linear-todoist-sync', schemaVersion: 1 },
      };
      const issue = rawIssue({
        attachments: vi.fn().mockResolvedValue({ nodes: [other, marker] }),
      });
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockResolvedValue(issue),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      const result = await client.getMarkerAttachments('issue-1');
      expect(result).toEqual([
        {
          id: 'att-marker',
          url: 'https://todoist.com/showProject?id=123',
          title: '[ENG-1] Fix the thing',
          subtitle: '3 tasks outstanding',
          metadata: { syncApp: 'linear-todoist-sync', schemaVersion: 1 },
        },
      ]);
    });

    it("returns every marker card, in Linear's order, when an issue holds more than one", async () => {
      // Marking an issue a duplicate moves the duplicate's attachments onto the canonical
      // issue, and the moved card arrives ahead of the issue's own (#1). Returning both is
      // what lets the reconciler tell them apart.
      const card = (id: string, url: string): RawAttachment => ({
        id,
        url,
        title: 'card',
        subtitle: null,
        metadata: { syncApp: 'linear-todoist-sync', schemaVersion: 1 },
      });
      const issue = rawIssue({
        attachments: vi.fn().mockResolvedValue({
          nodes: [
            card('att-moved', 'https://todoist.com/showProject?id=B'),
            card('att-own', 'https://todoist.com/showProject?id=A'),
          ],
        }),
      });
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockResolvedValue(issue),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };

      const result = await new LinearClient(sdk).getMarkerAttachments('issue-1');

      expect(result.map((a) => a.id)).toEqual(['att-moved', 'att-own']);
    });

    it('returns an empty list when the issue itself no longer exists', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockRejectedValue(httpError(404)),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(client.getMarkerAttachments('issue-1')).resolves.toEqual([]);
    });
  });

  describe('createAttachment', () => {
    it('forwards fields and returns the created attachment', async () => {
      const attachment: RawAttachment = {
        id: 'att-1',
        url: 'https://todoist.com/showProject?id=123',
        title: '[ENG-1] Fix the thing',
        subtitle: null,
        metadata: { syncApp: 'linear-todoist-sync' },
      };
      const payload: RawAttachmentPayload = { attachment: Promise.resolve(attachment) };
      const createAttachment = vi.fn().mockResolvedValue(payload);
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn(),
        createAttachment,
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      const result = await client.createAttachment({
        issueId: 'issue-1',
        title: '[ENG-1] Fix the thing',
        url: 'https://todoist.com/showProject?id=123',
        iconUrl: 'https://example.com/icon.png',
        metadata: { syncApp: 'linear-todoist-sync' },
      });
      expect(createAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          issueId: 'issue-1',
          url: 'https://todoist.com/showProject?id=123',
        }),
      );
      expect(result.id).toBe('att-1');
      expect(logger.info).toHaveBeenCalledWith(
        'Created Linear attachment',
        expect.objectContaining({
          system: 'linear',
          issueId: 'issue-1',
          url: 'https://todoist.com/showProject?id=123',
        }),
      );
    });

    it('does not log when the mutation fails before an attachment exists', async () => {
      const payload: RawAttachmentPayload = { attachment: undefined };
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn(),
        createAttachment: vi.fn().mockResolvedValue(payload),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(
        client.createAttachment({
          issueId: 'issue-1',
          title: 'x',
          url: 'https://example.com',
          iconUrl: 'https://example.com/icon.png',
          metadata: {},
        }),
      ).rejects.toThrow();
      expect(logger.info).not.toHaveBeenCalled();
    });

    it('throws if the mutation reports no attachment', async () => {
      const payload: RawAttachmentPayload = { attachment: undefined };
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn(),
        createAttachment: vi.fn().mockResolvedValue(payload),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);
      await expect(
        client.createAttachment({
          issueId: 'issue-1',
          title: 'x',
          url: 'https://example.com',
          iconUrl: 'https://example.com/icon.png',
          metadata: {},
        }),
      ).rejects.toThrow();
    });
  });

  it('updateAttachment forwards id and fields, and logs the write', async () => {
    const updateAttachment = vi.fn().mockResolvedValue({});
    const sdk: LinearSdkClient = {
      issues: vi.fn(),
      issue: vi.fn(),
      createAttachment: vi.fn(),
      updateAttachment,
      createComment: vi.fn(),
    };
    const client = new LinearClient(sdk);
    await client.updateAttachment('att-1', {
      title: '[ENG-1] New title',
      subtitle: '3 tasks outstanding',
    });
    expect(updateAttachment).toHaveBeenCalledWith('att-1', {
      title: '[ENG-1] New title',
      subtitle: '3 tasks outstanding',
      metadata: undefined,
    });
    expect(logger.info).toHaveBeenCalledWith(
      'Updated Linear attachment',
      expect.objectContaining({
        system: 'linear',
        attachmentId: 'att-1',
        title: '[ENG-1] New title',
      }),
    );
  });

  it('createComment forwards issueId and body, and logs a preview of the write', async () => {
    const createComment = vi.fn().mockResolvedValue({});
    const sdk: LinearSdkClient = {
      issues: vi.fn(),
      issue: vi.fn(),
      createAttachment: vi.fn(),
      updateAttachment: vi.fn(),
      createComment,
    };
    const client = new LinearClient(sdk);
    await client.createComment('issue-1', 'hello');
    expect(createComment).toHaveBeenCalledWith({ issueId: 'issue-1', body: 'hello' });
    expect(logger.info).toHaveBeenCalledWith(
      'Posted Linear comment',
      expect.objectContaining({ system: 'linear', issueId: 'issue-1', bodyPreview: 'hello' }),
    );
  });

  it('truncates a long comment body in the log preview', async () => {
    const createComment = vi.fn().mockResolvedValue({});
    const sdk: LinearSdkClient = {
      issues: vi.fn(),
      issue: vi.fn(),
      createAttachment: vi.fn(),
      updateAttachment: vi.fn(),
      createComment,
    };
    const client = new LinearClient(sdk);
    const longBody = 'x'.repeat(200);
    await client.createComment('issue-1', longBody);
    const fields = vi.mocked(logger.info).mock.calls[0]?.[1] as { bodyPreview: string };
    expect(fields.bodyPreview.length).toBe(121); // 120 chars + the ellipsis marker
    expect(fields.bodyPreview.endsWith('…')).toBe(true);
  });

  it('records API request metrics on success and failure', async () => {
    const metrics = createMetrics();
    const sdk: LinearSdkClient = {
      issues: vi.fn(),
      issue: vi.fn().mockResolvedValueOnce(rawIssue({})).mockRejectedValueOnce(httpError(400)),
      createAttachment: vi.fn(),
      updateAttachment: vi.fn(),
      createComment: vi.fn(),
    };
    const client = new LinearClient(sdk, metrics);
    await client.getIssue('ENG-1');
    await client.getIssue('ENG-2');
    const successCount = await metrics.apiRequestsTotal.get();
    expect(successCount.values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ labels: { service: 'linear', result: 'success' }, value: 1 }),
        expect.objectContaining({ labels: { service: 'linear', result: 'error' }, value: 1 }),
      ]),
    );
  });

  describe('error context', () => {
    it('names the operation and issue when a lookup fails', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi
          .fn()
          .mockRejectedValue(
            new Error('Entity not found: Issue - Could not find referenced Issue.'),
          ),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);

      // No HTTP status, so this is not classified as "gone" and escapes getIssueRaw.
      const err = await client.getIssue('ENG-42').catch((e: unknown) => e);

      expect((err as Error).message).toBe(
        'Linear API request failed (system=linear, operation=issue, issueId=ENG-42): ' +
          'Entity not found: Issue - Could not find referenced Issue.',
      );
      expect(errorFields(err)).toMatchObject({
        system: 'linear',
        operation: 'issue',
        issueId: 'ENG-42',
      });
    });

    it('carries the HTTP status as a field when the API supplies one', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn(),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn().mockRejectedValue(httpError(403)),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);

      const err = await client.createComment('issue-1', 'hello').catch((e: unknown) => e);

      expect(errorFields(err)).toMatchObject({
        operation: 'commentCreate',
        issueId: 'issue-1',
        httpStatus: 403,
      });
    });

    it('names the issue when the attachmentCreate mutation returns no attachment', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn(),
        createAttachment: vi.fn().mockResolvedValue({ attachment: undefined }),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      const client = new LinearClient(sdk);

      const err = await client
        .createAttachment({
          issueId: 'issue-1',
          title: '[ENG-1] Fix the thing',
          url: 'https://todoist.com/showProject?id=proj-1',
          iconUrl: 'https://example.com/icon.png',
          metadata: {},
        })
        .catch((e: unknown) => e);

      expect((err as Error).message).toContain('issueId=issue-1');
      expect((err as Error).message).toContain('title=[ENG-1] Fix the thing');
    });
  });

  describe('getDuplicateOf', () => {
    const sdkFor = (issue: unknown): LinearSdkClient => ({
      issues: vi.fn(),
      issue: vi.fn().mockResolvedValue(issue),
      createAttachment: vi.fn(),
      updateAttachment: vi.fn(),
      createComment: vi.fn(),
      deleteAttachment: vi.fn(),
    });

    it('returns the issue this one was marked a duplicate of', async () => {
      // Linear models it as a directed relation on the duplicate, so reading from this side
      // answers it in one call.
      const canonical = rawIssue({ id: 'issue-9', identifier: 'ENG-9' });
      const issue = rawIssue({
        relations: vi.fn().mockResolvedValue({
          nodes: [{ type: 'duplicate', relatedIssue: Promise.resolve(canonical) }],
        }),
      });

      const result = await new LinearClient(sdkFor(issue)).getDuplicateOf('issue-1');

      expect(result?.identifier).toBe('ENG-9');
    });

    it('ignores relations of other kinds', async () => {
      const other = rawIssue({ id: 'issue-2', identifier: 'ENG-2' });
      const issue = rawIssue({
        relations: vi.fn().mockResolvedValue({
          nodes: [
            { type: 'blocks', relatedIssue: Promise.resolve(other) },
            { type: 'related', relatedIssue: Promise.resolve(other) },
          ],
        }),
      });

      await expect(new LinearClient(sdkFor(issue)).getDuplicateOf('issue-1')).resolves.toBeNull();
    });

    it('returns null when the issue has no relations at all', async () => {
      await expect(
        new LinearClient(sdkFor(rawIssue({}))).getDuplicateOf('issue-1'),
      ).resolves.toBeNull();
    });

    it('returns null when the issue itself is gone', async () => {
      const sdk: LinearSdkClient = {
        issues: vi.fn(),
        issue: vi.fn().mockRejectedValue(httpError(404)),
        createAttachment: vi.fn(),
        updateAttachment: vi.fn(),
        createComment: vi.fn(),
        deleteAttachment: vi.fn(),
      };
      await expect(new LinearClient(sdk).getDuplicateOf('issue-1')).resolves.toBeNull();
    });
  });
});
