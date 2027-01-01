'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { fetchAllPages } from '@/lib/supabase/paged-query';
import { Broadcast, BroadcastRecipient, RecipientStatus } from '@/types';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  ArrowLeft,
  Loader2,
  Users,
  Send,
  CheckCheck,
  Eye,
  AlertCircle,
  MessageCircle,
  Filter,
  Download,
  ChevronDown,
  Trash2,
  PlayCircle,
  RotateCcw,
  CalendarClock,
  Pause,
  AlertTriangle,
  Unlock,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  getBroadcastStatus,
  getRecipientStatus,
} from '@/lib/broadcast-status';
import { isBroadcastDeliveryInFlight } from '@/lib/whatsapp/broadcast-delivery-lease';
import {
  classifyBroadcastFailure,
  isPaymentIssueError,
  isRateLimitError,
  isRetryableFailure,
} from '@/lib/whatsapp/broadcast-failure';
import { summarizeBroadcastFailures } from '@/lib/whatsapp/broadcast-resume';
import { useTranslations } from 'next-intl';

interface StatCardProps {
  label: string;
  value: number;
  total: number;
  icon: React.ReactNode;
  color: string;
}

function StatCard({ label, value, total, icon, color }: StatCardProps) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <div className={`flex h-8 w-8 items-center justify-center rounded-lg ${color}`}>
          {icon}
        </div>
        <span className="text-xs text-muted-foreground">{pct}%</span>
      </div>
      <p className="mt-3 text-2xl font-bold text-foreground">{value.toLocaleString()}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

interface FunnelStep {
  label: string;
  value: number;
  color: string;
}

/**
 * Pure-CSS funnel chart: decreasing-width rounded bars.
 * Width is relative to the largest step (typically Sent) so we
 * always render a full bar at the top and proportional tails.
 */
