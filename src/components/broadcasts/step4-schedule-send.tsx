'use client';

import { useEffect, useState } from 'react';
import { countAudience, type AudienceConfig } from '@/lib/broadcast-audience';
import { createClient } from '@/lib/supabase/client';
import { MessageTemplate } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import {
  ArrowLeft,
  CalendarClock,
  Loader2,
  Save,
  Send,
  Users,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

interface Step4Props {
  name: string;
  onNameChange: (name: string) => void;
  template: MessageTemplate;
  audience: AudienceConfig;
  scheduledAt: string | null;
  onScheduledAtChange: (isoOrNull: string | null) => void;
  onSend: () => void;
  onSaveDraft?: () => void;
  onBack: () => void;
  isProcessing: boolean;
  progress: number;
}

function pad2(v: number): string {
  return String(v).padStart(2, '0');
}

function toLocalDateStr(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toLocalTimeStr(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function combineLocalDateTimeToIso(dateStr: string, timeStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }
  const dt = new Date(`${dateStr}T${timeStr}:00`);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

export function Step4ScheduleSend({
  name,
  onNameChange,
  template,
  audience,
  scheduledAt,
  onScheduledAtChange,
  onSend,
  onSaveDraft,
  onBack,
  isProcessing,
  progress,
}: Step4Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [showConfirm, setShowConfirm] = useState(false);
  const [estimatedReach, setEstimatedReach] = useState<number>(0);
  const [loadingReach, setLoadingReach] = useState(true);

  const [timingMode, setTimingMode] = useState<'now' | 'schedule'>(() =>
    scheduledAt ? 'schedule' : 'now',
  );
  const [scheduleDate, setScheduleDate] = useState<string>(() => {
    if (scheduledAt) return toLocalDateStr(new Date(scheduledAt));
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return toLocalDateStr(d);
  });
  const [scheduleTime, setScheduleTime] = useState<string>(() => {
    if (scheduledAt) return toLocalTimeStr(new Date(scheduledAt));
    return '10:00';
  });

  useEffect(() => {
    async function calculateReach() {
      setLoadingReach(true);
      try {
        setEstimatedReach((await countAudience(createClient(), audience)) ?? 0);
      } catch {
        setEstimatedReach(0);
      } finally {
        setLoadingReach(false);
      }
    }

    calculateReach();
  }, [audience]);

  const resolvedScheduleIso =
    timingMode === 'schedule'
      ? combineLocalDateTimeToIso(scheduleDate, scheduleTime)
      : null;
  const isScheduleValid =
    timingMode === 'now' ||
    (resolvedScheduleIso !== null &&
      new Date(resolvedScheduleIso).getTime() > Date.now());

  function switchTiming(next: 'now' | 'schedule') {
    setTimingMode(next);
    if (next === 'now') {
      onScheduledAtChange(null);
    } else {
      onScheduledAtChange(combineLocalDateTimeToIso(scheduleDate, scheduleTime));
    }
  }

  function updateDateTime(nextDate: string, nextTime: string) {
    setScheduleDate(nextDate);
    setScheduleTime(nextTime);
    if (timingMode === 'schedule') {
      onScheduledAtChange(combineLocalDateTimeToIso(nextDate, nextTime));
    }
  }

  function applyPreset(preset: '1h' | 'tomorrow10' | '2d' | '7d') {
    const target = new Date();
    if (preset === '1h') {
      target.setHours(target.getHours() + 1);
    } else if (preset === 'tomorrow10') {
      target.setDate(target.getDate() + 1);
      target.setHours(10, 0, 0, 0);
    } else if (preset === '2d') {
      target.setDate(target.getDate() + 2);
      target.setHours(10, 0, 0, 0);
    } else {
      target.setDate(target.getDate() + 7);
      target.setHours(10, 0, 0, 0);
    }
    const nextDate = toLocalDateStr(target);
    const nextTime = toLocalTimeStr(target);
    setTimingMode('schedule');
    setScheduleDate(nextDate);
    setScheduleTime(nextTime);
    onScheduledAtChange(target.toISOString());
  }

  const formattedSchedule = resolvedScheduleIso
    ? new Date(resolvedScheduleIso).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '';

  const audienceLabel =
    audience.type === 'all'
      ? t('scheduleSend.audienceAll')
      : audience.type === 'tags'
        ? t('scheduleSend.audienceTags')
        : audience.type === 'csv'
          ? t('scheduleSend.audienceCsv')
          : t('scheduleSend.audienceField');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('scheduleSend.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('scheduleSend.subtitle')}
        </p>
      </div>

      {/* Broadcast Name */}
      <div>
        <label className="mb-1.5 block text-sm font-medium text-foreground">{t('scheduleSend.broadcastName')}</label>
        <Input
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={t('scheduleSend.broadcastNamePlaceholder')}
          className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* When to Send */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <label className="block text-sm font-medium text-foreground">
          {t('scheduleSend.timingLabel')}
        </label>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant={timingMode === 'now' ? 'default' : 'outline'}
            onClick={() => switchTiming('now')}
          >
            <Send className="mr-1.5 h-3.5 w-3.5" />
            {t('scheduleSend.timingNow')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={timingMode === 'schedule' ? 'default' : 'outline'}
            onClick={() => switchTiming('schedule')}
          >
            <CalendarClock className="mr-1.5 h-3.5 w-3.5" />
            {t('scheduleSend.timingSchedule')}
          </Button>
        </div>

        {timingMode === 'schedule' && (
          <div className="space-y-3 pt-1">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">
                  {t('scheduleSend.dateLabel')}
                </label>
                <Input
                  type="date"
                  min={toLocalDateStr(new Date())}
                  value={scheduleDate}
                  onChange={(e) => updateDateTime(e.target.value, scheduleTime)}
                  className="border-border bg-muted text-foreground"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">
                  {t('scheduleSend.timeLabel')}
                </label>
                <Input
                  type="time"
                  value={scheduleTime}
                  onChange={(e) => updateDateTime(scheduleDate, e.target.value)}
                  className="border-border bg-muted text-foreground"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: '1h', label: t('scheduleSend.presetPlus1Hour') },
                  { id: 'tomorrow10', label: t('scheduleSend.presetTomorrow10Am') },
                  { id: '2d', label: t('scheduleSend.presetPlus2Days') },
                  { id: '7d', label: t('scheduleSend.presetPlus1Week') },
                ] as const
              ).map((p) => (
                <Button
                  key={p.id}
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => applyPreset(p.id)}
                >
                  {p.label}
                </Button>
              ))}
            </div>

            {!isScheduleValid && (
              <p className="text-xs text-destructive">
                {t('scheduleSend.scheduleInvalidPast')}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Summary Card */}
      <div className="rounded-xl border border-border bg-card/50 p-4 space-y-3">
        <p className="text-sm font-medium text-foreground">{t('scheduleSend.summary')}</p>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.template')}</p>
            <p className="text-foreground">{template.name}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.audience')}</p>
            <p className="text-foreground">{audienceLabel}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.estimatedReach')}</p>
            <div className="flex items-center gap-1.5">
              {loadingReach ? (
                <Loader2 className="h-3 w-3 animate-spin text-primary" />
              ) : (
                <>
                  <Users className="h-3.5 w-3.5 text-primary" />
                  <p className="font-medium text-foreground">{estimatedReach.toLocaleString()}</p>
                </>
              )}
            </div>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('scheduleSend.language')}</p>
            <p className="text-foreground">{template.language ?? 'en_US'}</p>
          </div>
          {timingMode === 'schedule' && formattedSchedule && (
            <div className="col-span-2">
              <p className="text-xs text-muted-foreground">{t('scheduleSend.scheduledForLabel')}</p>
              <p className="font-medium text-primary">{formattedSchedule}</p>
            </div>
          )}
        </div>
      </div>

      {/* Processing overlay */}
      {isProcessing && (
        <div className="rounded-xl border border-primary/20 bg-primary/5 p-4">
          <div className="mb-2 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <p className="text-sm font-medium text-foreground">
                {timingMode === 'schedule'
                  ? t('scheduleSend.scheduling')
                  : t('scheduleSend.sending')}
              </p>
            </div>
            <span className="text-xs font-medium text-primary">{progress}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-muted">
            <div
              className="h-1.5 rounded-full bg-primary transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          disabled={isProcessing}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>

        <div className="flex items-center gap-2">
          {onSaveDraft && (
            <Button
              variant="outline"
              onClick={onSaveDraft}
              disabled={!name.trim() || isProcessing}
              className="border-border text-muted-foreground hover:bg-muted disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {t('scheduleSend.saveDraft')}
            </Button>
          )}

          <Dialog open={showConfirm} onOpenChange={setShowConfirm}>
            <DialogTrigger
              render={
                <Button
                  disabled={!name.trim() || !isScheduleValid || isProcessing}
                  className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                />
              }
            >
              {timingMode === 'schedule' ? (
                <CalendarClock className="h-4 w-4" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              {timingMode === 'schedule'
                ? t('scheduleSend.scheduleBtn')
                : t('scheduleSend.sendNow')}
            </DialogTrigger>
            <DialogContent className="border-border bg-popover sm:max-w-md">
              <DialogHeader>
                <DialogTitle className="text-popover-foreground">
                  {timingMode === 'schedule'
                    ? t('scheduleSend.confirmScheduleTitle')
                    : t('scheduleSend.confirmTitle')}
                </DialogTitle>
                <DialogDescription className="text-muted-foreground">
                  {timingMode === 'schedule'
                    ? t.rich('scheduleSend.confirmScheduleDesc', {
                        date: formattedSchedule,
                        count: estimatedReach,
                        template: template.name,
                        b: (chunks) => (
                          <span className="font-medium text-popover-foreground">{chunks}</span>
                        ),
                      })
                    : t.rich('scheduleSend.confirmDesc', {
                        count: estimatedReach,
                        template: template.name,
                        b: (chunks) => (
                          <span className="font-medium text-popover-foreground">{chunks}</span>
                        ),
                      })}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => setShowConfirm(false)}
                  className="border-border text-muted-foreground"
                >
                  {t('cancel')}
                </Button>
                <Button
                  onClick={() => {
                    setShowConfirm(false);
                    onSend();
                  }}
                  className="bg-primary text-primary-foreground hover:bg-primary/90"
                >
                  {timingMode === 'schedule' ? (
                    <CalendarClock className="h-4 w-4" />
                  ) : (
                    <Send className="h-4 w-4" />
                  )}
                  {timingMode === 'schedule'
                    ? t('scheduleSend.scheduleBtn')
                    : t('scheduleSend.sendNow')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>
    </div>
  );
}
