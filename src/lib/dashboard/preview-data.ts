import type { Deal, Pipeline, PipelineStage } from '@/types'
import type { DashboardOverview, OverviewRange, SeriesPoint } from './overview'
import type { ActivityItem } from './types'

function formatLocalDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function buildSeries(days: OverviewRange, now: number): SeriesPoint[] {
  if (days === 1) {
    const today = formatLocalDate(new Date(now))
    return Array.from({ length: 24 }, (_, hour) => {
      const hh = String(hour).padStart(2, '0')
      const active = hour >= 8 && hour <= 20
      const incoming = active ? 8 + ((hour * 5) % 14) : 1 + (hour % 3)
      const outgoing = active ? 9 + ((hour * 4) % 12) : 1 + (hour % 2)
      return {
        t: `${today}T${hh}:00`,
        incoming,
        outgoing,
        newConversations: active ? 2 + (hour % 4) : 0,
        resolved: active ? 2 + ((hour + 1) % 3) : 0,
        dealsWon: hour === 11 || hour === 16 ? 1 : 0,
      }
    })
  }

  return Array.from({ length: days }, (_, i) => {
    const d = new Date(now - (days - 1 - i) * 86_400_000)
    const incoming = 42 + ((i * 13) % 38)
    const outgoing = 48 + ((i * 11) % 34)
    return {
      t: formatLocalDate(d),
      incoming,
      outgoing,
      newConversations: 10 + ((i * 3) % 12),
      resolved: 9 + ((i * 5) % 11),
      dealsWon: i % 3 === 0 ? 2 : 1,
    }
  })
}

/**
 * Sample dashboard overview used strictly in dev preview mode when Supabase is
 * not configured yet.
 */
