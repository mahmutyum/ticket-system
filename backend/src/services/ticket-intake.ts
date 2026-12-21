import { TicketStatus } from '../config/constants.js';
import { newAccessToken } from '../utils/access-token.js';
import { type PrismaClient } from '../generated/prisma/client.js';
import { config } from '../config/index.js';
import type { EmailJobData, SmsJobData } from '../jobs/queue.js';
import { priorityLabel } from '../i18n/labels.js';
import { calculateSlaDueDates } from '../utils/sla.js';
import { generateTicketNumber } from '../utils/ticket-number.js';
import { planStatusTransition } from '../utils/ticket-lifecycle.js';
import { calendarFor, loadCompanySlaContext } from './sla-context.js';
import { normalizeCc, staffWatchers } from './ticket-relations.js';
import { emitTicketEvent } from './webhooks/emit.js';
import { isAssignableStaff } from '../utils/assignee.js';

/**
 * Talep sahibi tarafındaki ticket işlemleri — portal (HTTP) ve e-posta (gelen
 * kutusu) kanallarının ORTAK yolu.
 *
 * Kanal-özgü denetimler (portal domain kilidi, rate limit, access token, e-posta
 * döngü koruması) çağıranda kalır; burada yalnızca her kanalda aynı olması
 * gereken iş kuralları yaşar: kullanıcı kaydı, SLA, bildirimler, geçmiş, SSE.
 */

export interface IntakeDeps {
  queueEmail: (data: EmailJobData) => Promise<unknown>;
  queueSms: (data: SmsJobData) => Promise<unknown>;
  broadcastStaff: (event: string, data: unknown, companyId: string | null) => void;
}

export interface NewRequesterTicket {
  companyId: string;
  locationId: string;
  categoryId: string;
  email: string;
  fullName: string;
  phone?: string;
  department?: string;
  subject: string;
  description: string;
  priority: string;
  locale: 'tr' | 'en';
  customFields?: Array<{ fieldId: string; value: string }>;
  source?: 'portal' | 'email';
  /** Talep sahibi tarafında bilgilendirilecek ek adresler (CC). Çağıran domain kuralını uygular. */
  ccEmails?: string[];
  /** true: oluşturma SMS'i gönderilmez (alıcı başına sınır aşıldı). */
  suppressSms?: boolean;
}

export const trackingUrlFor = (accessToken: string) => `${config.CANONICAL_URL}/ticket/${accessToken}`;

/** E-posta adresinin şirketin izinli domain'lerinden biri olup olmadığı (liste boşsa serbest). */
export function isEmailDomainAllowed(allowedDomains: unknown, email: string): boolean {
  const domains = Array.isArray(allowedDomains) ? (allowedDomains as string[]) : [];
  if (domains.length === 0) return true;
  const emailDomain = email.split('@')[1]?.toLowerCase();
  return domains.some(d => d.toLowerCase() === emailDomain);
}

export type IntakeRefError =
  | { key: 'tickets.company_not_found' }
  | { key: 'tickets.invalid_location' }
  | { key: 'tickets.invalid_category' }
  | { key: 'tickets.invalid_custom_field' }
  | { key: 'tickets.custom_field_required'; params: { field: string } }
  | { key: 'tickets.custom_field_invalid_value'; params: { field: string } };

const CUSTOM_VALUE_PATTERNS: Partial<Record<string, RegExp>> = {
  number: /^-?\d{1,15}([.,]\d{1,6})?$/,
  phone: /^\+?[\d\s().-]{6,25}$/,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
};

/**
 * Portal girdisindeki referansların şirkete ait ve etkin olduğunu doğrular.
 *
 * Eskiden yalnızca şirketin varlığına bakılıyordu: lokasyon, kategori ve özel alan
 * kimlikleri olduğu gibi yazılıyordu. Kimliksiz bir istemci başka bir şirketin
 * lokasyonu/kategorisiyle talep açabiliyor (o kategorinin autoAssignTo'su ve SLA'sı
 * devreye giriyor, talep diğer şirketin raporlarına karışıyordu), pasif şirkete
 * talep açabiliyor, başka şirketin özel alanına değer yazabiliyor ve zorunlu alan /
 * select seçenekleri yalnızca istemcide denetlendiği için atlanabiliyordu.
 *
 * Başarılıysa özel alanların normalize edilmiş (boşlar atılmış) listesini döner.
 */
