"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Calendar,
  Camera,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Share2,
  Trash2,
  Upload,
  AlertCircle,
  CheckCircle2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { GatedButton } from "@/components/ui/gated-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/hooks/use-auth";
import { uploadAccountMedia } from "@/lib/storage/upload-media";

type SocialPlatform = "facebook" | "instagram";
type PostMode = "text" | "photo" | "video";
type TimingMode = "now" | "schedule";

interface DraftPost {
  localId: string;
  platforms: SocialPlatform[];
  mode: PostMode;
  message: string;
  link: string;
  imageUrls: string[];
  pendingUrlInput: string;
  videoUrl: string;
  videoTitle: string;
  caption: string;
  timing: TimingMode;
  scheduleDate: string;
  scheduleTime: string;
  uploading: boolean;
}

interface SocialConnectionsStatus {
  facebook: {
    connected: boolean;
    pageId?: string;
    pageName?: string;
    error?: string;
  };
  instagram: {
    connected: boolean;
    accountId?: string;
    username?: string;
    missingReason?: string;
  };
}

interface RemoteFacebookPost {
  id: string;
  message: string;
  createdAt?: string;
  scheduledFor?: string;
  imageUrl?: string;
  imageUrls?: string[];
  mediaType?: "text" | "photo" | "video";
  permalinkUrl?: string;
  status: "scheduled" | "published";
}

interface CrmSocialPostRow {
  id: string;
  platform: SocialPlatform;
  post_type: PostMode;
  message: string | null;
  link_url: string | null;
  image_url: string | null;
  image_urls?: string[] | null;
  status: "scheduled" | "published" | "failed";
  scheduled_for: string | null;
  published_at: string | null;
  meta_post_id: string | null;
  permalink_url: string | null;
  error_message: string | null;
  created_at: string;
}

interface BatchItemResult {
  index: number;
  platform: SocialPlatform;
  ok: boolean;
  id?: string;
  post_id?: string;
  permalink?: string;
  scheduled?: boolean;
  scheduled_for?: string;
  error?: string;
}

interface QueueDisplayItem {
  key: string;
  source: "facebook" | "crm";
  actionId: string;
  platform: SocialPlatform;
  postType?: PostMode;
  status: "scheduled" | "published" | "failed";
  message: string;
  imageUrl?: string;
  imageUrls?: string[];
  permalinkUrl?: string;
  scheduledFor?: string;
  publishedAt?: string;
  errorMessage?: string;
}

const ALLOWED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);
const ALLOWED_VIDEO_TYPES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/3gpp",
  "video/3gp",
]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_GIF_BYTES = 16 * 1024 * 1024;
const MAX_VIDEO_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_POSTS = 20;
const MAX_PHOTOS_PER_POST = 10;

function isGifUrl(url: string): boolean {
  return /\.gif($|\?)/i.test(url);
}

function extractCrmRowImageUrls(row: CrmSocialPostRow): string[] {
  if (Array.isArray(row.image_urls) && row.image_urls.length > 0) {
    return row.image_urls.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
  }
  if (row.image_url?.trim()) {
    const raw = row.image_url.trim();
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.filter((u): u is string => typeof u === "string" && u.trim().length > 0);
        }
      } catch {
        // Treat as normal URL string
      }
    }
    return [raw];
  }
  return [];
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function toLocalDateStr(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function addDaysToDateInput(baseDateStr: string, days: number): string {
  const base = /^\d{4}-\d{2}-\d{2}$/.test(baseDateStr)
    ? new Date(`${baseDateStr}T10:00:00`)
    : new Date();
  base.setDate(base.getDate() + days);
  return toLocalDateStr(base);
}

function defaultTomorrowSlot(): { date: string; time: string } {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return {
    date: toLocalDateStr(d),
    time: "10:00",
  };
}

function createEmptyDraft(overrides?: Partial<DraftPost>): DraftPost {
  const tomorrow = defaultTomorrowSlot();
  return {
    localId: crypto.randomUUID(),
    platforms: ["facebook"],
    mode: "text",
    message: "",
    link: "",
    imageUrls: [],
    pendingUrlInput: "",
    videoUrl: "",
    videoTitle: "",
    caption: "",
    timing: "now",
    scheduleDate: tomorrow.date,
    scheduleTime: tomorrow.time,
    uploading: false,
    ...overrides,
  };
}

function combineScheduleIso(dateStr: string, timeStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return null;
  }
  const combined = new Date(`${dateStr}T${timeStr}:00`);
  if (Number.isNaN(combined.getTime())) return null;
  return combined.toISOString();
}

function formatDateTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