export function buildPreviewOverview(days: OverviewRange, timeZone: string): DashboardOverview {
  const now = Date.now()
  const periodStart = new Date(now - days * 86_400_000).toISOString()
  const previousStart = new Date(now - days * 2 * 86_400_000).toISOString()
  const scale = days === 1 ? 0.2 : days / 7

  return {
    generatedAt: new Date(now).toISOString(),
    timeZone,
    days,
    unit: days === 1 ? 'hour' : 'day',
    periodStart,
    previousStart,
    previousEnd: periodStart,
    replyTargetMinutes: 15,
    attention: {
      waiting: 4,
      oldestWaitingSince: new Date(now - 28 * 60_000).toISOString(),
      waitingOverTarget: 1,
      unassigned: 2,
      windowsClosing: 1,
      failed: 0,
      failedMessages: [],
      queue: [
        {
          conversationId: 'preview-conv-1',
          contactName: 'Ananya Sharma',
          contactPhone: '+91 98201 44210',
          avatarUrl: null,
          preview: 'Can you share the updated pricing for 10 seats?',
          waitingSince: new Date(now - 28 * 60_000).toISOString(),
          windowClosesAt: new Date(now + 110 * 60_000).toISOString(),
          assignedAgentId: null,
          handedOff: true,
        },
        {
          conversationId: 'preview-conv-2',
          contactName: 'Liam Carter',
          contactPhone: '+1 415 555 0148',
          avatarUrl: null,
          preview: 'Thanks! Looking forward to the onboarding call.',
          waitingSince: new Date(now - 9 * 60_000).toISOString(),
          windowClosesAt: new Date(now + 18 * 3600_000).toISOString(),
          assignedAgentId: 'preview-user',
          handedOff: false,
        },
      ],
    },
    replies: {
      medianHuman: 6.4,
      medianHumanPrevious: 8.1,
      team: [
        {
          userId: 'preview-user',
          name: 'Preview User',
          avatarUrl: null,
          role: 'owner',
          presence: 'online',
          lastSeenAt: new Date(now).toISOString(),
          open: 5,
          replies: Math.round(64 * scale),
          medianMinutes: 5.8,
        },
        {
          userId: 'preview-agent-2',
          name: 'Maya Patel',
          avatarUrl: null,
          role: 'agent',
          presence: 'online',
          lastSeenAt: new Date(now - 2 * 60_000).toISOString(),
          open: 3,
          replies: Math.round(49 * scale),
          medianMinutes: 7.2,
        },
      ],
      ai: { replies: Math.round(38 * scale), medianMinutes: 0.4 },
    },
    volume: {
      series: buildSeries(days, now),
      hourly: [
        2, 1, 1, 0, 1, 2, 4, 9, 18, 29, 36, 41,
        34, 31, 38, 44, 39, 32, 24, 16, 11, 7, 4, 3,
      ],
    },
    kpis: {
      newConversations: Math.round(92 * scale),
      newConversationsPrevious: Math.round(78 * scale),
      resolved: Math.round(81 * scale),
      resolvedPrevious: Math.round(70 * scale),
      dealsWon: Math.max(1, Math.round(14 * scale)),
      dealsWonPrevious: Math.max(1, Math.round(11 * scale)),
      dealsWonValue: Math.round(18450 * scale),
      broadcastDelivered: Math.round(1240 * scale),
      broadcastRead: Math.round(980 * scale),
      broadcastDeliveredPrevious: Math.round(1050 * scale),
      broadcastReadPrevious: Math.round(790 * scale),
    },
    pipeline: {
      pipelines: [{ id: 'preview-pipe-1', name: 'Sales Pipeline' }],
      stages: [
        { id: 's1', pipelineId: 'preview-pipe-1', name: 'New Lead', color: '#6366f1', dealCount: 14, totalValue: 11200 },
        { id: 's2', pipelineId: 'preview-pipe-1', name: 'Qualified', color: '#0ea5e9', dealCount: 9, totalValue: 15800 },
        { id: 's3', pipelineId: 'preview-pipe-1', name: 'Proposal', color: '#f59e0b', dealCount: 6, totalValue: 14400 },
        { id: 's4', pipelineId: 'preview-pipe-1', name: 'Won', color: '#10b981', dealCount: 14, totalValue: 18450 },
      ],
      stats: [
        { pipelineId: 'preview-pipe-1', won: 14, lost: 3, avgDaysToWin: 5.2, idleDeals: 2 },
      ],
    },
    campaigns: {
      latestBroadcast: {
        id: 'preview-broadcast-1',
        name: 'Spring Product Launch',
        status: 'sent',
        at: new Date(now - 2 * 86_400_000).toISOString(),
        recipients: 1280,
        delivered: 1240,
        read: 980,
        replied: 142,
        failed: 40,
      },
      automationRuns: Math.round(312 * scale),
      automationFailed: 2,
      flowFailed: 0,
      topFailingFlow: null,
      templatesApproved: 8,
      templatesRejected: 0,
    },
    setup: {
      whatsappConnected: true,
      hasContacts: true,
      hasApprovedTemplate: true,
      memberCount: 2,
      hasConversations: true,
    },
  }
}

export function buildPreviewActivity(limit = 20): ActivityItem[] {
  const now = Date.now()
  const items: ActivityItem[] = [
    {
      id: 'preview-act-1',
      kind: 'message',
      text: 'New message from Ananya Sharma',
      at: new Date(now - 12 * 60_000).toISOString(),
      href: '/inbox',
    },
    {
      id: 'preview-act-2',
      kind: 'deal',
      text: 'Acme Annual Plan moved to Proposal',
      at: new Date(now - 45 * 60_000).toISOString(),
      href: '/pipelines',
    },
    {
      id: 'preview-act-3',
      kind: 'contact',
      text: 'Added contact Liam Carter',
      at: new Date(now - 2 * 3600_000).toISOString(),
      href: '/contacts',
    },
    {
      id: 'preview-act-4',
      kind: 'automation',
      text: 'Welcome Auto-Reply triggered for +91 98201 44210',
      at: new Date(now - 4 * 3600_000).toISOString(),
      href: '/automations',
    },
    {
      id: 'preview-act-5',
      kind: 'broadcast',
      text: 'Spring Product Launch sent to 1,280 recipients',
      at: new Date(now - 2 * 86_400_000).toISOString(),
      href: '/broadcasts',
    },
  ]
  return items.slice(0, limit)
}

