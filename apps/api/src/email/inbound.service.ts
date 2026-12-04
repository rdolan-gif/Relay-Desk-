import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import {
  applyRoutingRules,
  automaticState,
  baseSubject,
  classifyInbound,
  cleanMessageId,
  decideThread,
  parseReferences,
  diffFields,
  pickContact,
  renderTemplate,
  shouldAutoRespond,
  shouldCreateContact,
  ticketIdFromSubject,
  type RoutingRule,
  type ThreadCandidate,
} from '@relay-desk/domain';
import { DB, type Db, type DbOrTx } from '../db/db';
import {
  accounts,
  activities,
  attachments,
  contacts,
  crmDatabases,
  emailMessages,
  inboundLog,
  mailboxQueues,
  tickets,
} from '../db/schema';
import { contactFlat } from '../crm/contacts.service';
import { HistoryService } from '../history/history.service';
import { NotificationsService } from '../notifications/notifications.service';
import { StorageService } from '../storage/storage.service';
import { TicketsService } from '../tickets/tickets.service';
import { sanitizeEmailHtml } from './email-html';
import { MailboxesService, type MailboxRow } from './mailboxes.service';
import { OutboundService } from './outbound.service';
import { MAIL_PROVIDERS, type FetchedMessage, type MailProviders } from './providers';
import { RoutingRulesService } from './routing-rules.service';
import { TemplatesService } from './templates.service';

export type InboundOutcome =
  | { outcome: 'duplicate' }
  | { outcome: 'dropped_loop' }
  | { outcome: 'bounce'; matched: boolean }
  | { outcome: 'failed'; error: string }
  | { outcome: 'appended' | 'created'; ticketId: number; activityId: string; autoResponded: boolean };

/**
 * Errors that mean "try the whole batch again later" rather than "this email is broken": the
 * database or file storage being unreachable or full (Postgres classes 08 connection, 40
 * transaction rollback, 53 resources, 57 operator intervention, 58 system error; node network
 * and disk codes). Any other error while processing one email (a data error, a parsing crash,
 * a rule that refuses it) is logged as failed and that email skipped, so one email can never
 * stop every email after it from arriving.
 */
const OUTAGE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOSPC', 'EACCES', 'EROFS', 'EIO']);
export function isOutageError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 10; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && (/^(08|40|53|57|58)/.test(code) || OUTAGE_CODES.has(code))) return true;
    if (e instanceof Error && /connection terminated|timeout exceeded when trying to connect/i.test(e.message))
      return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Postgres text can't hold NUL characters; some broken mailers send them. */
const stripNul = <T>(v: T): T => (typeof v === 'string' ? (v.replaceAll('\u0000', '') as T) : v);

const flatten = (a: AddressObject | AddressObject[] | undefined) =>
  (Array.isArray(a) ? a : a ? [a] : [])
    .flatMap((x) => x.value)
    .filter((v) => v.address)
    .map((v) => ({ ...(v.name ? { name: stripNul(v.name) } : {}), address: stripNul(v.address!.toLowerCase()) }));

/**
 * The inbound pipeline (spec 11.2): fetch → store raw → loop/bounce check → thread →
 * match contact → append or create (routing rules on new tickets) → automatic state →
 * auto-response. Each provider message is processed once (inbound_log).
 */
