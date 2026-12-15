'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { createClient } from '@/lib/supabase/client';
import { toast } from 'sonner';
import type { Contact, Tag, ContactTag, CustomField } from '@/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Checkbox } from '@/components/ui/checkbox';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import {
  Search,
  Plus,
  Upload,
  MoreHorizontal,
  Pencil,
  Trash2,
  Loader2,
  Users,
  ChevronLeft,
  ChevronRight,
  SlidersHorizontal,
  Filter,
  X,
} from 'lucide-react';
import { ContactForm } from '@/components/contacts/contact-form';
import { ContactDetailView } from '@/components/contacts/contact-detail-view';
import { ImportModal } from '@/components/contacts/import-modal';
import { CustomFieldsManager } from '@/components/contacts/custom-fields-manager';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { useLocale, useTranslations } from 'next-intl';
import {
  contactSearchFilter,
  contactSearchPattern,
} from '@/lib/contacts/search-filter';
import { pageAfterRangeError, pageAfterShrink } from '@/lib/contacts/page-bounds';
import { DeleteContactDialog } from '@/components/contacts/delete-contact-dialog';
import {
  bulkDeleteContactsApi,
  deleteContactApi,
} from '@/lib/contacts/delete-contact-api';
import {
  buildContactFieldEntries,
  getContactFieldValue,
  intersectContactIdSets,
  sortCustomFields,
  type ContactFieldEntry,
} from '@/lib/contacts/field-filter';

const PAGE_SIZE = 25;

interface ContactWithTags extends Contact {
  tags?: Tag[];
  details?: ContactFieldEntry[];
}