export async function validateRequesterTicketRefs(
  prisma: PrismaClient,
  input: Pick<NewRequesterTicket, 'companyId' | 'locationId' | 'categoryId' | 'customFields'>,
): Promise<{ ok: true; customFields: Array<{ fieldId: string; value: string }> } | { ok: false; error: IntakeRefError }> {
  const [company, location, category, fields] = await Promise.all([
    prisma.company.findUnique({ where: { id: input.companyId }, select: { isActive: true } }),
    prisma.location.findUnique({ where: { id: input.locationId }, select: { companyId: true, isActive: true } }),
    prisma.category.findUnique({ where: { id: input.categoryId }, select: { companyId: true, isActive: true } }),
    prisma.customField.findMany({
      where: { isActive: true, OR: [{ companyId: input.companyId }, { companyId: null }] },
      select: { id: true, fieldLabel: true, fieldType: true, options: true, required: true },
    }),
  ]);
  if (!company?.isActive) return { ok: false, error: { key: 'tickets.company_not_found' } };
  if (!location || !location.isActive || location.companyId !== input.companyId) {
    return { ok: false, error: { key: 'tickets.invalid_location' } };
  }
  if (!category || !category.isActive || (category.companyId !== null && category.companyId !== input.companyId)) {
    return { ok: false, error: { key: 'tickets.invalid_category' } };
  }

  const byId = new Map(fields.map((f) => [f.id, f]));
  const values = new Map<string, string>();
  for (const cf of input.customFields ?? []) {
    if (!byId.has(cf.fieldId) || values.has(cf.fieldId)) return { ok: false, error: { key: 'tickets.invalid_custom_field' } };
    values.set(cf.fieldId, cf.value.trim());
  }
  const normalized: Array<{ fieldId: string; value: string }> = [];
  for (const field of fields) {
    const value = values.get(field.id) ?? '';
    if (!value) {
      if (field.required) return { ok: false, error: { key: 'tickets.custom_field_required', params: { field: field.fieldLabel } } };
      continue;
    }
    let valid = true;
    if (field.fieldType === 'select') {
      const options = Array.isArray(field.options) ? (field.options as unknown[]).map(String) : [];
      valid = options.includes(value);
    } else if (field.fieldType === 'url') {
      try { valid = /^https?:$/.test(new URL(value).protocol); } catch { valid = false; }
    } else {
      const pattern = CUSTOM_VALUE_PATTERNS[field.fieldType];
      if (pattern) valid = pattern.test(value);
    }
    if (!valid) return { ok: false, error: { key: 'tickets.custom_field_invalid_value', params: { field: field.fieldLabel } } };
    normalized.push({ fieldId: field.id, value });
  }
  return { ok: true, customFields: normalized };
}