export default function SocialPostsPage() {
  const t = useTranslations("Social");
  const { canSendMessages } = useAuth();

  const [drafts, setDrafts] = useState<DraftPost[]>(() => [createEmptyDraft()]);
  const [submitting, setSubmitting] = useState(false);
  const [lastResults, setLastResults] = useState<BatchItemResult[] | null>(null);

  const [status, setStatus] = useState<SocialConnectionsStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  const [fbScheduled, setFbScheduled] = useState<RemoteFacebookPost[]>([]);
  const [fbPublished, setFbPublished] = useState<RemoteFacebookPost[]>([]);
  const [fbPostsError, setFbPostsError] = useState<string | null>(null);
  const [crmQueue, setCrmQueue] = useState<CrmSocialPostRow[]>([]);
  const [postsLoading, setPostsLoading] = useState(true);
  const [busyQueueKey, setBusyQueueKey] = useState<string | null>(null);
  const [queueTab, setQueueTab] = useState<"scheduled" | "published">("scheduled");

  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const videoFileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const fetchStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await fetch("/api/social/status");
      if (res.ok) {
        const data = (await res.json()) as SocialConnectionsStatus;
        setStatus(data);
      }
    } catch {
      // Keep non-fatal fallback UI
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const fetchPosts = useCallback(async () => {
    setPostsLoading(true);
    try {
      const res = await fetch("/api/social/posts");
      if (res.ok) {
        const data = (await res.json()) as {
          facebook?: {
            scheduled?: RemoteFacebookPost[];
            published?: RemoteFacebookPost[];
            error?: string;
          };
          crmQueue?: CrmSocialPostRow[];
        };
        setFbScheduled(data.facebook?.scheduled ?? []);
        setFbPublished(data.facebook?.published ?? []);
        setFbPostsError(data.facebook?.error ?? null);
        setCrmQueue(data.crmQueue ?? []);
      }
    } catch {
      // Keep existing state on transient error
    } finally {
      setPostsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus();
    void fetchPosts();
  }, [fetchStatus, fetchPosts]);

  const updateDraft = useCallback(
    (localId: string, patch: Partial<DraftPost>) => {
      setDrafts((prev) =>
        prev.map((d) => (d.localId === localId ? { ...d, ...patch } : d)),
      );
    },
    [],
  );

  const togglePlatform = useCallback(
    (localId: string, platform: SocialPlatform) => {
      setDrafts((prev) =>
        prev.map((d) => {
          if (d.localId !== localId) return d;
          const exists = d.platforms.includes(platform);
          const nextPlatforms = exists
            ? d.platforms.filter((p) => p !== platform)
            : [...d.platforms, platform];
          const requiresMedia = nextPlatforms.includes("instagram");
          return {
            ...d,
            platforms: nextPlatforms,
            mode: requiresMedia && d.mode === "text" ? "photo" : d.mode,
          };
        }),
      );
    },
    [],
  );

  const handleAddBlankPost = () => {
    if (drafts.length >= MAX_BATCH_POSTS) return;
    setDrafts((prev) => [...prev, createEmptyDraft()]);
  };

  const handleAddNextDaySlot = () => {
    if (drafts.length >= MAX_BATCH_POSTS) return;
    const lastScheduled = [...drafts]
      .reverse()
      .find((d) => d.timing === "schedule" && d.scheduleDate);

    const nextDate = lastScheduled
      ? addDaysToDateInput(lastScheduled.scheduleDate, 1)
      : defaultTomorrowSlot().date;
    const nextTime = lastScheduled?.scheduleTime || "10:00";

    setDrafts((prev) => [
      ...prev,
      createEmptyDraft({
        timing: "schedule",
        scheduleDate: nextDate,
        scheduleTime: nextTime,
        platforms: prev[prev.length - 1]?.platforms ?? ["facebook"],
        mode: prev[prev.length - 1]?.platforms.includes("instagram")
          ? "photo"
          : "text",
      }),
    ]);
  };

  const handleRemoveDraft = (localId: string) => {
    setDrafts((prev) => (prev.length <= 1 ? prev : prev.filter((d) => d.localId !== localId)));
  };

  const handleApplyDayPreset = (localId: string, daysOffset: number) => {
    const target = new Date();
    target.setDate(target.getDate() + daysOffset);
    updateDraft(localId, {
      timing: "schedule",
      scheduleDate: toLocalDateStr(target),
    });
  };

  const handleImageFilesSelected = async (
    localId: string,
    fileList: FileList | null,
  ) => {
    if (!fileList || fileList.length === 0) return;
    const currentDraft = drafts.find((d) => d.localId === localId);
    const existingCount = currentDraft?.imageUrls.length ?? 0;
    const remainingSlots = MAX_PHOTOS_PER_POST - existingCount;
    if (remainingSlots <= 0) {
      toast.error(t("toastPhotoLimitReached", { max: MAX_PHOTOS_PER_POST }));
      return;
    }

    const files = Array.from(fileList);
    if (files.length > remainingSlots) {
      toast.warning(t("toastPhotoLimitReached", { max: MAX_PHOTOS_PER_POST }));
    }

    const validFiles: File[] = [];
    for (const file of files.slice(0, remainingSlots)) {
      const mime = file.type.toLowerCase();
      if (!ALLOWED_IMAGE_TYPES.has(mime)) {
        toast.error(t("toastInvalidImage"));
        continue;
      }
      const capBytes = mime === "image/gif" ? MAX_GIF_BYTES : MAX_IMAGE_BYTES;
      if (file.size > capBytes) {
        toast.error(
          t("toastImageTooLarge", {
            size: (file.size / (1024 * 1024)).toFixed(1),
            max: mime === "image/gif" ? "16" : "5",
          }),
        );
        continue;
      }
      validFiles.push(file);
    }

    if (validFiles.length === 0) return;

    updateDraft(localId, { uploading: true });
    try {
      const uploadedUrls: string[] = [];
      for (const file of validFiles) {
        const { publicUrl } = await uploadAccountMedia("chat-media", file);
        uploadedUrls.push(publicUrl);
      }
      setDrafts((prev) =>
        prev.map((d) => {
          if (d.localId !== localId) return d;
          const combined = [...d.imageUrls, ...uploadedUrls].slice(
            0,
            MAX_PHOTOS_PER_POST,
          );
          return { ...d, imageUrls: combined, uploading: false };
        }),
      );
      toast.success(t("toastUploadSuccess"));
    } catch (err) {
      updateDraft(localId, { uploading: false });
      toast.error(err instanceof Error ? err.message : t("toastUploadFailed"));
    }
  };

  const handleAddPhotoUrl = (localId: string) => {
    const draft = drafts.find((d) => d.localId === localId);
    if (!draft) return;
    if (draft.imageUrls.length >= MAX_PHOTOS_PER_POST) {
      toast.error(t("toastPhotoLimitReached", { max: MAX_PHOTOS_PER_POST }));
      return;
    }
    const raw = draft.pendingUrlInput.trim();
    if (!raw) return;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "https:") {
        toast.error(t("toastInvalidPhotoUrl"));
        return;
      }
    } catch {
      toast.error(t("toastInvalidPhotoUrl"));
      return;
    }
    updateDraft(localId, {
      imageUrls: [...draft.imageUrls, raw],
      pendingUrlInput: "",
    });
  };

  const handleVideoFileSelected = async (
    localId: string,
    file: File | undefined,
  ) => {
    if (!file) return;
    const mime = file.type.toLowerCase();
    const looksLikeVideoExt = /\.(mp4|mov|3gp|3gpp)$/i.test(file.name);
    if (!ALLOWED_VIDEO_TYPES.has(mime) && !looksLikeVideoExt) {
      toast.error(t("toastInvalidVideo"));
      return;
    }
    if (file.size > MAX_VIDEO_BYTES) {
      toast.error(
        t("toastVideoTooLarge", {
          size: (file.size / (1024 * 1024)).toFixed(1),
          max: "16",
        }),
      );
      return;
    }
    updateDraft(localId, { uploading: true });
    try {
      const { publicUrl } = await uploadAccountMedia("chat-media", file);
      updateDraft(localId, { videoUrl: publicUrl, uploading: false });
      toast.success(t("toastVideoUploadSuccess"));
    } catch (err) {
      updateDraft(localId, { uploading: false });
      toast.error(err instanceof Error ? err.message : t("toastUploadFailed"));
    }
  };

  const handleRemovePhotoAt = (localId: string, photoIndex: number) => {
    setDrafts((prev) =>
      prev.map((d) =>
        d.localId === localId
          ? {
              ...d,
              imageUrls: d.imageUrls.filter((_, idx) => idx !== photoIndex),
            }
          : d,
      ),
    );
  };

  const handleMovePhoto = (
    localId: string,
    fromIndex: number,
    delta: -1 | 1,
  ) => {
    setDrafts((prev) =>
      prev.map((d) => {
        if (d.localId !== localId) return d;
        const toIndex = fromIndex + delta;
        if (toIndex < 0 || toIndex >= d.imageUrls.length) return d;
        const copy = [...d.imageUrls];
        const [moved] = copy.splice(fromIndex, 1);
        copy.splice(toIndex, 0, moved);
        return { ...d, imageUrls: copy };
      }),
    );
  };

  const handleSubmitBatch = async () => {
    const resolvedItems = drafts.map((d) => {
      const extraUrl = d.pendingUrlInput.trim();
      const urls =
        extraUrl && extraUrl.startsWith("https://")
          ? [...d.imageUrls, extraUrl]
          : d.imageUrls;
      return { draft: d, urls };
    });

    for (let i = 0; i < resolvedItems.length; i += 1) {
      const { draft: d, urls } = resolvedItems[i];
      const num = i + 1;
      if (d.platforms.length === 0) {
        toast.error(t("toastNoPlatform", { num }));
        return;
      }
      if (d.mode === "text" && !d.message.trim()) {
        toast.error(t("toastMessageRequired", { num }));
        return;
      }
      if (d.mode === "photo") {
        if (d.pendingUrlInput.trim() && !d.pendingUrlInput.trim().startsWith("https://")) {
          toast.error(t("toastInvalidPhotoUrl"));
          return;
        }
        if (urls.length === 0) {
          toast.error(t("toastImageRequired", { num }));
          return;
        }
        if (urls.length > MAX_PHOTOS_PER_POST) {
          toast.error(t("toastPhotoLimitReached", { max: MAX_PHOTOS_PER_POST }));
          return;
        }
      }
      if (d.mode === "video") {
        if (!d.videoUrl.trim() || !d.videoUrl.trim().startsWith("https://")) {
          toast.error(t("toastVideoRequired", { num }));
          return;
        }
      }
      if (d.timing === "schedule") {
        const iso = combineScheduleIso(d.scheduleDate, d.scheduleTime);
        if (!iso || new Date(iso).getTime() <= Date.now()) {
          toast.error(t("toastScheduleRequired", { num }));
          return;
        }
      }
    }

    setSubmitting(true);
    setLastResults(null);
    try {
      const payload = {
        items: resolvedItems.map(({ draft: d, urls }) => ({
          platforms: d.platforms,
          mode: d.mode,
          message: d.mode === "text" ? d.message.trim() : undefined,
          link: d.mode === "text" && d.link.trim() ? d.link.trim() : undefined,
          image_url: d.mode === "photo" ? urls[0] : undefined,
          image_urls: d.mode === "photo" ? urls : undefined,
          video_url: d.mode === "video" ? d.videoUrl.trim() : undefined,
          title:
            d.mode === "video" && d.videoTitle.trim()
              ? d.videoTitle.trim()
              : undefined,
          caption:
            (d.mode === "photo" || d.mode === "video") && d.caption.trim()
              ? d.caption.trim()
              : undefined,
          scheduled_at:
            d.timing === "schedule"
              ? combineScheduleIso(d.scheduleDate, d.scheduleTime)
              : null,
        })),
      };

      const res = await fetch("/api/social/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = (await res.json().catch(() => null)) as {
        success?: boolean;
        succeeded?: number;
        failed?: number;
        results?: BatchItemResult[];
        error?: string;
      } | null;

      if (!data) {
        toast.error(t("toastBatchFailed"));
        return;
      }

      if (Array.isArray(data.results)) {
        setLastResults(data.results);
      }

      const succeeded = data.succeeded ?? 0;
      const failed = data.failed ?? 0;

      if (res.ok && failed === 0) {
        toast.success(t("toastBatchSuccess", { count: succeeded }));
        setDrafts([createEmptyDraft()]);
        if (drafts.some((d) => d.timing === "schedule")) {
          setQueueTab("scheduled");
        } else {
          setQueueTab("published");
        }
      } else if (succeeded > 0 && failed > 0) {
        toast.warning(t("toastBatchPartial", { ok: succeeded, fail: failed }));
      } else {
        toast.error(data.error || t("toastBatchFailed"));
      }

      void fetchPosts();
    } catch {
      toast.error(t("toastBatchFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handlePublishNow = async (item: QueueDisplayItem) => {
    setBusyQueueKey(item.key);
    try {
      const url =
        item.source === "facebook"
          ? `/api/social/facebook/posts/${encodeURIComponent(item.actionId)}`
          : `/api/social/posts/${encodeURIComponent(item.actionId)}`;
      const res = await fetch(url, { method: "POST" });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        toast.error(data?.error || t("toastActionFailed"));
        return;
      }
      toast.success(t("toastPublishedNow"));
      await fetchPosts();
    } catch {
      toast.error(t("toastActionFailed"));
    } finally {
      setBusyQueueKey(null);
    }
  };

  const handleDeleteQueueItem = async (item: QueueDisplayItem) => {
    setBusyQueueKey(item.key);
    try {
      const url =
        item.source === "facebook"
          ? `/api/social/facebook/posts/${encodeURIComponent(item.actionId)}`
          : `/api/social/posts/${encodeURIComponent(item.actionId)}`;
      const res = await fetch(url, { method: "DELETE" });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        toast.error(data?.error || t("toastActionFailed"));
        return;
      }
      toast.success(t("toastDeleted"));
      await fetchPosts();
    } catch {
      toast.error(t("toastActionFailed"));
    } finally {
      setBusyQueueKey(null);
    }
  };

  const { scheduledItems, publishedItems } = useMemo(() => {
    const fbIds = new Set<string>([
      ...fbScheduled.map((p) => p.id),
      ...fbPublished.map((p) => p.id),
    ]);

    const scheduled: QueueDisplayItem[] = [
      ...fbScheduled.map((p) => {
        const urls =
          p.imageUrls && p.imageUrls.length > 0
            ? p.imageUrls
            : p.imageUrl
              ? [p.imageUrl]
              : [];
        return {
          key: `fb-sched-${p.id}`,
          source: "facebook" as const,
          actionId: p.id,
          platform: "facebook" as const,
          postType: p.mediaType,
          status: "scheduled" as const,
          message: p.message,
          imageUrl: urls[0],
          imageUrls: urls,
          permalinkUrl: p.permalinkUrl,
          scheduledFor: p.scheduledFor,
        };
      }),
      ...crmQueue
        .filter(
          (row) =>
            (row.status === "scheduled" || row.status === "failed") &&
            (!row.meta_post_id || !fbIds.has(row.meta_post_id)),
        )
        .map((row) => {
          const urls = extractCrmRowImageUrls(row);
          return {
            key: `crm-${row.id}`,
            source: "crm" as const,
            actionId: row.id,
            platform: row.platform,
            postType: row.post_type,
            status: row.status,
            message: row.message ?? "",
            imageUrl: urls[0],
            imageUrls: urls,
            permalinkUrl: row.permalink_url ?? undefined,
            scheduledFor: row.scheduled_for ?? undefined,
            errorMessage: row.error_message ?? undefined,
          };
        }),
    ];

    const published: QueueDisplayItem[] = [
      ...fbPublished.map((p) => {
        const urls =
          p.imageUrls && p.imageUrls.length > 0
            ? p.imageUrls
            : p.imageUrl
              ? [p.imageUrl]
              : [];
        return {
          key: `fb-pub-${p.id}`,
          source: "facebook" as const,
          actionId: p.id,
          platform: "facebook" as const,
          postType: p.mediaType,
          status: "published" as const,
          message: p.message,
          imageUrl: urls[0],
          imageUrls: urls,
          permalinkUrl: p.permalinkUrl,
          publishedAt: p.createdAt,
        };
      }),
      ...crmQueue
        .filter(
          (row) =>
            row.status === "published" &&
            (!row.meta_post_id || !fbIds.has(row.meta_post_id)),
        )
        .map((row) => {
          const urls = extractCrmRowImageUrls(row);
          return {
            key: `crm-${row.id}`,
            source: "crm" as const,
            actionId: row.id,
            platform: row.platform,
            postType: row.post_type,
            status: "published" as const,
            message: row.message ?? "",
            imageUrl: urls[0],
            imageUrls: urls,
            permalinkUrl: row.permalink_url ?? undefined,
            publishedAt: row.published_at ?? row.created_at,
          };
        }),
    ];

    return { scheduledItems: scheduled, publishedItems: published };
  }, [fbScheduled, fbPublished, crmQueue]);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-6">
      {/* Header & Connection Status */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
          <p className="text-sm text-muted-foreground">{t("subtitle")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {statusLoading ? (
            <Badge variant="outline" className="gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" />
              ...
            </Badge>
          ) : (
            <>
              <Badge
                variant={status?.facebook.connected ? "default" : "destructive"}
                className="gap-1.5"
              >
                <Share2 className="h-3.5 w-3.5" />
                {status?.facebook.connected
                  ? t("facebookConnected", {
                      name: status.facebook.pageName || "JB Design",
                    })
                  : t("facebookDisconnected")}
              </Badge>
              <Badge
                variant={status?.instagram.connected ? "default" : "secondary"}
                className="gap-1.5"
                title={status?.instagram.missingReason}
              >
                <Camera className="h-3.5 w-3.5" />
                {status?.instagram.connected
                  ? t("instagramConnected", {
                      name: status.instagram.username
                        ? `@${status.instagram.username}`
                        : status.instagram.accountId || "IG",
                    })
                  : t("instagramSetupNeeded")}
              </Badge>
            </>
          )}
        </div>
      </div>

      {!statusLoading && status && !status.instagram.connected && status.instagram.missingReason && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{status.instagram.missingReason}</p>
        </div>
      )}

      {/* Multi-Post Composer */}
      <div className="space-y-4">
        {drafts.map((draft, index) => {
          const hasIg = draft.platforms.includes("instagram");
          const hasFb = draft.platforms.includes("facebook");
          const isUploading = draft.uploading;

          return (
            <Card key={draft.localId}>
              <CardHeader className="pb-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-base">
                    {t("postCardTitle", { num: index + 1 })}
                  </CardTitle>
                  {drafts.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleRemoveDraft(draft.localId)}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="mr-1.5 h-4 w-4" />
                      {t("removePost")}
                    </Button>
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-5">
                {/* Platform Selection */}
                <div className="space-y-2">
                  <Label>{t("platformsLabel")}</Label>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={hasFb ? "default" : "outline"}
                      onClick={() => togglePlatform(draft.localId, "facebook")}
                    >
                      <Share2 className="mr-1.5 h-3.5 w-3.5" />
                      {t("platformFacebook")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={hasIg ? "default" : "outline"}
                      onClick={() => togglePlatform(draft.localId, "instagram")}
                    >
                      <Camera className="mr-1.5 h-3.5 w-3.5" />
                      {t("platformInstagram")}
                    </Button>
                  </div>
                  {hasIg && (
                    <p className="text-xs text-muted-foreground">
                      {t("instagramPhotoNote")}
                    </p>
                  )}
                </div>

                {/* Content Mode Tabs */}
                <Tabs
                  value={draft.mode}
                  onValueChange={(v) => {
                    if (hasIg && v === "text") return;
                    updateDraft(draft.localId, { mode: v as PostMode });
                  }}
                >
                  <TabsList>
                    <TabsTrigger value="text" disabled={hasIg}>
                      {t("tabText")}
                    </TabsTrigger>
                    <TabsTrigger value="photo">
                      <ImageIcon className="mr-1.5 h-3.5 w-3.5" />
                      {t("tabPhoto")}
                    </TabsTrigger>
                    <TabsTrigger value="video">
                      <Film className="mr-1.5 h-3.5 w-3.5" />
                      {t("tabVideo")}
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="text" className="mt-4 space-y-4">
                    <div className="space-y-2">
                      <Label htmlFor={`msg-${draft.localId}`}>
                        {t("messageLabel")}
                      </Label>
                      <Textarea
                        id={`msg-${draft.localId}`}
                        rows={4}
                        value={draft.message}
                        onChange={(e) =>
                          updateDraft(draft.localId, { message: e.target.value })
                        }
                        placeholder={t("messagePlaceholder")}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor={`link-${draft.localId}`}>
                        {t("linkLabel")}
                      </Label>
                      <Input
                        id={`link-${draft.localId}`}
                        type="url"
                        value={draft.link}
                        onChange={(e) =>
                          updateDraft(draft.localId, { link: e.target.value })
                        }
                        placeholder={t("linkPlaceholder")}
                      />
                    </div>
                  </TabsContent>

                  <TabsContent value="photo" className="mt-4 space-y-4">
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Label>{t("imageLabel")}</Label>
                        <Badge variant="outline">
                          {t("photosCountBadge", {
                            count: draft.imageUrls.length,
                            max: MAX_PHOTOS_PER_POST,
                          })}
                        </Badge>
                      </div>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <input
                          ref={(el) => {
                            fileInputRefs.current[draft.localId] = el;
                          }}
                          type="file"
                          multiple
                          accept="image/png,image/jpeg,image/webp,image/gif"
                          className="hidden"
                          onChange={(e) => {
                            const files = e.target.files;
                            void handleImageFilesSelected(draft.localId, files).finally(() => {
                              e.target.value = "";
                            });
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          disabled={
                            isUploading ||
                            draft.imageUrls.length >= MAX_PHOTOS_PER_POST
                          }
                          onClick={() =>
                            fileInputRefs.current[draft.localId]?.click()
                          }
                        >
                          {isUploading ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <Upload className="mr-2 h-4 w-4" />
                          )}
                          {isUploading ? t("uploading") : t("uploadPhoto")}
                        </Button>
                        <div className="flex flex-1 gap-2">
                          <Input
                            type="url"
                            value={draft.pendingUrlInput}
                            disabled={
                              draft.imageUrls.length >= MAX_PHOTOS_PER_POST
                            }
                            onChange={(e) =>
                              updateDraft(draft.localId, {
                                pendingUrlInput: e.target.value,
                              })
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleAddPhotoUrl(draft.localId);
                              }
                            }}
                            placeholder={t("imageUrlPlaceholder")}
                            className="flex-1"
                          />
                          <Button
                            type="button"
                            variant="secondary"
                            disabled={
                              !draft.pendingUrlInput.trim() ||
                              draft.imageUrls.length >= MAX_PHOTOS_PER_POST
                            }
                            onClick={() => handleAddPhotoUrl(draft.localId)}
                          >
                            <Plus className="mr-1 h-4 w-4" />
                            {t("addPhotoUrlBtn")}
                          </Button>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("uploadHint", { max: MAX_PHOTOS_PER_POST })}
                      </p>
                      {draft.imageUrls.length > 0 && (
                        <div className="mt-2 grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-5">
                          {draft.imageUrls.map((url, photoIdx) => (
                            <div
                              key={`${draft.localId}-photo-${photoIdx}`}
                              className="group relative overflow-hidden rounded-md border bg-muted/30"
                            >
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={url}
                                alt={`${t("imageLabel")} #${photoIdx + 1}`}
                                className="h-28 w-full object-cover"
                              />
                              <span className="absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-medium text-white">
                                #{photoIdx + 1}{isGifUrl(url) ? ` · ${t("gifBadge")}` : ""}
                              </span>
                              <button
                                type="button"
                                aria-label={t("removePhotoAria", {
                                  num: photoIdx + 1,
                                })}
                                onClick={() =>
                                  handleRemovePhotoAt(draft.localId, photoIdx)
                                }
                                className="absolute right-1.5 top-1.5 rounded-full bg-black/70 p-1 text-white hover:bg-destructive"
                              >
                                <X className="h-3 w-3" />
                              </button>
                              {draft.imageUrls.length > 1 && (
                                <div className="flex items-center justify-between border-t bg-background/90 px-1 py-0.5">
                                  <button
                                    type="button"
                                    disabled={photoIdx === 0}
                                    aria-label={t("movePhotoLeftAria", {
                                      num: photoIdx + 1,
                                    })}
                                    onClick={() =>
                                      handleMovePhoto(draft.localId, photoIdx, -1)
                                    }
                                    className="rounded p-0.5 text-muted-foreground hover:bg-muted disabled:opacity-30"
                                  >
                                    <ChevronLeft className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={
                                      photoIdx === draft.imageUrls.length - 1
                                    }
                                    aria-label={t("movePhotoRightAria", {
                                      num: photoIdx + 1,
                                    })}
                                    onClick={() =>
                                      handleMovePhoto(draft.localId, photoIdx, 1)
                                    }
                                    className="rounded p-0.5 text-muted-foreground hover:bg-muted disabled:opacity-30"
                                  >
                                    <ChevronRight className="h-3.5 w-3.5" />
                                  </button>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor={`cap-${draft.localId}`}>
                        {t("captionLabel")}
                      </Label>
                      <Textarea
                        id={`cap-${draft.localId}`}
                        rows={3}
                        value={draft.caption}
                        onChange={(e) =>
                          updateDraft(draft.localId, { caption: e.target.value })
                        }
                        placeholder={t("captionPlaceholder")}
                      />
                    </div>
                  </TabsContent>

                  <TabsContent value="video" className="mt-4 space-y-4">
                    <div className="space-y-2.5">
                      <Label>{t("videoLabel")}</Label>
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <input
                          ref={(el) => {
                            videoFileInputRefs.current[draft.localId] = el;
                          }}
                          type="file"
                          accept="video/mp4,video/quicktime,video/3gpp,.mp4,.mov,.3gp"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            void handleVideoFileSelected(draft.localId, f).finally(() => {
                              e.target.value = "";
                            });
                          }}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          disabled={isUploading}
                          onClick={() =>
                            videoFileInputRefs.current[draft.localId]?.click()
                          }
                        >
                          {isUploading ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <Upload className="mr-2 h-4 w-4" />
                          )}
                          {isUploading ? t("uploading") : t("uploadVideo")}
                        </Button>
                        <Input
                          type="url"
                          value={draft.videoUrl}
                          onChange={(e) =>
                            updateDraft(draft.localId, {
                              videoUrl: e.target.value,
                            })
                          }
                          placeholder={t("videoUrlPlaceholder")}
                          className="flex-1"
                        />
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("videoUploadHint")}
                      </p>
                      {draft.videoUrl.trim() && (
                        <div className="mt-2 overflow-hidden rounded-md border bg-muted/30 p-2">
                          <video
                            src={draft.videoUrl.trim()}
                            controls
                            playsInline
                            className="max-h-64 w-full rounded bg-black"
                          />
                        </div>
                      )}
                    </div>

                    {hasFb && (
                      <div className="space-y-2">
                        <Label htmlFor={`vtitle-${draft.localId}`}>
                          {t("videoTitleLabel")}
                        </Label>
                        <Input
                          id={`vtitle-${draft.localId}`}
                          value={draft.videoTitle}
                          onChange={(e) =>
                            updateDraft(draft.localId, {
                              videoTitle: e.target.value,
                            })
                          }
                          placeholder={t("videoTitlePlaceholder")}
                        />
                      </div>
                    )}

                    <div className="space-y-2">
                      <Label htmlFor={`vcap-${draft.localId}`}>
                        {t("captionLabel")}
                      </Label>
                      <Textarea
                        id={`vcap-${draft.localId}`}
                        rows={3}
                        value={draft.caption}
                        onChange={(e) =>
                          updateDraft(draft.localId, { caption: e.target.value })
                        }
                        placeholder={t("captionPlaceholder")}
                      />
                    </div>
                  </TabsContent>
                </Tabs>

                {/* Schedule / Timing */}
                <div className="space-y-3 rounded-lg border bg-muted/20 p-3.5">
                  <Label>{t("timingLabel")}</Label>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={draft.timing === "now" ? "default" : "outline"}
                      onClick={() =>
                        updateDraft(draft.localId, { timing: "now" })
                      }
                    >
                      <Send className="mr-1.5 h-3.5 w-3.5" />
                      {t("timingNow")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={
                        draft.timing === "schedule" ? "default" : "outline"
                      }
                      onClick={() =>
                        updateDraft(draft.localId, { timing: "schedule" })
                      }
                    >
                      <Calendar className="mr-1.5 h-3.5 w-3.5" />
                      {t("timingSchedule")}
                    </Button>
                  </div>

                  {draft.timing === "schedule" && (
                    <div className="space-y-3 pt-1">
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor={`date-${draft.localId}`}>
                            {t("dateLabel")}
                          </Label>
                          <Input
                            id={`date-${draft.localId}`}
                            type="date"
                            min={toLocalDateStr(new Date())}
                            value={draft.scheduleDate}
                            onChange={(e) =>
                              updateDraft(draft.localId, {
                                scheduleDate: e.target.value,
                              })
                            }
                          />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor={`time-${draft.localId}`}>
                            {t("timeLabel")}
                          </Label>
                          <Input
                            id={`time-${draft.localId}`}
                            type="time"
                            value={draft.scheduleTime}
                            onChange={(e) =>
                              updateDraft(draft.localId, {
                                scheduleTime: e.target.value,
                              })
                            }
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {[
                          { label: t("presetPlus1Day"), days: 1 },
                          { label: t("presetPlus2Days"), days: 2 },
                          { label: t("presetPlus3Days"), days: 3 },
                          { label: t("presetPlus1Week"), days: 7 },
                        ].map((preset) => (
                          <Button
                            key={preset.days}
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              handleApplyDayPreset(draft.localId, preset.days)
                            }
                          >
                            {preset.label}
                          </Button>
                        ))}
                      </div>

                      <p className="text-xs text-muted-foreground">
                        {t("scheduleHintFb")}
                      </p>
                    </div>
                  )}
                </div>
              </CardContent>
            </Card>
          );
        })}

        {/* Batch Footer Controls */}
        <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={drafts.length >= MAX_BATCH_POSTS || submitting}
              onClick={handleAddBlankPost}
            >
              <Plus className="mr-1.5 h-4 w-4" />
              {t("addPostBtn")}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={drafts.length >= MAX_BATCH_POSTS || submitting}
              onClick={handleAddNextDaySlot}
            >
              <Calendar className="mr-1.5 h-4 w-4" />
              {t("addNextDayBtn")}
            </Button>
          </div>

          <GatedButton
            canAct={canSendMessages}
            gateReason={t("readOnlyReason")}
            disabled={submitting || drafts.some((d) => d.uploading)}
            onClick={() => void handleSubmitBatch()}
          >
            {submitting ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Send className="mr-2 h-4 w-4" />
            )}
            {submitting
              ? t("submitting")
              : t("submitBatchBtn", { count: drafts.length })}
          </GatedButton>
        </div>

        {/* Last Batch Results */}
        {lastResults && lastResults.length > 0 && (
          <Card>
            <CardContent className="space-y-2 pt-4">
              {lastResults.map((res, idx) => (
                <div
                  key={`${res.index}-${res.platform}-${idx}`}
                  className={`flex items-start gap-2 rounded-md border p-2.5 text-sm ${
                    res.ok
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                      : "border-destructive/30 bg-destructive/10 text-destructive"
                  }`}
                >
                  {res.ok ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                  ) : (
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  )}
                  <div className="min-w-0 flex-1">
                    <span className="font-medium">
                      {t("postCardTitle", { num: res.index + 1 })} ·{" "}
                      {res.platform === "facebook"
                        ? t("platformFacebook")
                        : t("platformInstagram")}
                    </span>
                    {res.ok ? (
                      <div className="text-xs opacity-90">
                        {res.scheduled && res.scheduled_for
                          ? t("scheduledForLabel", {
                              time: formatDateTime(res.scheduled_for),
                            })
                          : t("postIdLabel", {
                              id: res.post_id || res.id || "",
                            })}
                      </div>
                    ) : (
                      <div className="text-xs">{res.error}</div>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        )}
      </div>

      {/* Scheduled & Published Queue */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle className="text-lg">{t("queueTitle")}</CardTitle>
            {fbPostsError && (
              <CardDescription className="text-destructive">
                {fbPostsError}
              </CardDescription>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={postsLoading}
            onClick={() => void fetchPosts()}
          >
            <RefreshCw
              className={`mr-1.5 h-3.5 w-3.5 ${postsLoading ? "animate-spin" : ""}`}
            />
            {t("refreshBtn")}
          </Button>
        </CardHeader>
        <CardContent>
          <Tabs
            value={queueTab}
            onValueChange={(v) => setQueueTab(v as "scheduled" | "published")}
          >
            <TabsList>
              <TabsTrigger value="scheduled">
                <Clock className="mr-1.5 h-3.5 w-3.5" />
                {t("tabScheduled", { count: scheduledItems.length })}
              </TabsTrigger>
              <TabsTrigger value="published">
                <CheckCircle2 className="mr-1.5 h-3.5 w-3.5" />
                {t("tabPublished", { count: publishedItems.length })}
              </TabsTrigger>
            </TabsList>

            {(["scheduled", "published"] as const).map((tabKey) => {
              const list =
                tabKey === "scheduled" ? scheduledItems : publishedItems;
              return (
                <TabsContent key={tabKey} value={tabKey} className="mt-4 space-y-3">
                  {list.length === 0 ? (
                    <p className="py-6 text-center text-sm text-muted-foreground">
                      {tabKey === "scheduled"
                        ? t("emptyScheduled")
                        : t("emptyPublished")}
                    </p>
                  ) : (
                    list.map((item) => {
                      const isBusy = busyQueueKey === item.key;
                      return (
                        <div
                          key={item.key}
                          className="flex flex-col gap-3 rounded-lg border p-3.5 sm:flex-row sm:items-start sm:justify-between"
                        >
                          <div className="flex min-w-0 flex-1 gap-3">
                            {item.imageUrl && (
                              <div className="relative h-16 w-16 shrink-0">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={item.imageUrl}
                                  alt={t("imageLabel")}
                                  className="h-16 w-16 rounded border object-cover"
                                />
                                {item.imageUrls && item.imageUrls.length > 1 && (
                                  <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 text-[10px] font-medium text-white">
                                    +{item.imageUrls.length - 1}
                                  </span>
                                )}
                              </div>
                            )}
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="outline">
                                  {item.platform === "facebook"
                                    ? t("platformFacebook")
                                    : t("platformInstagram")}
                                </Badge>
                                <Badge
                                  variant={
                                    item.status === "failed"
                                      ? "destructive"
                                      : item.status === "scheduled"
                                        ? "secondary"
                                        : "default"
                                  }
                                >
                                  {item.status === "failed"
                                    ? t("statusFailed")
                                    : item.status === "scheduled"
                                      ? t("statusScheduled")
                                      : t("statusPublished")}
                                </Badge>
                                {item.postType === "video" && (
                                  <Badge variant="outline">
                                    <Film className="mr-1 h-3 w-3" />
                                    {t("videoTag")}
                                  </Badge>
                                )}
                                {item.imageUrls && item.imageUrls.length > 1 && (
                                  <Badge variant="outline">
                                    {t("photoCountTag", {
                                      count: item.imageUrls.length,
                                    })}
                                  </Badge>
                                )}
                              </div>
                              <p className="line-clamp-2 text-sm">
                                {item.message || "—"}
                              </p>
                              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                                {item.scheduledFor && (
                                  <span>
                                    {t("scheduledForLabel", {
                                      time: formatDateTime(item.scheduledFor),
                                    })}
                                  </span>
                                )}
                                {item.publishedAt && (
                                  <span>
                                    {t("publishedAtLabel", {
                                      time: formatDateTime(item.publishedAt),
                                    })}
                                  </span>
                                )}
                                {item.permalinkUrl && (
                                  <a
                                    href={item.permalinkUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 text-primary hover:underline"
                                  >
                                    {t("viewPost")}
                                    <ExternalLink className="h-3 w-3" />
                                  </a>
                                )}
                              </div>
                              {item.errorMessage && (
                                <p className="text-xs text-destructive">
                                  {item.errorMessage}
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {item.status === "scheduled" && (
                              <GatedButton
                                canAct={canSendMessages}
                                gateReason={t("readOnlyReason")}
                                size="sm"
                                variant="secondary"
                                disabled={isBusy}
                                onClick={() => void handlePublishNow(item)}
                              >
                                {isBusy ? (
                                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Send className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                {t("publishNowAction")}
                              </GatedButton>
                            )}
                            <GatedButton
                              canAct={canSendMessages}
                              gateReason={t("readOnlyReason")}
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              onClick={() => void handleDeleteQueueItem(item)}
                              className="text-destructive hover:text-destructive"
                            >
                              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                              {t("cancelDeleteAction")}
                            </GatedButton>
                          </div>
                        </div>
                      );
                    })
                  )}
                </TabsContent>
              );
            })}
          </Tabs>
        </CardContent>
      </Card>
    </div>
  );
}
