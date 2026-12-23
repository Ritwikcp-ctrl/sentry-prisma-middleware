/**
 * Sentry middleware for Prisma ORM 8 (SQL family).
 *
 * Maps Prisma's activity tree (`transaction` -> `orm-call` -> `statement`)
 * to Sentry spans with filtering, custom attributes, SQL naming, and honest
 * outcome reporting.
 */

import * as Sentry from '@sentry/node';
import type {
  Activity,
  ActivityEndedResult,
  ActivityFinalizedResult,
} from '@prisma/orm-framework/components/runtime';
import type {
  SqlMiddleware,
  SqlMiddlewareContext,
} from '@prisma/orm-family-sql/runtime';

export type RuntimeActivity = Activity;
export type { SqlMiddleware };

type ActivityContext = NonNullable<SqlMiddlewareContext['parent']>;

const SENTRY = Symbol('sentry-prisma');

/** Configuration options for {@link sentryMiddleware}. */
export interface SentryMiddlewareOptions {
  /** Return `false` to skip creating a Sentry span for an activity. */
  shouldTrace?: (activity: RuntimeActivity) => boolean;

  /** Extra attributes attached when an activity span starts. */
  customAttributes?: (activity: RuntimeActivity) => Record<string, string | number | boolean>;

  /** When `true`, root activities start a new trace instead of attaching to the active Sentry span. */
  startNewTrace?: boolean;

  /** Prefix used for Sentry span names and `op` values (default: `'db.prisma'`). */
  opPrefix?: string;
}

function spanOf(ctx: ActivityContext | undefined): Sentry.Span | undefined {
  return ctx?.state(SENTRY)['span'] as Sentry.Span | undefined;
}

function nearestSpan(ctx: ActivityContext | undefined): Sentry.Span | undefined {
  let cur: ActivityContext | undefined = ctx;
  while (cur !== undefined) {
    const span = spanOf(cur);
    if (span !== undefined) return span;
    cur = cur.parent;
  }
  return undefined;
}

function recordLatency(span: Sentry.Span, result: unknown): void {
  if (typeof result !== 'object' || result === null) return;
  const latency = (result as { latencyMs?: unknown }).latencyMs;
  if (typeof latency === 'number' && Number.isFinite(latency)) {
    span.setAttribute('prisma.latency_ms', latency);
  }
}

function applyEndedOutcome(span: Sentry.Span, result: ActivityEndedResult): void {
  const outcome = String(result.outcome);
  switch (outcome) {
    case 'succeeded':
      span.setStatus({ code: 1 });
      break;
    case 'stopped':
      span.setStatus({ code: 1 });
      span.setAttribute('prisma.outcome', 'stopped');
      break;
    case 'failed':
      span.setStatus({ code: 2, message: 'Database activity failed' });
      break;
    default:
      span.setStatus({ code: 2, message: `Unexpected activity outcome: ${outcome}` });
      break;
  }
  recordLatency(span, result);
}

function applyFinalizedOutcome(span: Sentry.Span, result: ActivityFinalizedResult): void {
  const outcome = String(result.outcome);
  switch (outcome) {
    case 'committed':
      span.setStatus({ code: 1 });
      break;
    case 'rolled-back':
      span.setStatus({ code: 2, message: 'Transaction rolled back' });
      break;
    case 'unknown':
      span.setStatus({
        code: 2,
        message: 'Transaction outcome unknown (commit may have failed or a statement failed)',
      });
      break;
    default:
      span.setStatus({ code: 2, message: `Unexpected finalized outcome: ${outcome}` });
      break;
  }
  recordLatency(span, result);
}

function warn(ctx: SqlMiddlewareContext, message: string, err: unknown): void {
  try {
    ctx.log?.warn?.({
      middleware: 'sentry-middleware',
      message,
      error:
        err instanceof Error
          ? { name: err.name, message: err.message, stack: err.stack }
          : err,
    });
  } catch {
    // Logging must never throw.
  }
}

function resolveParentSpan(ctx: SqlMiddlewareContext, startNewTrace: boolean): Sentry.Span | null {
  const prismaParent = nearestSpan(ctx.parent);
  if (prismaParent !== undefined) return prismaParent;
  if (startNewTrace) return null; // explicit new trace
  return Sentry.getActiveSpan() ?? null; // attach or root
}

/** Creates a Prisma 8 SQL middleware that records activities as Sentry spans. */
export function sentryMiddleware(options: SentryMiddlewareOptions = {}): SqlMiddleware {
  const {
    shouldTrace      = () => true,
    customAttributes = () => ({}),
    startNewTrace    = false,
    opPrefix         = 'db.prisma',
  } = options;

  return {
    name: 'sentry-middleware',
    familyId: 'sql',

    async activityStarted(activity, ctx) {
      try {
        if (!shouldTrace(activity)) return;

        const parentSpan = resolveParentSpan(ctx, startNewTrace);
        const forceTransaction = parentSpan === null;

        let attrs: Record<string, string | number | boolean> = {};
        try {
          attrs = customAttributes(activity) ?? {};
        } catch (err) {
          warn(ctx, 'customAttributes threw; using empty attributes', err);
        }

        const span = Sentry.startInactiveSpan({
          name: `${opPrefix}.${activity.kind}`,
          op:   `${opPrefix}.${activity.kind}`,
          parentSpan,
          forceTransaction,
          attributes: {
            ...attrs,
            'prisma.activity.kind': activity.kind,
            'prisma.activity.id':   activity.id,
          },
        });

        ctx.state(SENTRY)['span'] = span;
      } catch (err) {
        warn(ctx, 'activityStarted failed; query will proceed untraced', err);
      }
    },

    beforeEncode(plan, ctx) {
      try {
        const span = spanOf(ctx);
        if (span === undefined) return;

        span.updateName(plan.sql);
        span.setAttribute('db.query.text', plan.sql);

        const target = plan.meta?.target;
        if (typeof target === 'string') {
          span.setAttribute(
            'db.system.name',
            target === 'postgres' ? 'postgresql' : target,
          );
        }
      } catch (err) {
        warn(ctx, 'beforeEncode failed; query will proceed', err);
      }
    },

    async activityEnded(activity, result, ctx) {
      if (activity.kind === 'transaction') return; // finalized handles txs

      let span: Sentry.Span | undefined;
      try {
        span = spanOf(ctx);
        if (span === undefined) return;

        if (result.kind === 'statement' || activity.kind === 'statement') {
          const r = result as unknown as {
            returns?: 'rows' | 'stats';
            rowCount?: number;
            stats?: { affectedRows?: number };
          };
          if (r.returns === 'rows' && typeof r.rowCount === 'number') {
            span.setAttribute('db.response.returned_rows', r.rowCount);
          }
          if (r.returns === 'stats' && typeof r.stats?.affectedRows === 'number') {
            span.setAttribute('db.response.affected_rows', r.stats.affectedRows);
          }
        }

        applyEndedOutcome(span, result);
      } catch (err) {
        warn(ctx, 'activityEnded failed', err);
      } finally {
        // Always end the span, even if status-setting threw.
        try {
          span?.end();
        } catch {
          // Ending a span must never break the query.
        }
      }
    },

    async activityFinalized(activity, result, ctx) {
      if (activity.kind !== 'transaction') return;

      let span: Sentry.Span | undefined;
      try {
        span = spanOf(ctx);
        if (span === undefined) return;
        applyFinalizedOutcome(span, result);
      } catch (err) {
        warn(ctx, 'activityFinalized failed', err);
      } finally {
        try {
          span?.end();
        } catch {
          // Ending a span must never break transaction finalization.
        }
      }
    },
  };
}