export async function createRequesterTicket(prisma: PrismaClient, input: NewRequesterTicket, deps: IntakeDeps) {
  // Kullanıcı kaydı. Mevcut kaydın profili kimliksiz girdiyle EZİLMEZ: portal ve
  // gelen e-posta, e-posta sahipliğini kanıtlamaz. Eskiden herkes başkasının
  // adresiyle talep açıp o kişinin adını/telefonunu/şirketini değiştirebiliyordu —
  // personel ekranı bu telefonu o kişinin TÜM taleplerinde gösteriyor (vishing).
  // Yalnızca boş alanlar doldurulur; bu talebe özgü iletişim talebin kendisinde kalır.
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  const user = existing
    ? await prisma.user.update({
        where: { email: input.email },
        data: {
          phone: existing.phone ?? (input.phone || null),
          companyId: existing.companyId ?? input.companyId,
          locationId: existing.locationId ?? input.locationId,
          department: existing.department ?? (input.department || null),
        },
      })
    : await prisma.user.create({
        data: {
          email: input.email,
          fullName: input.fullName,
          phone: input.phone,
          companyId: input.companyId,
          locationId: input.locationId,
          department: input.department,
        },
      });

  const ticketNumber = await generateTicketNumber();
  // Ham token yalnızca burada (ve dönen değerde) yaşar; DB'ye özet + şifreli kopya yazılır.
  const { token: accessToken, ...accessTokenFields } = newAccessToken();
  const now = new Date();

  const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
  const autoAssignee = category?.autoAssignTo && (await isAssignableStaff(prisma, category.autoAssignTo, input.companyId))
    ? category.autoAssignTo
    : undefined;
  // Mesai takvimi + ihlal öncesi uyarı eşiği şirket ayarlarından gelir.
  const slaContext = await loadCompanySlaContext(prisma, input.companyId);
  const { slaResponseDue, slaResolveDue, slaResponseWarnAt, slaResolveWarnAt } = calculateSlaDueDates(
    category,
    now,
    { calendar: calendarFor(slaContext, input.priority), warningPercent: slaContext.settings.warningPercent },
  );

  const ticket = await prisma.ticket.create({
    data: {
      ticketNumber,
      companyId: input.companyId,
      locationId: input.locationId,
      categoryId: input.categoryId,
      createdByEmail: input.email,
      createdByUserId: user.id,
      subject: input.subject,
      description: input.description,
      priority: input.priority,
      locale: input.locale,
      source: input.source ?? 'portal',
      ...accessTokenFields,
      slaResponseDue,
      slaResolveDue,
      slaResponseWarnAt,
      slaResolveWarnAt,
      statusChangedAt: now,
      // Kategori otomatik ataması — atanan kişi hâlâ etkin ve bu şirkete erişimli
      // olmalı (global kategori her şirkete uygulanır; kişi pasife alınmış olabilir).
      assignedToId: autoAssignee,
      customValues: input.customFields
        ? { create: input.customFields.map(cf => ({ customFieldId: cf.fieldId, value: cf.value })) }
        : undefined,
      history: {
        create: { action: 'ticket_created', newValue: 'open', createdByEmail: input.email },
      },
      watchers: input.ccEmails?.length
        ? { create: normalizeCc(input.ccEmails, [input.email]).map(email => ({ email, addedBy: input.email })) }
        : undefined,
    },
    include: {
      company: { select: { name: true, notificationEmail: true } },
      category: { select: { name: true } },
    },
  });

  const trackingUrl = trackingUrlFor(accessToken);
  await deps.queueEmail({
    to: input.email,
    templateSlug: 'ticket_created',
    variables: {
      ticketNumber,
      userName: input.fullName,
      subject: input.subject,
      priority: priorityLabel(input.locale, input.priority),
      trackingUrl,
    },
    ticketId: ticket.id,
    companyId: input.companyId,
  });

  if (input.phone && !input.suppressSms) {
    await deps.queueSms({
      to: input.phone,
      templateSlug: 'ticket_created',
      variables: { ticketNumber, trackingUrl },
      ticketId: ticket.id,
    });
  }

  // Notify company's IT group email
  if (ticket.company.notificationEmail) {
    await deps.queueEmail({
      to: ticket.company.notificationEmail,
      templateSlug: 'ticket_created_internal',
      variables: {
        ticketNumber,
        companyName: ticket.company.name,
        userName: input.fullName,
        userEmail: input.email,
        subject: input.subject,
        priority: input.priority,
        categoryName: ticket.category?.name || '-',
        staffUrl: `${config.CANONICAL_URL}/staff/tickets/${ticket.id}`,
      },
      ticketId: ticket.id,
      companyId: input.companyId,
    });
  }

  await emitTicketEvent(prisma, 'ticket.created', ticket.id);

  deps.broadcastStaff('ticket_created', {
    id: ticket.id,
    ticketNumber: ticket.ticketNumber,
    subject: ticket.subject,
    status: ticket.status,
    priority: input.priority,
    company: ticket.company.name,
  }, ticket.companyId);

  return { ...ticket, accessToken };
}