export function buildPreviewPipelinesData(): {
  pipelines: Pipeline[]
  stages: PipelineStage[]
  deals: Deal[]
} {
  const createdAt = '2026-01-15T10:00:00.000Z'
  const pipelineId = 'preview-pipe-1'

  const pipelines: Pipeline[] = [
    {
      id: pipelineId,
      user_id: 'preview-user',
      name: 'Sales Pipeline',
      created_at: createdAt,
    },
  ]

  const stages: PipelineStage[] = [
    { id: 's1', pipeline_id: pipelineId, name: 'New Lead', position: 0, color: '#3b82f6', created_at: createdAt },
    { id: 's2', pipeline_id: pipelineId, name: 'Qualified', position: 1, color: '#eab308', created_at: createdAt },
    { id: 's3', pipeline_id: pipelineId, name: 'Proposal Sent', position: 2, color: '#f97316', created_at: createdAt },
    { id: 's4', pipeline_id: pipelineId, name: 'Negotiation', position: 3, color: '#8b5cf6', created_at: createdAt },
    { id: 's5', pipeline_id: pipelineId, name: 'Won', position: 4, color: '#22c55e', created_at: createdAt },
  ]

  const deals: Deal[] = [
    {
      id: 'preview-deal-1',
      user_id: 'preview-user',
      pipeline_id: pipelineId,
      stage_id: 's1',
      contact_id: 'preview-contact-1',
      title: 'Apex Retail — 10 Seats',
      value: 2400,
      currency: 'USD',
      status: 'open',
      created_at: createdAt,
      contact: {
        id: 'preview-contact-1',
        user_id: 'preview-user',
        account_id: 'preview-account',
        phone: '+91 98201 44210',
        name: 'Ananya Sharma',
        company: 'Apex Retail',
        created_at: createdAt,
        updated_at: createdAt,
      },
    },
    {
      id: 'preview-deal-2',
      user_id: 'preview-user',
      pipeline_id: pipelineId,
      stage_id: 's2',
      contact_id: 'preview-contact-2',
      title: 'Northstar Onboarding',
      value: 5200,
      currency: 'USD',
      status: 'open',
      created_at: createdAt,
      contact: {
        id: 'preview-contact-2',
        user_id: 'preview-user',
        account_id: 'preview-account',
        phone: '+1 415 555 0148',
        name: 'Liam Carter',
        company: 'Northstar Labs',
        created_at: createdAt,
        updated_at: createdAt,
      },
    },
    {
      id: 'preview-deal-3',
      user_id: 'preview-user',
      pipeline_id: pipelineId,
      stage_id: 's3',
      contact_id: 'preview-contact-3',
      title: 'Acme Annual Plan',
      value: 9600,
      currency: 'USD',
      status: 'open',
      created_at: createdAt,
      contact: {
        id: 'preview-contact-3',
        user_id: 'preview-user',
        account_id: 'preview-account',
        phone: '+44 7700 900123',
        name: 'Elena Rostova',
        company: 'Acme Corp',
        created_at: createdAt,
        updated_at: createdAt,
      },
    },
    {
      id: 'preview-deal-4',
      user_id: 'preview-user',
      pipeline_id: pipelineId,
      stage_id: 's5',
      contact_id: 'preview-contact-4',
      title: 'Horizon Enterprise Rollout',
      value: 18450,
      currency: 'USD',
      status: 'won',
      created_at: createdAt,
      contact: {
        id: 'preview-contact-4',
        user_id: 'preview-user',
        account_id: 'preview-account',
        phone: '+1 212 555 0199',
        name: 'Marcus Chen',
        company: 'Horizon Media',
        created_at: createdAt,
        updated_at: createdAt,
      },
    },
  ]

  return { pipelines, stages, deals }
}