export default function ContactsPage() {
  const t = useTranslations('Contacts.page');
  const locale = useLocale();
  const tGate = useTranslations('GatedButton');
  const supabase = createClient();
  const canEdit = useCan('send-messages');
  const canEditSettings = useCan('edit-settings');

  const [activeSection, setActiveSection] = useState<'all' | 'leads'>('all');
  const [contacts, setContacts] = useState<ContactWithTags[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  // Tag filter — contacts shown must have ANY of these tags (OR).
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  // Lead detail / custom field filters — OR within a field, AND across fields.
  const [customFields, setCustomFields] = useState<CustomField[]>([]);
  const [fieldFilterOptions, setFieldFilterOptions] = useState<
    Record<string, string[]>
  >({});
  const [selectedFieldFilters, setSelectedFieldFilters] = useState<
    Record<string, string[]>
  >({});

  // Modals
  const [formOpen, setFormOpen] = useState(false);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [editContactTags, setEditContactTags] = useState<ContactTag[]>([]);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailContactId, setDetailContactId] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [customFieldsOpen, setCustomFieldsOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Contact | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Bulk selection (page-scoped — only the loaded rows are selectable)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  // All tags for display
  const [tagsMap, setTagsMap] = useState<Record<string, Tag>>({});

  // Guards against out-of-order fetch responses: each fetchContacts run
  // claims a sequence number and only the latest is allowed to commit its
  // results. Without this, rapidly toggling tag filters could let a slower
  // earlier request resolve last and render stale rows.
  const fetchSeq = useRef(0);

  const fetchTags = useCallback(async () => {
    const { data } = await supabase.from('tags').select('*');
    if (data) {
      const map: Record<string, Tag> = {};
      data.forEach((t) => (map[t.id] = t));
      setTagsMap(map);
      // Drop any filter selections whose tag no longer exists (e.g. a tag
      // deleted elsewhere) so it can't linger invisibly in the query.
      setSelectedTagIds((prev) => {
        const pruned = prev.filter((id) => map[id]);
        return pruned.length === prev.length ? prev : pruned;
      });
    }
  }, [supabase]);

  const fetchCustomFields = useCallback(async () => {
    const [fieldsRes, valuesRes] = await Promise.all([
      supabase.from('custom_fields').select('*'),
      supabase.from('contact_custom_values').select('custom_field_id, value'),
    ]);
    if (fieldsRes.data) {
      setCustomFields(sortCustomFields(fieldsRes.data as CustomField[]));
    }
    if (valuesRes.data) {
      const optionSets: Record<string, Set<string>> = {};
      for (const row of valuesRes.data as {
        custom_field_id: string;
        value: string | null;
      }[]) {
        const trimmed = row.value?.trim();
        if (!trimmed) continue;
        optionSets[row.custom_field_id] ??= new Set();
        optionSets[row.custom_field_id].add(trimmed);
      }
      const options: Record<string, string[]> = {};
      for (const [fieldId, set] of Object.entries(optionSets)) {
        options[fieldId] = Array.from(set).sort((a, b) => a.localeCompare(b));
      }
      setFieldFilterOptions(options);
    }
  }, [supabase]);

  const fetchContacts = useCallback(async () => {
    const seq = ++fetchSeq.current;
    setLoading(true);
    // The visible rows are about to change — drop any selection that
    // referred to the old page/search results so the bulk bar can't
    // act on rows the user can no longer see.
    setSelected(new Set());

    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;
    const term = search.trim();
    const activeFieldFilterEntries = Object.entries(selectedFieldFilters).filter(
      ([, values]) => values.length > 0,
    );

    let contactRows: Contact[];
    let count: number;
    let countIsExact = true;

    if (activeFieldFilterEntries.length > 0 || activeSection === 'leads') {
      const filterLookups =
        activeFieldFilterEntries.length > 0
          ? activeFieldFilterEntries.map(([fieldId, values]) =>
              supabase
                .from('contact_custom_values')
                .select('contact_id')
                .eq('custom_field_id', fieldId)
                .in('value', values),
            )
          : [
              supabase
                .from('contact_custom_values')
                .select('contact_id')
                .neq('value', ''),
            ];
      if (selectedTagIds.length > 0) {
        filterLookups.push(
          supabase
            .from('contact_tags')
            .select('contact_id')
            .in('tag_id', selectedTagIds),
        );
      }

      const filterResults = await Promise.all(filterLookups);
      if (seq !== fetchSeq.current) return;
      if (filterResults.some((res) => res.error)) {
        toast.error(t('toastFailedLoad'));
        setLoading(false);
        return;
      }

      const matchedContactIds = Array.from(
        new Set(
          intersectContactIdSets(
            filterResults.map((res) =>
              ((res.data ?? []) as { contact_id: string }[]).map(
                (r) => r.contact_id,
              ),
            ),
          ),
        ),
      );

      if (matchedContactIds.length === 0) {
        setTotalCount(0);
        setContacts([]);
        setLoading(false);
        return;
      }

      let query = supabase
        .from('contacts')
        .select('*', { count: 'exact' })
        .in('id', matchedContactIds)
        .order('created_at', { ascending: false })
        .range(from, to);

      const searchFilter = contactSearchFilter(term, { includeEmail: true });
      if (searchFilter) query = query.or(searchFilter);

      const { data, count: exactCount, error } = await query;
      if (seq !== fetchSeq.current) return;
      const pageInRange = error
        ? pageAfterRangeError(page, PAGE_SIZE, error)
        : null;
      if (pageInRange !== null && pageInRange !== page) {
        setPage(pageInRange);
        return;
      }
      if (error) {
        toast.error(t('toastFailedLoad'));
        setLoading(false);
        return;
      }
      contactRows = data ?? [];
      count = exactCount ?? 0;
    } else if (selectedTagIds.length > 0) {
      // Tag filter active — resolve it server-side (join + distinct +
      // windowed total count + pagination) so a tag covering many
      // contacts can't silently truncate the result or overflow an IN
      // clause. See migration 025_filter_contacts_by_tags.
      const { data, error } = await supabase.rpc('filter_contacts_by_tags', {
        p_tag_ids: selectedTagIds,
        p_search: contactSearchPattern(term),
        p_limit: PAGE_SIZE,
        p_offset: from,
      });
      if (seq !== fetchSeq.current) return; // superseded by a newer fetch
      if (error) {
        toast.error(t('toastFailedLoad'));
        setLoading(false);
        return;
      }
      const rows = (data ?? []) as { contact: Contact; total_count: number }[];
      contactRows = rows.map((r) => r.contact);
      count = rows.length > 0 ? Number(rows[0].total_count) : 0;
      countIsExact = rows.length > 0;
    } else {
      let query = supabase
        .from('contacts')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(from, to);

      const searchFilter = contactSearchFilter(term, { includeEmail: true });
      if (searchFilter) query = query.or(searchFilter);

      const { data, count: exactCount, error } = await query;
      if (seq !== fetchSeq.current) return; // superseded by a newer fetch
      const pageInRange = error
        ? pageAfterRangeError(page, PAGE_SIZE, error)
        : null;
      if (pageInRange !== null && pageInRange !== page) {
        setPage(pageInRange);
        return;
      }
      if (error) {
        toast.error(t('toastFailedLoad'));
        setLoading(false);
        return;
      }
      contactRows = data ?? [];
      count = exactCount ?? 0;
    }

    setTotalCount(count);

    const boundedPage = pageAfterShrink(page, count, PAGE_SIZE, countIsExact);
    if (contactRows.length === 0 && boundedPage !== page) {
      setPage(boundedPage);
      return;
    }

    if (contactRows.length === 0) {
      setContacts([]);
      setLoading(false);
      return;
    }

    // Fetch tags + lead/custom details for these contacts in parallel
    const contactIds = contactRows.map((c) => c.id);
    const [{ data: contactTags }, { data: customValueRows }] = await Promise.all([
      supabase
        .from('contact_tags')
        .select('contact_id, tag_id')
        .in('contact_id', contactIds),
      supabase
        .from('contact_custom_values')
        .select('contact_id, custom_field_id, value')
        .in('contact_id', contactIds),
    ]);
    if (seq !== fetchSeq.current) return; // superseded by a newer fetch

    const tagsByContact: Record<string, string[]> = {};
    contactTags?.forEach((ct) => {
      if (!tagsByContact[ct.contact_id]) tagsByContact[ct.contact_id] = [];
      tagsByContact[ct.contact_id].push(ct.tag_id);
    });

    const valuesByContact: Record<string, Record<string, string>> = {};
    (
      (customValueRows ?? []) as {
        contact_id: string;
        custom_field_id: string;
        value: string | null;
      }[]
    ).forEach((cv) => {
      valuesByContact[cv.contact_id] ??= {};
      if (cv.value) valuesByContact[cv.contact_id][cv.custom_field_id] = cv.value;
    });

    const enriched: ContactWithTags[] = contactRows.map((c) => ({
      ...c,
      tags: (tagsByContact[c.id] ?? [])
        .map((tid) => tagsMap[tid])
        .filter(Boolean),
      details: buildContactFieldEntries(
        customFields,
        valuesByContact[c.id] ?? {},
      ),
    }));

    setContacts(enriched);
    setLoading(false);
  }, [
    supabase,
    activeSection,
    page,
    search,
    selectedTagIds,
    selectedFieldFilters,
    tagsMap,
    customFields,
    t,
  ]);

  // Load-once-on-mount-ish data fetches. Each setter inside runs
  // inside an async promise completion (Supabase await), not
  // synchronously in the effect body, so the cascade the lint rule
  // warns about doesn't apply here.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchTags();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchCustomFields();
  }, [fetchTags, fetchCustomFields]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContacts();
  }, [fetchContacts]);

  function openAddForm() {
    setEditContact(null);
    setEditContactTags([]);
    setFormOpen(true);
  }

  async function openEditForm(contact: Contact) {
    const { data } = await supabase
      .from('contact_tags')
      .select('*')
      .eq('contact_id', contact.id);
    setEditContact(contact);
    setEditContactTags(data ?? []);
    setFormOpen(true);
  }

  function openDetail(contactId: string) {
    setDetailContactId(contactId);
    setDetailOpen(true);
  }

  function confirmDelete(contact: Contact) {
    setDeleteTarget(contact);
    setDeleteConfirmOpen(true);
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleting(true);

    try {
      await deleteContactApi(deleteTarget.id);
      toast.success(t('toastDeleted'));
      setSelected((prev) => {
        if (!prev.has(deleteTarget.id)) return prev;
        const next = new Set(prev);
        next.delete(deleteTarget.id);
        return next;
      });
      fetchContacts();
    } catch {
      toast.error(t('toastFailedDelete'));
    }

    setDeleting(false);
    setDeleteConfirmOpen(false);
    setDeleteTarget(null);
  }

  const allOnPageSelected =
    contacts.length > 0 && contacts.every((c) => selected.has(c.id));
  const someOnPageSelected = contacts.some((c) => selected.has(c.id));

  function toggleSelectAll() {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) {
        contacts.forEach((c) => next.delete(c.id));
      } else {
        contacts.forEach((c) => next.add(c.id));
      }
      return next;
    });
  }

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleBulkDelete() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setDeleting(true);

    try {
      await bulkDeleteContactsApi(ids);
      toast.success(t('toastBulkDeleted', { count: ids.length }));
      setSelected(new Set());
      fetchContacts();
    } catch {
      toast.error(t('toastBulkFailedDelete'));
    }

    setDeleting(false);
    setBulkDeleteOpen(false);
  }

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const hasNext = page < totalPages - 1;
  const hasPrev = page > 0;

  // Tag filter helpers. Every change resets to page 0 — the result set
  // shrinks/grows so page N may no longer be valid (mirrors the search box).
  const allTags = Object.values(tagsMap).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const customFieldById = Object.fromEntries(
    customFields.map((f) => [f.id, f]),
  );
  const activeFieldFiltersList = Object.entries(selectedFieldFilters).flatMap(
    ([fieldId, values]) =>
      values.map((value) => ({
        fieldId,
        fieldName: customFieldById[fieldId]?.field_name ?? fieldId,
        value,
      })),
  );
  const fieldsWithOptions = customFields.filter(
    (f) => (fieldFilterOptions[f.id]?.length ?? 0) > 0,
  );
  const roleField = customFields.find(
    (f) => f.field_name.trim().toLowerCase() === 'role',
  );
  const selectedRoleValues = roleField ? (selectedFieldFilters[roleField.id] ?? []) : [];
  const isVendorOnlyView =
    activeSection === 'leads' &&
    selectedRoleValues.length === 1 &&
    selectedRoleValues[0].trim().toLowerCase() === 'vendor';
  const hasActiveFilters =
    search.trim().length > 0 ||
    selectedTagIds.length > 0 ||
    activeFieldFiltersList.length > 0;

  function toggleTagFilter(tagId: string) {
    setSelectedTagIds((prev) =>
      prev.includes(tagId)
        ? prev.filter((id) => id !== tagId)
        : [...prev, tagId]
    );
    setPage(0);
  }

  function clearTagFilters() {
    setSelectedTagIds([]);
    setPage(0);
  }

  function toggleFieldFilter(fieldId: string, value: string) {
    setSelectedFieldFilters((prev) => {
      const existing = prev[fieldId] ?? [];
      const nextValues = existing.includes(value)
        ? existing.filter((v) => v !== value)
        : [...existing, value];
      const next = { ...prev };
      if (nextValues.length === 0) {
        delete next[fieldId];
      } else {
        next[fieldId] = nextValues;
      }
      return next;
    });
    setPage(0);
  }

  function clearFieldFilters() {
    setSelectedFieldFilters({});
    setPage(0);
  }

  function clearAllFilterSelections() {
    setSelectedTagIds([]);
    setSelectedFieldFilters({});
    setPage(0);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {totalCount > 0 ? t('subtitle', { count: totalCount }) : t('subtitleZero')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canEditSettings && (
            <Button
              variant="outline"
              onClick={() => setCustomFieldsOpen(true)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              <SlidersHorizontal className="size-4" />
              {t('customFieldsBtn')}
            </Button>
          )}
          <GatedButton
            variant="outline"
            canAct={canEdit}
            gateReason={tGate('reasons.addOrImportContacts')}
            onClick={() => setImportOpen(true)}
            className="border-border text-muted-foreground hover:bg-muted"
          >
            <Upload className="size-4" />
            {t('importBtn')}
          </GatedButton>
          <GatedButton
            canAct={canEdit}
            gateReason={tGate('reasons.addOrImportContacts')}
            onClick={openAddForm}
            className="bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            <Plus className="size-4" />
            {t('addContactBtn')}
          </GatedButton>
        </div>
      </div>

      {/* Section tabs: All Contacts vs Leads (button/flow responses) */}
      <div className="flex items-center gap-1 border-b border-border">
        <button
          type="button"
          onClick={() => {
            setActiveSection('all');
            setPage(0);
          }}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
            activeSection === 'all'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          }`}
        >
          {t('tabAllContacts')}
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveSection('leads');
            setPage(0);
          }}
          className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors cursor-pointer ${
            activeSection === 'leads'
              ? 'border-primary text-primary'
              : 'border-transparent text-muted-foreground hover:text-foreground'
          }`}
        >
          {t('tabLeads')}
        </button>
      </div>

      {/* Search + tag filter + lead detail filter */}
      <div className="space-y-2">
        <div className="flex flex-col sm:flex-row flex-wrap gap-2">
          <div className="relative w-full max-w-sm">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                // Reset pagination when the query changes — the result
                // set shrinks/grows, page N may no longer be valid.
                setPage(0);
              }}
              placeholder={t('searchPlaceholder')}
              className="pl-8 bg-card border-border text-foreground placeholder:text-muted-foreground"
            />
          </div>

          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  className="border-border text-muted-foreground hover:bg-muted shrink-0"
                />
              }
            >
              <Filter className="size-4" />
              {t('filterByTags')}
              {selectedTagIds.length > 0 && (
                <span className="ml-1 inline-flex items-center justify-center rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                  {selectedTagIds.length}
                </span>
              )}
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-0">
              <div className="flex items-center justify-between px-3 py-2 border-b border-border">
                <span className="text-sm font-medium text-popover-foreground">
                  {t('filterByTags')}
                </span>
                {selectedTagIds.length > 0 && (
                  <button
                    onClick={clearTagFilters}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('clearAll')}
                  </button>
                )}
              </div>
              {allTags.length === 0 ? (
                <p className="px-3 py-4 text-sm text-muted-foreground text-center">
                  {t('noTagsYet')}
                </p>
              ) : (
                <div className="max-h-64 overflow-y-auto py-1">
                  {allTags.map((tag) => (
                    <label
                      key={tag.id}
                      className="flex items-center gap-2.5 px-3 py-1.5 cursor-pointer hover:bg-muted/50"
                    >
                      <Checkbox
                        checked={selectedTagIds.includes(tag.id)}
                        onCheckedChange={() => toggleTagFilter(tag.id)}
                        aria-label={t('filterByTag', { name: tag.name })}
                      />
                      <span
                        className="size-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: tag.color }}
                      />
                      <span className="text-sm text-popover-foreground truncate">
                        {tag.name}
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </PopoverContent>
          </Popover>

          <Popover>
            <PopoverTrigger
              render={
                <Button
                  variant="outline"
                  className="border-border text-muted-foreground hover:bg-muted shrink-0"
                />
              }
            >
              <SlidersHorizontal className="size-4" />
              {t('filterByDetails')}
              {activeFieldFiltersList.length > 0 && (
                <span className="ml-1 inline-flex items-center justify-center rounded-full bg-primary px-1.5 text-[10px] font-semibold text-primary-foreground">
                  {activeFieldFiltersList.length}
                </span>
              )}
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80 p-0">
              <div className="flex items-center justify-between px-3 py-2 border-b border-border">
                <span className="text-sm font-medium text-popover-foreground">
                  {t('filterByDetails')}
                </span>
                {activeFieldFiltersList.length > 0 && (
                  <button
                    onClick={clearFieldFilters}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('clearAll')}
                  </button>
                )}
              </div>
              {fieldsWithOptions.length === 0 ? (
                <p className="px-3 py-4 text-sm text-muted-foreground text-center">
                  {t('noDetailsYet')}
                </p>
              ) : (
                <div className="max-h-80 overflow-y-auto divide-y divide-border">
                  {fieldsWithOptions.map((field) => {
                    const options = fieldFilterOptions[field.id] ?? [];
                    const chosen = selectedFieldFilters[field.id] ?? [];
                    return (
                      <div key={field.id} className="px-3 py-2.5 space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">
                          {field.field_name}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {options.map((value) => {
                            const active = chosen.includes(value);
                            return (
                              <button
                                key={value}
                                type="button"
                                onClick={() => toggleFieldFilter(field.id, value)}
                                className={`rounded-md px-2 py-0.5 text-xs transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-primary text-primary-foreground font-medium'
                                    : 'bg-muted text-popover-foreground hover:bg-muted/80'
                                }`}
                              >
                                {value}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </PopoverContent>
          </Popover>
        </div>

        {/* Active tag & detail filter chips */}
        {(selectedTagIds.length > 0 || activeFieldFiltersList.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedTagIds.map((id) => {
              const tag = tagsMap[id];
              if (!tag) return null;
              return (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium"
                  style={{
                    backgroundColor: tag.color + '20',
                    color: tag.color,
                  }}
                >
                  {tag.name}
                  <button
                    onClick={() => toggleTagFilter(id)}
                    aria-label={t('removeTagFilter', { name: tag.name })}
                    className="hover:opacity-70"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              );
            })}
            {activeFieldFiltersList.map((f) => (
              <span
                key={`${f.fieldId}:${f.value}`}
                className="inline-flex items-center gap-1 rounded-full bg-primary/15 text-primary px-2 py-0.5 text-[11px] font-medium"
              >
                <span>
                  {f.fieldName}: {f.value}
                </span>
                <button
                  onClick={() => toggleFieldFilter(f.fieldId, f.value)}
                  aria-label={t('removeDetailFilter', {
                    label: f.fieldName,
                    value: f.value,
                  })}
                  className="hover:opacity-70"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
            <button
              onClick={clearAllFilterSelections}
              className="text-xs text-muted-foreground hover:text-foreground px-1"
            >
              {t('clearAll')}
            </button>
          </div>
        )}

        {/* Quick-filter dropdowns directly visible inside the Leads section */}
        {activeSection === 'leads' && fieldsWithOptions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {fieldsWithOptions.map((field) => {
              const options = fieldFilterOptions[field.id] ?? [];
              const currentVal =
                selectedFieldFilters[field.id]?.length === 1
                  ? selectedFieldFilters[field.id][0]
                  : '';
              return (
                <select
                  key={field.id}
                  aria-label={field.field_name}
                  value={currentVal}
                  onChange={(e) => {
                    const val = e.target.value;
                    setSelectedFieldFilters((prev) => {
                      const next = { ...prev };
                      if (!val) {
                        delete next[field.id];
                      } else {
                        next[field.id] = [val];
                      }
                      return next;
                    });
                    setPage(0);
                  }}
                  className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                >
                  <option value="">
                    {t('allOption', { field: field.field_name })}
                  </option>
                  {options.map((opt) => (
                    <option key={opt} value={opt}>
                      {field.field_name}: {opt}
                    </option>
                  ))}
                </select>
              );
            })}
          </div>
        )}
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div className="flex items-center justify-between gap-4 rounded-lg border border-border bg-muted/40 px-4 py-2">
          <p className="text-sm text-foreground">
            {t('selectedCount', { count: selected.size })}
          </p>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelected(new Set())}
              className="text-muted-foreground hover:text-foreground"
            >
              {t('clearSelection')}
            </Button>
            <GatedButton
              variant="destructive"
              size="sm"
              canAct={canEdit}
              gateReason={tGate('reasons.deleteContacts')}
              onClick={() => setBulkDeleteOpen(true)}
            >
              <Trash2 className="size-4" />
              {t('deleteSelected')}
            </GatedButton>
          </div>
        </div>
      )}

      {/* Table */}
      <div className="rounded-lg border border-border overflow-hidden">
        <Table>
          <TableHeader>
            {activeSection === 'leads' ? (
              isVendorOnlyView ? (
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="w-10">
                    <Checkbox
                      checked={allOnPageSelected}
                      indeterminate={!allOnPageSelected && someOnPageSelected}
                      onCheckedChange={toggleSelectAll}
                      disabled={contacts.length === 0}
                      aria-label={t('selectAllOnPage')}
                    />
                  </TableHead>
                  <TableHead className="text-muted-foreground">{t('tableColumns.name')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('leadColumns.role')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('leadColumns.products')}</TableHead>
                  <TableHead className="text-muted-foreground hidden sm:table-cell">{t('leadColumns.location')}</TableHead>
                  <TableHead className="text-muted-foreground hidden md:table-cell">{t('leadColumns.contactDetails')}</TableHead>
                  <TableHead className="text-muted-foreground hidden md:table-cell">{t('leadColumns.additionalDetails')}</TableHead>
                  <TableHead className="text-muted-foreground w-12" />
                </TableRow>
              ) : (
                <TableRow className="border-border hover:bg-transparent">
                  <TableHead className="w-10">
                    <Checkbox
                      checked={allOnPageSelected}
                      indeterminate={!allOnPageSelected && someOnPageSelected}
                      onCheckedChange={toggleSelectAll}
                      disabled={contacts.length === 0}
                      aria-label={t('selectAllOnPage')}
                    />
                  </TableHead>
                  <TableHead className="text-muted-foreground">{t('tableColumns.name')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('leadColumns.role')}</TableHead>
                  <TableHead className="text-muted-foreground">{t('leadColumns.projectType')}</TableHead>
                  <TableHead className="text-muted-foreground hidden sm:table-cell">{t('leadColumns.size')}</TableHead>
                  <TableHead className="text-muted-foreground hidden md:table-cell">{t('leadColumns.status')}</TableHead>
                  <TableHead className="text-muted-foreground hidden md:table-cell">{t('leadColumns.location')}</TableHead>
                  <TableHead className="text-muted-foreground hidden sm:table-cell">{t('leadColumns.notes')}</TableHead>
                  <TableHead className="text-muted-foreground w-12" />
                </TableRow>
              )
            ) : (
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="w-10">
                  <Checkbox
                    checked={allOnPageSelected}
                    indeterminate={!allOnPageSelected && someOnPageSelected}
                    onCheckedChange={toggleSelectAll}
                    disabled={contacts.length === 0}
                    aria-label={t('selectAllOnPage')}
                  />
                </TableHead>
                <TableHead className="text-muted-foreground">{t('tableColumns.name')}</TableHead>
                <TableHead className="text-muted-foreground">{t('tableColumns.phone')}</TableHead>
                <TableHead className="text-muted-foreground hidden sm:table-cell">{t('tableColumns.details')}</TableHead>
                <TableHead className="text-muted-foreground hidden md:table-cell">{t('tableColumns.email')}</TableHead>
                <TableHead className="text-muted-foreground hidden lg:table-cell">{t('tableColumns.company')}</TableHead>
                <TableHead className="text-muted-foreground hidden md:table-cell">{t('tableColumns.tags')}</TableHead>
                <TableHead className="text-muted-foreground hidden lg:table-cell">{t('tableColumns.createdAt')}</TableHead>
                <TableHead className="text-muted-foreground w-12" />
              </TableRow>
            )}
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow className="border-border">
                <TableCell colSpan={isVendorOnlyView ? 8 : 9} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Loader2 className="size-6 animate-spin text-primary" />
                    <p className="text-sm text-muted-foreground">{t('loading')}</p>
                  </div>
                </TableCell>
              </TableRow>
            ) : contacts.length === 0 ? (
              <TableRow className="border-border">
                <TableCell colSpan={isVendorOnlyView ? 8 : 9} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Users className="size-8 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">
                      {hasActiveFilters
                        ? t('noContactsMatch')
                        : activeSection === 'leads'
                          ? t('noLeadsYet')
                          : t('noContactsYet')}
                    </p>
                    {!hasActiveFilters && activeSection === 'all' && (
                      <GatedButton
                        canAct={canEdit}
                        gateReason={tGate('reasons.addOrImportContacts')}
                        variant="outline"
                        size="sm"
                        onClick={openAddForm}
                        className="mt-2 border-border text-muted-foreground hover:bg-muted"
                      >
                        <Plus className="size-3.5" />
                        {t('addFirstContact')}
                      </GatedButton>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              contacts.map((contact) => {
                const role = getContactFieldValue(contact.details, 'Role');
                const projectType = getContactFieldValue(contact.details, 'Project Type');
                const bhk = getContactFieldValue(contact.details, 'BHK');
                const sqft = getContactFieldValue(contact.details, 'Sq. Ft.');
                const sizeVal = bhk || sqft;
                const projectStatus = getContactFieldValue(contact.details, 'Project Status');
                const location = getContactFieldValue(contact.details, 'Location');
                const products = getContactFieldValue(contact.details, 'Products');
                const contactDetails = getContactFieldValue(contact.details, 'Contact Details');
                const extraDetails = getContactFieldValue(contact.details, 'Additional Details');
                const leadNotes = [products, contactDetails, extraDetails].filter(Boolean);

                return (
                  <TableRow
                    key={contact.id}
                    className="border-border hover:bg-muted/50 cursor-pointer"
                    onClick={() => openDetail(contact.id)}
                  >
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={selected.has(contact.id)}
                        onCheckedChange={() => toggleSelect(contact.id)}
                        aria-label={t('selectContact', { name: contact.name || contact.phone })}
                      />
                    </TableCell>
                    {activeSection === 'leads' ? (
                      isVendorOnlyView ? (
                        <>
                          <TableCell className="text-foreground font-medium">
                            <div>
                              {contact.name || <span className="text-muted-foreground italic">{t('unnamed')}</span>}
                            </div>
                            <div className="text-muted-foreground font-mono text-[11px]">
                              {contact.phone}
                            </div>
                          </TableCell>
                          <TableCell>
                            {role ? (
                              <span className="inline-flex items-center rounded-full bg-primary/15 text-primary px-2 py-0.5 text-xs font-medium">
                                {role}
                              </span>
                            ) : (
                              <span className="text-muted-foreground text-xs">-</span>
                            )}
                          </TableCell>
                          <TableCell className="text-sm text-foreground">
                            {products || <span className="text-muted-foreground text-xs">-</span>}
                          </TableCell>
                          <TableCell className="hidden sm:table-cell text-sm text-foreground">
                            {location || <span className="text-muted-foreground text-xs">-</span>}
                          </TableCell>
                          <TableCell className="hidden md:table-cell text-sm text-foreground">
                            {contactDetails || <span className="text-muted-foreground text-xs">-</span>}
                          </TableCell>
                          <TableCell className="hidden md:table-cell max-w-xs text-xs text-muted-foreground">
                            {extraDetails || '-'}
                          </TableCell>
                        </>
                      ) : (
                        <>
                          <TableCell className="text-foreground font-medium">
                            <div>
                              {contact.name || <span className="text-muted-foreground italic">{t('unnamed')}</span>}
                            </div>
                            <div className="text-muted-foreground font-mono text-[11px]">
                              {contact.phone}
                            </div>
                          </TableCell>
                          <TableCell>
                            {role ? (
                              <span className="inline-flex items-center rounded-full bg-primary/15 text-primary px-2 py-0.5 text-xs font-medium">
                                {role}
                              </span>
                            ) : (
                              <span className="text-muted-foreground text-xs">-</span>
                            )}
                          </TableCell>
                          <TableCell className="text-sm text-foreground">
                            {projectType ? (
                              projectType
                            ) : role?.toLowerCase() === 'vendor' && products ? (
                              <span>
                                <span className="text-xs text-muted-foreground">{t('leadColumns.products')}: </span>
                                {products}
                              </span>
                            ) : (
                              <span className="text-muted-foreground text-xs">-</span>
                            )}
                          </TableCell>
                          <TableCell className="hidden sm:table-cell text-sm text-foreground">
                            {sizeVal ? (
                              sizeVal
                            ) : role?.toLowerCase() === 'vendor' && contactDetails ? (
                              <span>
                                <span className="text-xs text-muted-foreground">{t('leadColumns.contactDetails')}: </span>
                                {contactDetails}
                              </span>
                            ) : (
                              <span className="text-muted-foreground text-xs">-</span>
                            )}
                          </TableCell>
                          <TableCell className="hidden md:table-cell text-sm text-foreground">
                            {projectStatus || <span className="text-muted-foreground text-xs">-</span>}
                          </TableCell>
                          <TableCell className="hidden md:table-cell text-sm text-foreground">
                            {location || <span className="text-muted-foreground text-xs">-</span>}
                          </TableCell>
                          <TableCell className="hidden sm:table-cell max-w-xs text-xs text-muted-foreground">
                            {role?.toLowerCase() === 'vendor'
                              ? (extraDetails || '-')
                              : leadNotes.length > 0
                                ? leadNotes.join(' · ')
                                : '-'}
                          </TableCell>
                        </>
                      )
                    ) : (
                      <>
                        <TableCell className="text-foreground font-medium">
                          <div>
                            {contact.name || <span className="text-muted-foreground italic">{t('unnamed')}</span>}
                          </div>
                          {contact.details && contact.details.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1 sm:hidden">
                              {contact.details.slice(0, 3).map((d) => (
                                <span
                                  key={d.fieldId}
                                  className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-foreground"
                                >
                                  <span className="text-muted-foreground">{d.fieldName}:</span>
                                  <span>{d.value}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground font-mono text-xs">
                          {contact.phone}
                        </TableCell>
                        <TableCell className="hidden sm:table-cell max-w-xs">
                          {contact.details && contact.details.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {contact.details.map((d) => (
                                <span
                                  key={d.fieldId}
                                  className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground"
                                >
                                  <span className="text-muted-foreground">{d.fieldName}:</span>
                                  <span className="font-medium">{d.value}</span>
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-muted-foreground text-xs">-</span>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground hidden md:table-cell text-sm">
                          {contact.email || <span className="text-muted-foreground">-</span>}
                        </TableCell>
                        <TableCell className="text-muted-foreground hidden lg:table-cell text-sm">
                          {contact.company || <span className="text-muted-foreground">-</span>}
                        </TableCell>
                        <TableCell className="hidden md:table-cell">
                          <div className="flex flex-wrap gap-1">
                            {contact.tags && contact.tags.length > 0 ? (
                              contact.tags.slice(0, 3).map((tag) => (
                                <span
                                  key={tag.id}
                                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium"
                                  style={{
                                    backgroundColor: tag.color + '20',
                                    color: tag.color,
                                  }}
                                >
                                  {tag.name}
                                </span>
                              ))
                            ) : (
                              <span className="text-muted-foreground text-xs">-</span>
                            )}
                            {contact.tags && contact.tags.length > 3 && (
                              <span className="text-[10px] text-muted-foreground">
                                +{contact.tags.length - 3}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-xs hidden lg:table-cell">
                          {new Date(contact.created_at).toLocaleDateString(locale, {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                          })}
                        </TableCell>
                      </>
                    )}
                  <TableCell onClick={(e) => e.stopPropagation()}>
                    <div className="flex items-center justify-end gap-1">
                      <GatedButton
                        variant="ghost"
                        size="icon-sm"
                        canAct={canEdit}
                        gateReason={tGate('reasons.deleteContacts')}
                        aria-label={t('deleteAction')}
                        title={t('deleteAction')}
                        onClick={() => confirmDelete(contact)}
                        className="text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                      >
                        <Trash2 className="size-4" />
                      </GatedButton>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className="text-muted-foreground hover:text-foreground"
                            />
                          }
                        >
                          <MoreHorizontal className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent
                          align="end"
                          className="bg-popover border-border"
                        >
                          <DropdownMenuItem
                            onClick={() => openEditForm(contact)}
                            className="text-popover-foreground focus:bg-muted focus:text-foreground"
                          >
                            <Pencil className="size-4" />
                            {t('editAction')}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator className="bg-border" />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={!canEdit}
                            onClick={() => confirmDelete(contact)}
                          >
                            <Trash2 className="size-4" />
                            {t('deleteAction')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            {t('showingPagination', {
              start: page * PAGE_SIZE + 1,
              end: Math.min((page + 1) * PAGE_SIZE, totalCount),
              total: totalCount
            })}
          </p>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-sm"
              disabled={!hasPrev}
              onClick={() => setPage((p) => p - 1)}
              className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            >
              <ChevronLeft className="size-4" />
            </Button>
            <span className="text-xs text-muted-foreground px-2">
              {t('pageCount', { page: page + 1, total: totalPages })}
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              disabled={!hasNext}
              onClick={() => setPage((p) => p + 1)}
              className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Contact Form Dialog */}
      <ContactForm
        open={formOpen}
        onOpenChange={setFormOpen}
        contact={editContact}
        contactTags={editContactTags}
        onSaved={() => {
          fetchContacts();
          fetchTags();
        }}
        onViewExisting={(id) => {
          setFormOpen(false);
          openDetail(id);
        }}
      />

      {/* Contact Detail Sheet */}
      <ContactDetailView
        open={detailOpen}
        onOpenChange={setDetailOpen}
        contactId={detailContactId}
        onUpdated={() => {
          fetchContacts();
          fetchCustomFields();
        }}
        onDeleted={() => {
          setDetailOpen(false);
          setDetailContactId(null);
          fetchContacts();
          fetchCustomFields();
        }}
      />

      {/* Import Modal */}
      <ImportModal
        open={importOpen}
        onOpenChange={setImportOpen}
        onImported={fetchContacts}
      />

      {/* Custom Fields Manager (admin+) */}
      {canEditSettings && (
        <CustomFieldsManager
          open={customFieldsOpen}
          onOpenChange={(open) => {
            setCustomFieldsOpen(open);
            if (!open) fetchCustomFields();
          }}
        />
      )}

      {/* Delete Confirmation */}
      <DeleteContactDialog
        open={deleteConfirmOpen}
        onOpenChange={(open) => {
          setDeleteConfirmOpen(open);
          if (!open) setDeleteTarget(null);
        }}
        contactName={deleteTarget?.name || deleteTarget?.phone || ''}
        deleting={deleting}
        onConfirm={handleDelete}
      />

      {/* Bulk Delete Confirmation */}
      <Dialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">
              {t('deleteBulkTitle')}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {t('deleteBulkDesc', { count: selected.size })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button
              variant="outline"
              onClick={() => setBulkDeleteOpen(false)}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleBulkDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 className="size-4 animate-spin" />}
              {t('deleteBtn')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