/** `addRequesterReply` için gereken ticket alanları. */
export const replyTicketSelect = {
  id: true,
  ticketNumber: true,
  companyId: true,
  createdByEmail: true,
  assignedToId: true,
  status: true,
  priority: true,
  accessTokenExpiresAt: true,
  firstRespondedAt: true,
  resolvedAt: true,
  slaResponseDue: true,
  slaResolveDue: true,
  slaResponseMet: true,
  slaResolveMet: true,
  slaResponseWarnAt: true,
  slaResolveWarnAt: true,
  slaPausedAt: true,
  slaPausedMinutes: true,
  assignedTo: { select: { email: true, fullName: true } },
} as const;

type ReplyTicket = Parameters<typeof planStatusTransition>[0] & {
  id: string;
  ticketNumber: string;
  companyId: string;
  createdByEmail: string;
  priority: string;
  assignedTo: { email: string; fullName: string } | null;
};

/**
 * Talep sahibi yanıtı: geçmişe yazılır, IT bilgilendirilir.
 *
 * Kullanıcı yanıt verdiyse "yanıt bekleniyor" biter: ticket tekrar ele alınmak
 * üzere `open`a döner ve duraklatılan SLA devam eder. E-posta kanalında çözülmüş
 * bir ticket'a gelen yanıt da (`reopenResolved`) ticket'ı yeniden açar — kullanıcı
 * "hâlâ çalışmıyor" diye yanıtlamıştır.
 */
export async function addRequesterReply(
  prisma: PrismaClient,
  ticket: ReplyTicket,
  content: string,
  deps: Pick<IntakeDeps, 'queueEmail' | 'broadcastStaff'>,
  options: { via?: 'portal' | 'email'; reopenResolved?: boolean; authorEmail?: string } = {},
): Promise<void> {
  // Yanıtı yazan: talep sahibi ya da (e-postayla yanıt veren) bir CC izleyicisi.
  const author = options.authorEmail ?? ticket.createdByEmail;
  const reopen =
    ticket.status === TicketStatus.waiting_user_response ||
    (options.reopenResolved === true && ticket.status === TicketStatus.resolved);
  const plan = reopen
    ? planStatusTransition(
        ticket,
        TicketStatus.open,
        new Date(),
        calendarFor(await loadCompanySlaContext(prisma, ticket.companyId), ticket.priority),
        { email: author },
      )
    : null;

  // Create history + update status atomically
  await prisma.$transaction(async (tx) => {
    await tx.ticketHistory.create({
      data: {
        ticketId: ticket.id,
        action: 'user_reply',
        field: options.via === 'email' ? 'email' : null,
        newValue: content,
        createdByEmail: author,
      },
    });
    if (plan) {
      await tx.ticket.update({
        where: { id: ticket.id },
        data: { ...plan.data, history: { create: plan.history } },
      });
    }
  });

  deps.broadcastStaff('user_reply', {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    email: author,
    content: content.substring(0, 100),
  }, ticket.companyId);

  await emitTicketEvent(prisma, 'ticket.user_reply', ticket.id, { excerpt: content.substring(0, 200), author, via: options.via ?? 'portal' });
  if (plan) await emitTicketEvent(prisma, 'ticket.status_changed', ticket.id, { from: ticket.status, to: TicketStatus.open });

  // Atanan + personel izleyiciler (aynı kişiye iki kez gitmez).
  const recipients = [
    ...(ticket.assignedTo?.email ? [ticket.assignedTo] : []),
    ...(await staffWatchers(prisma, ticket.id, ticket.assignedTo?.email ? [ticket.assignedTo.email] : [])),
  ];
  for (const staff of recipients) {
    await deps.queueEmail({
      to: staff.email,
      templateSlug: 'user_reply',
      variables: {
        ticketNumber: ticket.ticketNumber,
        staffName: staff.fullName,
        userEmail: author,
        replyContent: content.substring(0, 500),
      },
      ticketId: ticket.id,
      companyId: ticket.companyId,
    });
  }
}
