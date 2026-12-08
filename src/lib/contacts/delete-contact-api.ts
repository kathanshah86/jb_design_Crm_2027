async function parseApiError(response: Response, fallback: string): Promise<string> {
  const payload = (await response.json().catch(() => null)) as {
    error?: unknown;
  } | null;
  return typeof payload?.error === 'string' && payload.error.trim()
    ? payload.error
    : fallback;
}

export async function deleteContactApi(contactId: string): Promise<void> {
  const response = await fetch(`/api/contacts/${encodeURIComponent(contactId)}`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    throw new Error(await parseApiError(response, 'Failed to delete contact'));
  }
}

export async function bulkDeleteContactsApi(ids: string[]): Promise<void> {
  const response = await fetch('/api/contacts/bulk-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  if (!response.ok) {
    throw new Error(await parseApiError(response, 'Failed to delete contacts'));
  }
}
