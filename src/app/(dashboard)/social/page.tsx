'use client';

import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';
import {
  CheckCircle2,
  ExternalLink,
  Image as ImageIcon,
  Link2,
  Loader2,
  Send,
  Share2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import {
  MEDIA_MAX_BYTES_BY_KIND,
  uploadAccountMedia,
} from '@/lib/storage/upload-media';
import { MEDIA_HEADER_SPECS } from '@/lib/whatsapp/media-header-types';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

type PostMode = 'text' | 'photo';

interface PublishedPost {
  id: string;
  postId?: string;
  mode: PostMode;
  summary: string;
  imageUrl?: string;
  link?: string;
  publishedAt: string;
}

const ACCEPTED_IMAGE_MIME = MEDIA_HEADER_SPECS.image.mimeTypes;

export default function SocialPostsPage() {
  const t = useTranslations('Social');
  const canPublish = useCan('send-messages');

  const [mode, setMode] = useState<PostMode>('text');
  const [message, setMessage] = useState('');
  const [link, setLink] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [caption, setCaption] = useState('');
  const [uploading, setUploading] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [recentPosts, setRecentPosts] = useState<PublishedPost[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFileSelect(file: File) {
    if (!ACCEPTED_IMAGE_MIME.includes(file.type)) {
      toast.error(t('toastInvalidImage'));
      return;
    }
    const maxBytes = MEDIA_MAX_BYTES_BY_KIND.image;
    if (file.size > maxBytes) {
      toast.error(
        t('toastImageTooLarge', {
          size: (file.size / 1024 / 1024).toFixed(1),
          max: Math.round(maxBytes / 1024 / 1024),
        }),
      );
      return;
    }

    setUploading(true);
    try {
      const { publicUrl } = await uploadAccountMedia('chat-media', file);
      setImageUrl(publicUrl);
      toast.success(t('toastUploadSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('toastUploadFailed'));
    } finally {
      setUploading(false);
    }
  }

  async function handlePublishText(e: React.FormEvent) {
    e.preventDefault();
    const trimmedMessage = message.trim();
    if (!trimmedMessage) {
      toast.error(t('toastMessageRequired'));
      return;
    }
    const trimmedLink = link.trim();

    setPublishing(true);
    try {
      const res = await fetch('/api/social/facebook/post-text', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmedMessage,
          ...(trimmedLink ? { link: trimmedLink } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        id?: string;
        post_id?: string;
      };
      if (!res.ok || !data.id) {
        toast.error(data.error || t('toastPublishFailed'));
        return;
      }

      toast.success(t('toastPublishSuccess'));
      setRecentPosts((prev) => [
        {
          id: data.id!,
          postId: data.post_id,
          mode: 'text',
          summary: trimmedMessage,
          link: trimmedLink || undefined,
          publishedAt: new Date().toISOString(),
        },
        ...prev,
      ]);
      setMessage('');
      setLink('');
    } catch {
      toast.error(t('toastPublishFailed'));
    } finally {
      setPublishing(false);
    }
  }

  async function handlePublishPhoto(e: React.FormEvent) {
    e.preventDefault();
    const trimmedUrl = imageUrl.trim();
    if (!trimmedUrl) {
      toast.error(t('toastImageRequired'));
      return;
    }
    const trimmedCaption = caption.trim();

    setPublishing(true);
    try {
      const res = await fetch('/api/social/facebook/post-photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image_url: trimmedUrl,
          ...(trimmedCaption ? { caption: trimmedCaption } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        id?: string;
        post_id?: string;
      };
      if (!res.ok || !data.id) {
        toast.error(data.error || t('toastPublishFailed'));
        return;
      }

      toast.success(t('toastPublishSuccess'));
      setRecentPosts((prev) => [
        {
          id: data.id!,
          postId: data.post_id,
          mode: 'photo',
          summary: trimmedCaption || t('typePhoto'),
          imageUrl: trimmedUrl,
          publishedAt: new Date().toISOString(),
        },
        ...prev,
      ]);
      setImageUrl('');
      setCaption('');
    } catch {
      toast.error(t('toastPublishFailed'));
    } finally {
      setPublishing(false);
    }
  }

  const previewBody = mode === 'text' ? message.trim() : caption.trim();

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold text-foreground">{t('title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge className="border border-blue-500/30 bg-blue-500/15 text-blue-500">
            <Share2 className="mr-1.5 size-3" />
            {t('facebookBadge')}
          </Badge>
          <span className="text-xs text-muted-foreground">
            {t('instagramSoon')}
          </span>
        </div>
      </div>

      {/* Mode tabs */}
      <div className="flex items-center gap-2 border-b border-border pb-2">
        <Button
          type="button"
          variant={mode === 'text' ? 'default' : 'ghost'}
          size="sm"
          onClick={() => setMode('text')}
        >
          <Type className="size-4" />
          {t('tabText')}
        </Button>
        <Button
          type="button"
          variant={mode === 'photo' ? 'default' : 'ghost'}
          size="sm"
          onClick={() => setMode('photo')}
        >
          <ImageIcon className="size-4" />
          {t('tabPhoto')}
        </Button>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Composer */}
        <Card className="lg:col-span-2">
          <CardContent className="pt-6">
            {mode === 'text' ? (
              <form onSubmit={handlePublishText} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="fb-post-message">{t('messageLabel')}</Label>
                  <Textarea
                    id="fb-post-message"
                    rows={5}
                    value={message}
                    onChange={(e) => setMessage(e.target.value)}
                    placeholder={t('messagePlaceholder')}
                    className="resize-y bg-muted/50"
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="fb-post-link" className="flex items-center gap-1.5">
                    <Link2 className="size-3.5 text-muted-foreground" />
                    {t('linkLabel')}
                  </Label>
                  <Input
                    id="fb-post-link"
                    type="url"
                    value={link}
                    onChange={(e) => setLink(e.target.value)}
                    placeholder={t('linkPlaceholder')}
                    className="bg-muted/50"
                  />
                </div>

                <div className="flex justify-end pt-2">
                  <GatedButton
                    type="submit"
                    canAct={canPublish}
                    gateReason={t('readOnlyReason')}
                    disabled={publishing || !message.trim()}
                  >
                    {publishing ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Send className="size-4" />
                    )}
                    {publishing ? t('publishing') : t('publishTextBtn')}
                  </GatedButton>
                </div>
              </form>
            ) : (
              <form onSubmit={handlePublishPhoto} className="space-y-4">
                <div className="space-y-2">
                  <Label>{t('imageLabel')}</Label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={ACCEPTED_IMAGE_MIME.join(',')}
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void handleFileSelect(file);
                      e.target.value = '';
                    }}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <GatedButton
                      type="button"
                      variant="outline"
                      size="sm"
                      canAct={canPublish}
                      gateReason={t('readOnlyReason')}
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      {uploading ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Upload className="size-4" />
                      )}
                      {uploading ? t('uploading') : t('uploadPhoto')}
                    </GatedButton>
                    <span className="text-xs text-muted-foreground">
                      {t('uploadHint')}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <Input
                      type="url"
                      value={imageUrl}
                      onChange={(e) => setImageUrl(e.target.value)}
                      placeholder={t('imageUrlPlaceholder')}
                      className="bg-muted/50"
                    />
                    {imageUrl && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => setImageUrl('')}
                        aria-label="Clear image"
                      >
                        <X className="size-4" />
                      </Button>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="fb-photo-caption">{t('captionLabel')}</Label>
                  <Textarea
                    id="fb-photo-caption"
                    rows={4}
                    value={caption}
                    onChange={(e) => setCaption(e.target.value)}
                    placeholder={t('captionPlaceholder')}
                    className="resize-y bg-muted/50"
                  />
                </div>

                <div className="flex justify-end pt-2">
                  <GatedButton
                    type="submit"
                    canAct={canPublish}
                    gateReason={t('readOnlyReason')}
                    disabled={publishing || uploading || !imageUrl.trim()}
                  >
                    {publishing ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <Send className="size-4" />
                    )}
                    {publishing ? t('publishing') : t('publishPhotoBtn')}
                  </GatedButton>
                </div>
              </form>
            )}
          </CardContent>
        </Card>

        {/* Live Facebook Preview */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-medium text-muted-foreground">
              {t('previewTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="rounded-lg border border-border bg-muted/30 p-3 space-y-3">
              <div className="flex items-center gap-2.5">
                <div className="flex size-8 items-center justify-center rounded-full bg-primary/15 text-xs font-bold text-primary">
                  JB
                </div>
                <div>
                  <p className="text-sm font-semibold text-foreground">
                    {t('previewPageName')}
                  </p>
                  <p className="text-[11px] text-muted-foreground">Facebook Page</p>
                </div>
              </div>

              {previewBody ? (
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                  {previewBody}
                </p>
              ) : (
                !imageUrl && (
                  <p className="text-xs italic text-muted-foreground">
                    {t('previewEmpty')}
                  </p>
                )
              )}

              {mode === 'text' && link.trim() && (
                <div className="rounded-md border border-border bg-background/60 px-3 py-2 text-xs text-primary break-all">
                  {link.trim()}
                </div>
              )}

              {mode === 'photo' && imageUrl.trim() && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={imageUrl.trim()}
                  alt={t('previewPageName')}
                  className="max-h-60 w-full rounded-md border border-border object-cover"
                />
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Published This Session */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{t('recentTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {recentPosts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('recentEmpty')}</p>
          ) : (
            <div className="space-y-3">
              {recentPosts.map((item) => {
                const targetPostId = item.postId || item.id;
                const fbUrl = `https://www.facebook.com/${encodeURIComponent(targetPostId)}`;
                return (
                  <div
                    key={`${item.id}-${item.publishedAt}`}
                    className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="secondary" className="text-[11px]">
                            {item.mode === 'photo' ? t('typePhoto') : t('typeText')}
                          </Badge>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {t('postIdLabel', { id: targetPostId })}
                          </span>
                        </div>
                        <p className="truncate text-sm text-foreground">
                          {item.summary}
                        </p>
                      </div>
                    </div>
                    <a
                      href={fbUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      {t('viewOnFacebook')}
                      <ExternalLink className="size-3.5" />
                    </a>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
