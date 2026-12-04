import type { FetchOptions, FetchResult, MailProvider, MailboxRef, SendResult } from './providers';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** A Gmail call that hangs must not stall the mail check for every inbox. */
const TIMEOUT_MS = 60_000;

export type Fetcher = typeof fetch;

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

/**
 * Gmail through the free Gmail API (owner O-2). Reads new inbox mail with the history
 * API (cursor = historyId) and sends with messages.send. Uses only `fetch`; no SDK.
 */
export class GmailProvider implements MailProvider {
  private tokens = new Map<string, { token: string; expires: number }>();

  constructor(
    private readonly client: () => GoogleClient,
    private readonly http: Fetcher = fetch,
  ) {}

  async fetchNew(box: MailboxRef, opts: FetchOptions = {}): Promise<FetchResult> {
    const token = await this.accessToken(box);
    if (!box.cursor) {
      // First sync: start from now, so connecting doesn't import the whole mailbox.
      const profile = await this.json<{ historyId: string }>(`${API}/profile`, token);
      return { messages: [], cursor: profile.historyId };
    }
    const ids: string[] = [];
    let cursor = box.cursor;
    let pageToken: string | undefined;
    try {
      do {
        const q = new URLSearchParams({ startHistoryId: box.cursor, historyTypes: 'messageAdded', labelId: 'INBOX' });
        if (pageToken) q.set('pageToken', pageToken);
        const page = await this.json<{
          history?: { messagesAdded?: { message: { id: string; labelIds?: string[] } }[] }[];
          historyId: string;
          nextPageToken?: string;
        }>(`${API}/history?${q}`, token);
        for (const h of page.history ?? [])
          for (const m of h.messagesAdded ?? []) if (!ids.includes(m.message.id)) ids.push(m.message.id);
        cursor = page.historyId;
        pageToken = page.nextPageToken;
      } while (pageToken);
    } catch (err) {
      // An expired history id (404): Gmail keeps its change history for about a week, so this
      // happens after a long stall. Fall back to every inbox email since `since` (the last email
      // imported, less a day; else the last day), oldest first; the inbound log de-duplicates
      // anything already processed, and `max` below spreads the download over several polls.
      if (!(err instanceof GmailError) || err.status !== 404) throw err;
      const after = Math.floor((opts.since?.getTime() ?? Date.now() - 86_400_000) / 1000);
      const listed: string[] = [];
      let page: string | undefined;
      do {
        const q = new URLSearchParams({ q: `in:inbox after:${after}`, maxResults: '500' });
        if (page) q.set('pageToken', page);
        const list = await this.json<{ messages?: { id: string }[]; nextPageToken?: string }>(
          `${API}/messages?${q}`,
          token,
        );
        listed.push(...(list.messages ?? []).map((m) => m.id));
        page = list.nextPageToken;
      } while (page && listed.length < 5000);
      ids.push(...listed.reverse());
      cursor = (await this.json<{ historyId: string }>(`${API}/profile`, token)).historyId;
    }
    // Catching up on a big backlog (2026-11-24: support@ fell behind and every poll tried to download
    // all of it, ran out of Gmail's per-user-per-minute quota half way, saved nothing and started again
    // the next minute - for hours). Now: skip emails already imported, download at most `max` per poll,
    // and if Gmail says "quota" part way, keep what we have. The cursor only moves on once everything
    // listed has been looked at; until then the next poll lists the same range and carries on.
    const known = opts.known && ids.length ? await opts.known(ids) : new Set<string>();
    const todo = ids.filter((id) => !known.has(id));
    const max = opts.max ?? 100;
    let more = todo.length > max;
    const messages = [];
    for (const id of todo.slice(0, max)) {
      let m: { id: string; threadId: string; raw: string };
      try {
        m = await this.json<{ id: string; threadId: string; raw: string }>(`${API}/messages/${id}?format=raw`, token);
      } catch (err) {
        // Deleted forever in Gmail before we read it: nothing to import. Skipping it (rather than
        // failing the batch) stops one vanished email from blocking every email after it.
        if (err instanceof GmailError && err.status === 404) continue;
        if (err instanceof GmailError && (err.status === 403 || err.status === 429) && messages.length) {
          more = true;
          break;
        }
        throw err;
      }
      messages.push({ providerId: m.id, threadId: m.threadId, raw: Buffer.from(m.raw, 'base64url') });
    }
    return { messages, cursor: more ? box.cursor : cursor };
  }

  async send(box: MailboxRef, raw: Buffer, opts: { threadId?: string }): Promise<SendResult> {
    const token = await this.accessToken(box);
    const sent = await this.json<{ id: string; threadId: string }>(`${API}/messages/send`, token, {
      method: 'POST',
      body: JSON.stringify({ raw: raw.toString('base64url'), ...(opts.threadId ? { threadId: opts.threadId } : {}) }),
    });
    // Read back the Message-ID Gmail stored, so customers' replies thread to the ticket.
    const meta = await this.json<{ payload?: { headers?: { name: string; value: string }[] } }>(
      `${API}/messages/${sent.id}?format=metadata&metadataHeaders=Message-ID`,
      token,
    );
    const messageId = meta.payload?.headers?.find((h) => h.name.toLowerCase() === 'message-id')?.value;
    return { providerId: sent.id, threadId: sent.threadId, messageId };
  }

  async archiveThreads(box: MailboxRef, threadIds: string[]): Promise<void> {
    await this.modifyThreads(box, threadIds, { removeLabelIds: ['INBOX'] });
  }

  async unarchiveThreads(box: MailboxRef, threadIds: string[]): Promise<void> {
    await this.modifyThreads(box, threadIds, { addLabelIds: ['INBOX'] });
  }

  private async modifyThreads(box: MailboxRef, threadIds: string[], change: object): Promise<void> {
    const token = await this.accessToken(box);
    for (const id of threadIds) {
      try {
        await this.json(`${API}/threads/${encodeURIComponent(id)}/modify`, token, {
          method: 'POST',
          body: JSON.stringify(change),
        });
      } catch (err) {
        // Already deleted in Gmail: nothing left to archive.
        if (err instanceof GmailError && err.status === 404) continue;
        throw err;
      }
    }
  }

  private async accessToken(box: MailboxRef): Promise<string> {
    const cached = this.tokens.get(box.id);
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    const refreshToken = box.credentials?.refreshToken;
    if (!refreshToken) throw new GmailError(401, 'This mailbox is not connected to Google yet.');
    const { clientId, clientSecret } = this.client();
    const res = await this.http(TOKEN_URL, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !body.access_token)
      throw new GmailError(
        res.status,
        `Google refused the mailbox credentials (${body.error ?? res.status}). Reconnect the mailbox.`,
      );
    this.tokens.set(box.id, { token: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  private async json<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
    const res = await this.http(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    });
    if (!res.ok) throw new GmailError(res.status, `Gmail API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  }
}

export class GmailError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