@Injectable()
export class InboundService {
  private readonly log = new Logger('Inbound');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(MailboxesService) private readonly mailboxes: MailboxesService,
    @Inject(MAIL_PROVIDERS) private readonly providers: MailProviders,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(TicketsService) private readonly tickets: TicketsService,
    @Inject(RoutingRulesService) private readonly rules: RoutingRulesService,
    @Inject(TemplatesService) private readonly templates: TemplatesService,
    @Inject(OutboundService) private readonly outbound: OutboundService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
    @Inject(HistoryService) private readonly history: HistoryService,
  ) {}

  /** Checks every active, connected mailbox once. */
  async syncAll(): Promise<void> {
    const boxes = await this.db
      .select()
      .from(mailboxQueues)
      .where(and(isNull(mailboxQueues.deletedAt), eq(mailboxQueues.active, true)));
    for (const box of boxes) {
      if (box.provider === 'gmail' && !box.credentialsEnc) continue;
      await this.syncMailbox(box.id).catch((err: unknown) => this.log.error(`${box.address}: ${String(err)}`));
    }
  }

  /** Syncs in progress, per mailbox: the poll and "Sync now" must not import the same emails twice. */
  private readonly syncing = new Map<string, Promise<InboundOutcome[]>>();

  async syncMailbox(queueId: string): Promise<InboundOutcome[]> {
    const running = this.syncing.get(queueId);
    if (running) return running;
    const run = this.syncMailboxOnce(queueId).finally(() => this.syncing.delete(queueId));
    this.syncing.set(queueId, run);
    return run;
  }

  private async syncMailboxOnce(queueId: string): Promise<InboundOutcome[]> {
    const box = await this.mailboxes.find(queueId);
    try {
      const [last] = await this.db
        .select({ at: sql<string | null>`max(${inboundLog.createdAt})` })
        .from(inboundLog)
        .where(eq(inboundLog.queueId, box.id));
      const res = await this.providers[box.provider].fetchNew(this.mailboxes.ref(box), {
        // A day's overlap: the inbound log skips anything already imported.
        since: last?.at ? new Date(new Date(last.at).getTime() - 86_400_000) : undefined,
        known: async (ids) => {
          const seen = new Set<string>();
          for (let i = 0; i < ids.length; i += 500) {
            const rows = await this.db
              .select({ id: inboundLog.providerMessageId })
              .from(inboundLog)
              .where(and(eq(inboundLog.queueId, box.id), inArray(inboundLog.providerMessageId, ids.slice(i, i + 500))));
            for (const r of rows) if (r.id) seen.add(r.id);
          }
          return seen;
        },
      });
      const outcomes: InboundOutcome[] = [];
      for (const m of res.messages) {
        try {
          outcomes.push(await this.processMessage(box, m));
        } catch (err) {
          if (isOutageError(err)) throw err;
          const cause = (err as { cause?: { message?: string } }).cause?.message ?? String(err);
          this.log.warn(`${box.address}: skipped message ${m.providerId}: ${cause}`);
          await this.logOutcome(this.db, box.id, m.providerId, 'failed', null, null, cause.slice(0, 500));
          outcomes.push({ outcome: 'failed', error: cause });
        }
      }
      await this.db
        .update(mailboxQueues)
        .set({ syncCursor: res.cursor, lastSyncAt: new Date(), lastError: null })
        .where(eq(mailboxQueues.id, box.id));
      return outcomes;
    } catch (err) {
      await this.db
        .update(mailboxQueues)
        .set({ lastError: err instanceof Error ? err.message.slice(0, 500) : String(err), lastSyncAt: new Date() })
        .where(eq(mailboxQueues.id, box.id));
      throw err;
    }
  }

  async processMessage(box: MailboxRow, m: FetchedMessage): Promise<InboundOutcome> {
    const [seen] = await this.db
      .select()
      .from(inboundLog)
      .where(and(eq(inboundLog.queueId, box.id), eq(inboundLog.providerMessageId, m.providerId)));
    if (seen) return { outcome: 'duplicate' };

    const parsed = await simpleParser(m.raw);
    parsed.subject = stripNul(parsed.subject);
    parsed.text = stripNul(parsed.text);
    parsed.html = stripNul(parsed.html);
    const stored = await this.storage.put(`mail/${box.id}/in`, m.raw, 'eml');
    const from = flatten(parsed.from)[0] ?? { address: 'unknown@unknown' };
    const headers = Object.fromEntries([...parsed.headers.keys()].map((k) => [k.toLowerCase(), headerText(parsed, k)]));
    const ourAddresses = await this.mailboxes.allAddresses();
    const cls = classifyInbound({ from: from.address, headers }, ourAddresses);

    if (cls.kind === 'loop') {
      await this.logOutcome(this.db, box.id, m.providerId, 'dropped_loop', null, null, `from ${from.address}`);
      return { outcome: 'dropped_loop' };
    }
    const messageId = parsed.messageId ? cleanMessageId(parsed.messageId) : null;
    const inReplyTo = parsed.inReplyTo ? cleanMessageId(parsed.inReplyTo) : null;
    const references = [
      ...new Set([
        ...(Array.isArray(parsed.references)
          ? parsed.references.map(cleanMessageId)
          : parseReferences(parsed.references)),
        ...(inReplyTo ? [inReplyTo] : []),
      ]),
    ];

    if (cls.kind === 'bounce') {
      // A bounce marks our original email Failed (spec 11.4) instead of opening a ticket.
      const matched = await this.outbound.markBounced(
        this.db,
        references,
        'The email bounced: ' + (parsed.subject ?? '').slice(0, 200),
      );
      await this.logOutcome(this.db, box.id, m.providerId, 'bounce', null, null, matched ? 'matched' : 'unmatched');
      return { outcome: 'bounce', matched };
    }

    const decision = decideThread({
      headerThreading: box.headerThreading,
      headerMatches: await this.headerMatches(references),
      subjectMatch: await this.subjectMatch(parsed.subject),
    });

    const dbIds = await this.mailboxes.crmDatabasesOf(box.id);
    const matches = dbIds.length
      ? await this.db
          .select()
          .from(contacts)
          .where(
            and(
              isNull(contacts.deletedAt),
              inArray(contacts.databaseId, dbIds),
              sql`${contacts.emails} @> array[${from.address}]::text[]`,
            ),
          )
      : [];
    let { contact } = pickContact(matches);
    const html = parsed.html ? sanitizeEmailHtml(parsed.html) : textToHtml(parsed.text ?? '');
    const to = flatten(parsed.to);
    const cc = flatten(parsed.cc);

    const result = await this.db.transaction(async (tx) => {
      let ticketId: number;
      let created = false;
      if (decision.action === 'append') {
        ticketId = decision.ticketId;
      } else {
        // Someone new writing in becomes a contact (owner O-5), so the list builds up by itself.
        if (!contact && dbIds.length && shouldCreateContact(from.address, cls, ourAddresses)) {
          contact = await this.createContact(tx, dbIds, from);
        }
        const [account] = contact?.accountId
          ? await tx.select().from(accounts).where(eq(accounts.id, contact.accountId))
          : [];
        const routing = applyRoutingRules((await this.rules.list()) as RoutingRule[], {
          direction: 'incoming',
          from: from.address,
          to: to.map((a) => a.address),
          cc: cc.map((a) => a.address),
          subject: parsed.subject ?? '',
          body: parsed.text ?? '',
          queueId: box.id,
          hasAttachment: parsed.attachments.some((a) => a.contentDisposition !== 'inline'),
          contactFields: contact?.customFields ?? {},
          accountFields: account?.customFields ?? {},
        });
        ticketId = await this.tickets.createSystemTicket(tx, null, {
          title: baseSubject(parsed.subject),
          categoryId: routing.actions.categoryId ?? box.defaultCategoryId,
          state: routing.actions.state ?? 'open',
          priority: routing.actions.priority ?? 'normal',
          // A routing rule wins; otherwise the mailbox's owner (e.g. a personal inbox, O-25).
          userId: routing.actions.userId ?? box.defaultUserId ?? null,
          contactId: contact?.id ?? null,
          statusIds: routing.actions.statusIds ?? [],
          customFields: routing.actions.customFields ?? {},
          distributable: true,
        });
        created = true;
      }
      const [act] = await tx
        .insert(activities)
        .values({
          ticketId,
          type: 'email',
          channel: 'email',
          direction: 'in',
          status: 'received',
          contactId: contact?.id ?? null,
          bodyHtml: html,
          suggestedTicketIds: decision.suggested,
          // Ordered by when we received it; the sender's Date header can be wrong or early.
          createdAt: new Date(),
        })
        .returning();
      await tx.insert(emailMessages).values({
        activityId: act!.id,
        queueId: box.id,
        providerMessageId: m.providerId,
        providerThreadId: m.threadId ?? null,
        messageId,
        inReplyTo,
        references,
        from,
        to,
        cc,
        replyTo: flatten(parsed.replyTo),
        subject: parsed.subject ?? '',
        bodyText: (parsed.text ?? '').slice(0, 200_000),
        classification: cls.kind === 'automated' ? `automated: ${cls.reason}` : 'normal',
        rawStorageKey: stored.key,
      });
      for (const a of parsed.attachments) {
        const put = await this.storage.put(`mail/${box.id}/att`, a.content, 'bin');
        await tx.insert(attachments).values({
          ownerType: 'activity',
          ownerId: act!.id,
          filename: (a.filename ?? 'attachment').slice(0, 255),
          mime: a.contentType || 'application/octet-stream',
          size: put.size,
          storageKey: put.key,
          checksum: put.checksum,
          contentId: a.contentId ? cleanMessageId(a.contentId) : null,
          inline: a.contentDisposition === 'inline',
        });
      }
      const [t] = await tx.select().from(tickets).where(eq(tickets.id, ticketId));
      await tx
        .update(tickets)
        .set({ lastActivityAt: new Date(), ...(t && !t.contactId && contact ? { contactId: contact.id } : {}) })
        .where(eq(tickets.id, ticketId));
      if (!created && t) {
        // A customer's email reopens Waiting and Closed tickets (spec 6.3).
        await this.tickets.applyAutomaticState(
          tx,
          null,
          t,
          automaticState({ state: t.state, userId: t.userId }, { type: 'inbound_customer_email' }),
        );
      }
      await this.logOutcome(tx, box.id, m.providerId, created ? 'created' : 'appended', ticketId, act!.id, null);
      return { ticketId, activityId: act!.id, created };
    });

    let autoResponded = false;
    if (
      shouldAutoRespond({
        enabled: box.autoResponseEnabled,
        onlyNewTickets: box.autoResponseNewOnly,
        createdNewTicket: result.created,
        inbound: cls,
      }) &&
      box.autoResponseTemplateId
    ) {
      const rendered = await this.templates
        .render(box.autoResponseTemplateId, result.ticketId, box.senderName || box.title)
        .catch(() => null);
      if (rendered) {
        const values = await this.templates.valuesFor(result.ticketId, box.senderName || box.title);
        const sent = await this.outbound.sendAutomatic({
          queue: box,
          ticketId: result.ticketId,
          replyToActivityId: result.activityId,
          to: from.address,
          subject: rendered.subject
            ? renderTemplate(rendered.subject, values, { html: false })
            : (parsed.subject ?? ''),
          bodyHtml: rendered.bodyHtml,
        });
        autoResponded = sent.status === 'sent';
      }
    }
    // Tell people (spec 13), then hand the new ticket to an agent or leave it in the backlog (spec 9).
    await this.notifications.ticketEvent(
      result.ticketId,
      { type: result.created ? 'created' : 'activity', actorId: null },
      `Email from ${from.address}`,
    );
    if (result.created) await this.tickets.distributeTicket(result.ticketId);
    return {
      outcome: result.created ? 'created' : 'appended',
      ticketId: result.ticketId,
      activityId: result.activityId,
      autoResponded,
    };
  }

  /** Tickets holding an email whose Message-ID is in this mail's In-Reply-To/References (merged → survivor). */
  private async headerMatches(ids: string[]): Promise<ThreadCandidate[]> {
    if (!ids.length) return [];
    const rows = await this.db
      .select({ ticketId: activities.ticketId })
      .from(emailMessages)
      .innerJoin(activities, eq(activities.id, emailMessages.activityId))
      .where(inArray(emailMessages.messageId, ids));
    const out = new Map<number, ThreadCandidate>();
    for (const r of rows) {
      if (r.ticketId === null) continue;
      const t = await this.resolveTicket(r.ticketId);
      if (t) out.set(t.ticketId, t);
    }
    return [...out.values()];
  }

  private async subjectMatch(subject: string | undefined): Promise<ThreadCandidate | null> {
    const id = ticketIdFromSubject(subject);
    return id ? this.resolveTicket(id) : null;
  }

  private async resolveTicket(id: number): Promise<ThreadCandidate | null> {
    let cur: number | null = id;
    for (let i = 0; i < 10 && cur !== null; i++) {
      const [t] = await this.db.select().from(tickets).where(eq(tickets.id, cur));
      if (!t || t.deletedAt) return null;
      if (t.mergedIntoId === null) return { ticketId: t.id, state: t.state, lastActivityAt: t.lastActivityAt };
      cur = t.mergedIntoId;
    }
    return null;
  }

  /** A contact for a new sender, in the mailbox's default CRM database (or its first one). */
  private async createContact(tx: DbOrTx, dbIds: string[], from: { name?: string; address: string }) {
    const [database] = await tx
      .select({ id: crmDatabases.id })
      .from(crmDatabases)
      .where(and(inArray(crmDatabases.id, dbIds), isNull(crmDatabases.deletedAt)))
      .orderBy(desc(crmDatabases.isDefault))
      .limit(1);
    if (!database) return null;
    // No custom values are set, so there is nothing for applyCustomInput to check.
    const [row] = await tx
      .insert(contacts)
      .values({
        databaseId: database.id,
        name: from.name?.trim() || from.address,
        emails: [from.address],
        phones: [],
      })
      .returning();
    await this.history.record(tx, null, 'contact', row!.id, 'create', diffFields({}, contactFlat(row!)));
    return row!;
  }

  private async logOutcome(
    tx: DbOrTx,
    queueId: string,
    providerMessageId: string,
    outcome: string,
    ticketId: number | null,
    activityId: string | null,
    detail: string | null,
  ) {
    await tx
      .insert(inboundLog)
      .values({ queueId, providerMessageId, outcome, ticketId, activityId, detail })
      .onConflictDoNothing();
  }

  /** Recent inbound log for a mailbox (the Settings page shows what happened to each email). */
  recentLog(queueId: string) {
    return this.db
      .select()
      .from(inboundLog)
      .where(eq(inboundLog.queueId, queueId))
      .orderBy(desc(inboundLog.id))
      .limit(50);
  }
}

function headerText(parsed: ParsedMail, key: string): string {
  const v = parsed.headers.get(key);
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && 'value' in v && typeof (v as { value: unknown }).value === 'string') {
    const o = v as { value: string; params?: Record<string, string> };
    return [o.value, ...Object.entries(o.params ?? {}).map(([k, p]) => `${k}=${p}`)].join('; ');
  }
  return String(v);
}

function textToHtml(text: string): string {
  const esc = text.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
  return esc
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
}