function FunnelChart({ steps }: { steps: FunnelStep[] }) {
  const t = useTranslations('Broadcasts.detail');
  const max = Math.max(...steps.map((s) => s.value), 1);
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <h3 className="mb-4 text-sm font-medium text-foreground">{t('funnel')}</h3>
      <div className="space-y-2">
        {steps.map((step) => {
          const pctOfMax = Math.max(5, Math.round((step.value / max) * 100));
          const pctOfSent =
            steps[0].value > 0
              ? Math.round((step.value / steps[0].value) * 100)
              : 0;
          return (
            <div key={step.label} className="flex items-center gap-3">
              <span className="w-20 shrink-0 text-xs text-muted-foreground">
                {step.label}
              </span>
              <div className="relative h-7 flex-1 rounded-full bg-muted">
                <div
                  className={`h-7 rounded-full ${step.color} transition-[width] duration-500`}
                  style={{ width: `${pctOfMax}%` }}
                />
                <span className="absolute inset-0 flex items-center px-3 text-xs font-medium text-foreground">
                  {step.value.toLocaleString()}
                  <span className="ml-2 text-muted-foreground/80">
                    ({pctOfSent}%)
                  </span>
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
];

/**
 * CSV export helper — RFC 4180 quoting. Quote every field so
 * commas/newlines/quotes round-trip cleanly.
 */
function toCsv(rows: string[][]): string {
  const escape = (v: string) => `"${v.replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(escape).join(',')).join('\n');
}

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail');
  const tStatus = useTranslations('Broadcasts.status');
  const broadcastId = params.id as string;

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  const [recipients, setRecipients] = useState<BroadcastRecipient[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<RecipientStatus | 'all'>(
    'all',
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deliveryInFlight, setDeliveryInFlight] = useState(false);
  const [resumingScope, setResumingScope] = useState<
    'pending' | 'failed' | 'all' | null
  >(null);
  const [autoContinue, setAutoContinue] = useState(false);
  const [accountPausedReason, setAccountPausedReason] = useState<
    'rate_limit' | 'payment_issue' | null
  >(null);
  const [visibleCount, setVisibleCount] = useState(200);
  const autoRunRef = useRef<{
    scope: 'pending' | 'failed' | 'all';
    nextCursorId: string | null;
    startedAtMs: number;
  } | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const supabase = createClient();

      const { data: bc, error: bcError } = await supabase
        .from('broadcasts')
        .select('*')
        .eq('id', broadcastId)
        .single();

      if (bcError) throw bcError;
      setBroadcast(bc);
      setDeliveryInFlight(await isBroadcastDeliveryInFlight(supabase, broadcastId));

      const recs = await fetchAllPages<BroadcastRecipient>((from, to) =>
        supabase
          .from('broadcast_recipients')
          .select('*, contact:contacts(*)')
          .eq('broadcast_id', broadcastId)
          .order('created_at', { ascending: false })
          .order('id')
          .range(from, to),
      );
      setRecipients(recs);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('notFound'));
    } finally {
      setLoading(false);
    }
  }, [broadcastId, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (!broadcast) return;

    if (broadcast.status === 'sending') {
      const timer = setInterval(() => {
        void fetchData();
      }, 5_000);
      return () => clearInterval(timer);
    }

    if (broadcast.status === 'scheduled' && broadcast.scheduled_at) {
      const targetMs = new Date(broadcast.scheduled_at).getTime();
      if (!Number.isFinite(targetMs)) return;

      const fireDue = async () => {
        try {
          await fetch('/api/whatsapp/broadcast/process-due', { method: 'POST' });
        } catch {
          // Ignore transient network error
        }
        await fetchData();
      };

      const delay = targetMs - Date.now();
      if (delay <= 0) {
        void fireDue();
        return;
      }
      if (delay <= 24 * 60 * 60 * 1000) {
        const timer = setTimeout(() => {
          void fireDue();
        }, delay + 500);
        return () => clearTimeout(timer);
      }
    }
  }, [broadcast, fetchData]);

  const filteredRecipients = useMemo(
    () =>
      statusFilter === 'all'
        ? recipients
        : recipients.filter((r) => r.status === statusFilter),
    [recipients, statusFilter],
  );

  const failureSummary = useMemo(
    () => summarizeBroadcastFailures(recipients),
    [recipients],
  );
  const rateLimitFailCount = useMemo(
    () =>
      failureSummary
        .filter((g) => g.isRateLimit)
        .reduce((sum, g) => sum + g.count, 0),
    [failureSummary],
  );
  const paymentIssueFailCount = useMemo(
    () =>
      failureSummary
        .filter((g) => g.isPaymentIssue)
        .reduce((sum, g) => sum + g.count, 0),
    [failureSummary],
  );
  const retryableCount = useMemo(
    () =>
      recipients.filter(
        (r) => r.status === 'failed' && isRetryableFailure(r.error_message),
      ).length,
    [recipients],
  );
  const nonRetryableFailStats = useMemo(() => {
    let total = 0;
    let missingParam = 0;
    let undeliverable = 0;
    for (const r of recipients) {
      if (r.status !== 'failed') continue;
      const c = classifyBroadcastFailure(r.error_message);
      if (c.retryable) continue;
      total += 1;
      if (c.category === 'missing_parameter') missingParam += 1;
      else undeliverable += 1;
    }
    return { total, missingParam, undeliverable };
  }, [recipients]);

  useEffect(() => {
    setVisibleCount(200);
  }, [statusFilter]);

  function handleExport() {
    if (!broadcast) return;
    const header = [
      t('table.contact'),
      t('table.phone'),
      t('table.status'),
      t('table.sent'),
      t('table.delivered'),
      t('table.read'),
      t('table.error'),
    ];
    const rows = recipients.map((r) => [
      r.contact?.name ?? '',
      r.contact?.phone ?? '',
      r.status,
      r.sent_at ?? '',
      r.delivered_at ?? '',
      r.read_at ?? '',
      r.error_message ?? '',
    ]);
    const csv = toCsv([header, ...rows]);
    const safeName = broadcast.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  /**
   * Hand the leftovers to the server (issue #472).
   *
   * The wizard's send loop lives in the tab that started the campaign,
   * so navigating away strands the rest as 'pending' with the broadcast
   * stuck 'sending'. This is the recovery, and the same call retries
   * failed recipients.
   */
  const handleResume = useCallback(
    async (
      scope: 'pending' | 'failed' | 'all',
      options: {
        force?: boolean;
        enableAutoContinue?: boolean;
        afterId?: string | null;
      } = {},
    ) => {
      setResumingScope(scope);
      if (!options.afterId) {
        setAccountPausedReason(null);
      }
      if (options.enableAutoContinue) {
        autoRunRef.current = {
          scope,
          nextCursorId: null,
          startedAtMs: Date.now(),
        };
        setAutoContinue(true);
      }
      try {
        const res = await fetch(`/api/whatsapp/broadcast/${broadcastId}/resume`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope,
            force: options.force === true,
            ...(options.afterId ? { afterId: options.afterId } : {}),
          }),
        });
        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          autoRunRef.current = null;
          setAutoContinue(false);
          toast.error(
            t('toastResumeFailed', {
              error: payload?.error || `HTTP ${res.status}`,
            }),
          );
          return;
        }

        const nextCursorId =
          typeof payload.next_cursor_id === 'string' && payload.next_cursor_id
            ? payload.next_cursor_id
            : null;
        if (autoRunRef.current && (options.enableAutoContinue || options.afterId)) {
          autoRunRef.current = {
            ...autoRunRef.current,
            nextCursorId,
          };
          if (!nextCursorId) {
            setAutoContinue(false);
          }
        }

        if (payload.skipped_non_retryable > 0) {
          toast.success(
            payload.remaining > 0
              ? t('toastResumeStartedWithRemovedCapped', {
                  count: payload.resuming,
                  remaining: payload.remaining,
                  removed: payload.skipped_non_retryable,
                })
              : t('toastResumeStartedWithRemoved', {
                  count: payload.resuming,
                  removed: payload.skipped_non_retryable,
                }),
          );
        } else {
          toast.success(
            payload.remaining > 0
              ? t('toastResumeStartedCapped', {
                  count: payload.resuming,
                  remaining: payload.remaining,
                })
              : t('toastResumeStarted', { count: payload.resuming }),
          );
        }
        // Delivery runs server-side after the 202, so the counts here are
        // a snapshot — reload to pick up the first of it.
        await fetchData();
      } catch (err) {
        autoRunRef.current = null;
        setAutoContinue(false);
        toast.error(
          t('toastResumeFailed', {
            error: err instanceof Error ? err.message : t('unknownError'),
          }),
        );
      } finally {
        setResumingScope(null);
      }
    },
    [broadcastId, fetchData, t],
  );

  async function handleDelete() {
    setDeleting(true);
    const supabase = createClient();
    // broadcast_recipients cascades on broadcasts.id (migration 001), so a
    // single delete is sufficient — the aggregate trigger in migration 003
    // is defined on broadcast_recipients but fires only on its own row
    // changes, not on a cascaded drop of the parent row.
    const { error: delErr } = await supabase
      .from('broadcasts')
      .delete()
      .eq('id', broadcastId);
    setDeleting(false);
    if (delErr) {
      toast.error(t('toastFailedDelete', { error: delErr.message }));
      return;
    }
    toast.success(t('toastDeleted'));
    router.push('/broadcasts');
  }

  const pendingCount = useMemo(
    () => recipients.filter((r) => r.status === 'pending').length,
    [recipients],
  );

  useEffect(() => {
    if (!autoContinue || !broadcast || broadcast.status === 'scheduled') return;
    const activeRun = autoRunRef.current;
    if (!activeRun) {
      setAutoContinue(false);
      return;
    }

    let recentRateFails = 0;
    let recentPaymentFails = 0;
    for (const r of recipients) {
      if (r.status !== 'failed' || !r.sent_at) continue;
      const sentMs = Date.parse(r.sent_at);
      if (!Number.isFinite(sentMs) || sentMs < activeRun.startedAtMs) continue;
      if (isPaymentIssueError(r.error_message)) recentPaymentFails += 1;
      else if (isRateLimitError(r.error_message)) recentRateFails += 1;
    }

    if (recentPaymentFails >= 3) {
      autoRunRef.current = null;
      setAutoContinue(false);
      setAccountPausedReason('payment_issue');
      toast.error(t('paymentIssueAutoPaused'));
      return;
    }
    if (recentRateFails >= 5) {
      autoRunRef.current = null;
      setAutoContinue(false);
      setAccountPausedReason('rate_limit');
      toast.error(t('rateLimitAutoPaused'));
      return;
    }

    if (!deliveryInFlight && resumingScope === null) {
      if (!activeRun.nextCursorId) {
        autoRunRef.current = null;
        setAutoContinue(false);
        return;
      }
      const nextCursor = activeRun.nextCursorId;
      const nextScope = activeRun.scope;
      const timer = setTimeout(() => {
        void handleResume(nextScope, { afterId: nextCursor });
      }, 2000);
      return () => clearTimeout(timer);
    }
  }, [
    autoContinue,
    broadcast,
    deliveryInFlight,
    handleResume,
    recipients,
    resumingScope,
    t,
  ]);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !broadcast) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-2">
        <p className="text-sm text-red-400">{error ?? t('notFound')}</p>
        <Button variant="outline" onClick={() => router.push('/broadcasts')}>
          {t('backToBroadcasts')}
        </Button>
      </div>
    );
  }

  const status = getBroadcastStatus(broadcast.status);

  const unfinishedCount = pendingCount + retryableCount;
  const totalCount = recipients.length || broadcast.total_recipients;
  const processedCount = Math.max(0, totalCount - pendingCount);
  // A campaign whose tab or serverless pass stopped sits in 'sending' with
  // recipients still pending. Name that state rather than leaving a stuck spinner.
  const isStalled = broadcast.status === 'sending' && pendingCount > 0;
  const lockAgeMs = broadcast.delivery_locked_at
    ? Date.now() - Date.parse(broadcast.delivery_locked_at)
    : 0;
  const canForceUnlock = deliveryInFlight && Number.isFinite(lockAgeMs) && lockAgeMs >= 6 * 60 * 1000;

  const funnelSteps: FunnelStep[] = [
    { label: t('stats.sent'), value: broadcast.sent_count, color: 'bg-primary' },
    { label: t('stats.delivered'), value: broadcast.delivered_count, color: 'bg-teal-500' },
    { label: t('stats.read'), value: broadcast.read_count, color: 'bg-blue-500' },
    { label: t('stats.replied'), value: broadcast.replied_count, color: 'bg-indigo-500' },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-4">
          <Button
            variant="outline"
            size="icon"
            onClick={() => router.push('/broadcasts')}
            className="border-border"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <div className="flex items-center gap-3">
              <h1 className="text-2xl font-bold text-foreground">{broadcast.name}</h1>
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${status.classes}`}
              >
                {tStatus(status.label)}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
              <span>{t('template', { name: broadcast.template_name })}</span>
              <span>-</span>
              <span>
                {t('createdAt', { date: new Date(broadcast.created_at).toLocaleDateString() })}
              </span>
              {broadcast.scheduled_at && (
                <>
                  <span>-</span>
                  <span className="inline-flex items-center gap-1 text-blue-400">
                    <CalendarClock className="h-3.5 w-3.5" />
                    {t('scheduledFor', {
                      date: new Date(broadcast.scheduled_at).toLocaleString(undefined, {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                      }),
                    })}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Delete — inline-confirm pattern matches the pipeline-settings
            "Delete Pipeline" flow. Mid-send broadcasts can't be deleted
            because orphaning in-flight Meta messages would leave the
            funnel inconsistent. */}
        {confirmDelete ? (
          <div className="flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-sm">
            <span className="text-red-300">{t('deletePrompt')}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDelete(false)}
              disabled={deleting}
              className="h-7 border-border bg-transparent text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              onClick={handleDelete}
              disabled={deleting}
              className="h-7 bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
            >
              {deleting ? t('deleting') : t('confirm')}
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={broadcast.status === 'sending'}
            onClick={() => setConfirmDelete(true)}
            title={
              broadcast.status === 'sending'
                ? t('cannotDeleteSending')
                : t('deleteHover')
            }
            className="border-red-500/30 bg-transparent text-red-400 hover:bg-red-500/10 disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t('delete')}
          </Button>
        )}
      </div>

      {broadcast.status === 'scheduled' && broadcast.scheduled_at && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-500/30 bg-blue-500/10 p-4">
          <div className="text-sm">
            <p className="flex items-center gap-2 font-medium text-foreground">
              <CalendarClock className="h-4 w-4 text-blue-400" />
              {t('scheduledBannerTitle')}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {t('scheduledBannerHint', {
                date: new Date(broadcast.scheduled_at).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                }),
                count: pendingCount || broadcast.total_recipients,
              })}
            </p>
          </div>
          {pendingCount > 0 && (
            <Button
              size="sm"
              onClick={() => handleResume('pending')}
              disabled={resumingScope !== null}
            >
              {resumingScope === 'pending' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              {t('sendNowAction')}
            </Button>
          )}
        </div>
      )}

      {/* Resume / retry (issue #472). Always rendered when recipients remain
          pending or failed (except future scheduled campaigns). */}
      {broadcast.status !== 'scheduled' && (pendingCount > 0 || retryableCount > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
          <div className="text-sm">
            <p className="font-medium text-foreground">
              {deliveryInFlight
                ? t('sendingBatchTitle')
                : isStalled
                  ? t('resumeStalledTitle')
                  : t('resumeTitle')}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {pendingCount > 0
                ? t('resumeStoppedAtHint', {
                    processed: processedCount.toLocaleString(),
                    total: totalCount.toLocaleString(),
                    pending: pendingCount.toLocaleString(),
                  })
                : t('resumeHint', { count: retryableCount })}
            </p>
            {nonRetryableFailStats.total > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('nonRetryableRemovedHint', {
                  count: nonRetryableFailStats.total.toLocaleString(),
                  undeliverable: nonRetryableFailStats.undeliverable.toLocaleString(),
                  missingParam: nonRetryableFailStats.missingParam.toLocaleString(),
                })}
              </p>
            )}
            {accountPausedReason === 'rate_limit' && (
              <p className="mt-1 text-xs text-amber-400">
                {t('rateLimitAutoPaused')}
              </p>
            )}
            {accountPausedReason === 'payment_issue' && (
              <p className="mt-1 text-xs text-amber-400">
                {t('paymentIssueAutoPaused')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {autoContinue && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  autoRunRef.current = null;
                  setAutoContinue(false);
                }}
                className="border-amber-500/40 text-amber-300 hover:bg-amber-500/10"
              >
                <Pause className="h-3.5 w-3.5" />
                {t('pauseAutoResume')}
              </Button>
            )}
            {deliveryInFlight && canForceUnlock && pendingCount > 0 && (
              <Button
                size="sm"
                onClick={() =>
                  handleResume('pending', {
                    force: true,
                    enableAutoContinue: pendingCount > 250,
                  })
                }
                disabled={resumingScope !== null}
              >
                {resumingScope === 'pending' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Unlock className="h-3.5 w-3.5" />
                )}
                {t('unlockAndResume', { count: pendingCount })}
              </Button>
            )}
            {!deliveryInFlight && pendingCount > 0 && (
              <Button
                size="sm"
                onClick={() =>
                  handleResume('pending', {
                    enableAutoContinue: pendingCount > 250,
                  })
                }
                disabled={resumingScope !== null}
              >
                {resumingScope === 'pending' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PlayCircle className="h-3.5 w-3.5" />
                )}
                {t('resumePending', { count: pendingCount })}
              </Button>
            )}
            {!deliveryInFlight && retryableCount > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  handleResume('failed', {
                    enableAutoContinue: true,
                  })
                }
                disabled={resumingScope !== null}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                {resumingScope === 'failed' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                {t('retryFailed', { count: retryableCount })}
              </Button>
            )}
            {!deliveryInFlight && pendingCount > 0 && retryableCount > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  handleResume('all', {
                    enableAutoContinue: true,
                  })
                }
                disabled={resumingScope !== null}
              >
                {resumingScope === 'all' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                {t('resendAllUnfinished', { count: unfinishedCount })}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Stats — 6 cards: Total / Sent / Delivered / Read / Replied / Failed */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <StatCard
          label={t('stats.totalRecipients')}
          value={broadcast.total_recipients}
          total={broadcast.total_recipients}
          icon={<Users className="h-4 w-4" />}
          color="bg-muted text-muted-foreground"
        />
        <StatCard
          label={t('stats.sent')}
          value={broadcast.sent_count}
          total={broadcast.total_recipients}
          icon={<Send className="h-4 w-4" />}
          color="bg-primary/10 text-primary"
        />
        <StatCard
          label={t('stats.delivered')}
          value={broadcast.delivered_count}
          total={broadcast.total_recipients}
          icon={<CheckCheck className="h-4 w-4" />}
          color="bg-teal-500/10 text-teal-400"
        />
        <StatCard
          label={t('stats.read')}
          value={broadcast.read_count}
          total={broadcast.total_recipients}
          icon={<Eye className="h-4 w-4" />}
          color="bg-blue-500/10 text-blue-400"
        />
        <StatCard
          label={t('stats.replied')}
          value={broadcast.replied_count}
          total={broadcast.total_recipients}
          icon={<MessageCircle className="h-4 w-4" />}
          color="bg-indigo-500/10 text-indigo-400"
        />
        <StatCard
          label={t('stats.failed')}
          value={broadcast.failed_count}
          total={broadcast.total_recipients}
          icon={<AlertCircle className="h-4 w-4" />}
          color="bg-red-500/10 text-red-400"
        />
      </div>

      <FunnelChart steps={funnelSteps} />

      {failureSummary.length > 0 && (
        <div className="rounded-xl border border-red-500/20 bg-red-500/5 p-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-sm font-medium text-foreground">
                {t('failureBreakdownTitle')}
              </p>
              {paymentIssueFailCount > 0 && (
                <p className="text-xs text-amber-300">
                  {t('paymentIssueExplanation', {
                    count: paymentIssueFailCount.toLocaleString(),
                  })}
                </p>
              )}
              {rateLimitFailCount > 0 && (
                <p className="text-xs text-amber-300">
                  {t('rateLimitExplanation', {
                    count: rateLimitFailCount.toLocaleString(),
                  })}
                </p>
              )}
              {nonRetryableFailStats.total > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('nonRetryableRemovedHint', {
                    count: nonRetryableFailStats.total.toLocaleString(),
                    undeliverable: nonRetryableFailStats.undeliverable.toLocaleString(),
                    missingParam: nonRetryableFailStats.missingParam.toLocaleString(),
                  })}
                </p>
              )}
              <ul className="space-y-1 text-xs text-muted-foreground">
                {failureSummary.map((item) => (
                  <li key={item.error} className="flex items-start gap-2">
                    <span className="inline-flex shrink-0 items-center rounded bg-red-500/15 px-1.5 py-0.5 font-mono font-semibold text-red-300">
                      {item.count.toLocaleString()}
                    </span>
                    <span className="break-words text-foreground/90">{item.error}</span>
                    <span
                      className={`ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        item.retryable
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-muted text-muted-foreground'
                      }`}
                    >
                      {item.retryable ? t('retryableBadge') : t('removedFromRetryBadge')}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* Recipients Table */}
      <div className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <h2 className="text-sm font-medium text-foreground">
            {statusFilter !== 'all'
              ? t('recipientsHeader', { filtered: filteredRecipients.length, total: recipients.length })
              : t('recipientsHeaderAll', { total: recipients.length })}
          </h2>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="outline"
                    size="sm"
                    className="border-border text-muted-foreground hover:bg-muted"
                  />
                }
              >
                <Filter className="h-3.5 w-3.5" />
                {statusFilter === 'all'
                  ? t('allStatuses')
                  : tStatus(getRecipientStatus(statusFilter).label)}
                <ChevronDown className="h-3 w-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent className="border-border bg-popover">
                <DropdownMenuItem
                  onClick={() => setStatusFilter('all')}
                  className={
                    statusFilter === 'all' ? 'text-primary' : 'text-popover-foreground'
                  }
                >
                  {t('allStatuses')}
                </DropdownMenuItem>
                {RECIPIENT_STATUSES.map((s) => (
                  <DropdownMenuItem
                    key={s}
                    onClick={() => setStatusFilter(s)}
                    className={
                      statusFilter === s
                        ? 'text-primary'
                        : 'text-popover-foreground'
                    }
                  >
                    {tStatus(getRecipientStatus(s).label)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={recipients.length === 0}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <Download className="h-3.5 w-3.5" />
              {t('exportCsv')}
            </Button>
          </div>
        </div>

        {filteredRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <p className="text-sm text-muted-foreground">
              {recipients.length === 0
                ? t('noRecipients')
                : t('noRecipientsFilter')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="text-muted-foreground">{t('table.contact')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.phone')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.status')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.sent')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.delivered')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.read')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('table.error')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRecipients.slice(0, visibleCount).map((recipient) => {
                  const rStatus = getRecipientStatus(recipient.status);
                  return (
                    <TableRow key={recipient.id} className="border-border">
                      <TableCell className="font-medium text-foreground">
                        {recipient.contact?.name ?? t('unknownContact')}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.contact?.phone ?? '-'}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {tStatus(rStatus.label)}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.sent_at
                          ? new Date(recipient.sent_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.delivered_at
                          ? new Date(recipient.delivered_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.read_at
                          ? new Date(recipient.read_at).toLocaleString()
                          : '-'}
                      </TableCell>
                      <TableCell className="max-w-xs truncate text-xs text-red-400">
                        {recipient.error_message ?? '-'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {filteredRecipients.length > visibleCount && (
              <div className="flex items-center justify-center border-t border-border p-3">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setVisibleCount((prev) => prev + 200)}
                  className="border-border text-muted-foreground hover:bg-muted"
                >
                  {t('showMoreRecipients', {
                    remaining: (filteredRecipients.length - visibleCount).toLocaleString(),
                  })}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
