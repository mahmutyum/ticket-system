import type { FastifyInstance } from 'fastify';
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { Prisma, StaffRole } from '../../generated/prisma/client.js';
import bcrypt from 'bcrypt';
import { createAuditLog } from '../../middleware/audit.js';
import { invalidateAccessTokens } from '../../plugins/auth.js';
import { emailSchema, strongPassword } from '../../utils/validation.js';
import { commonErrorResponses, errorResponseSchema, successResponseSchema } from '../../utils/api-schema.js';
import { t } from '../../i18n/index.js';
import { getStaffCompanyScope, isCompanyInScope } from '../../utils/staff-scope.js';
import { approveSsoLink, LINK_APPROVAL_TTL_SECONDS } from '../../services/sso/link-approval.js';

const staffCreateSchema = z.object({
  // Küçük harfe çevrilir: SSO ve giriş e-postayı küçük harfle arar; 'Ali@x.com'
  // olarak açılan hesap SSO'da bulunamıyor, JIT ikinci bir hesap açıyordu.
  email: emailSchema,
  fullName: z.string().min(1),
  password: strongPassword,
  role: z.nativeEnum(StaffRole),
  department: z.string().optional(),
  phone: z.string().optional(),
});

const staffUpdateSchema = z.object({
  fullName: z.string().min(1).optional(),
  role: z.nativeEnum(StaffRole).optional(),
  department: z.string().optional(),
  phone: z.string().optional(),
  isActive: z.boolean().optional(),
  password: strongPassword.optional(),
});
const idParamsSchema = z.object({ id: z.string().min(1).max(128) });
const staffQuerySchema = z.object({ companyId: z.string().cuid().optional() });
const staffCompaniesSchema = z.object({ companyIds: z.array(z.string().cuid()).max(100) });
const staffProfileSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  fullName: z.string(),
  role: z.nativeEnum(StaffRole),
  department: z.string().nullable(),
});
const staffMutationSchema = staffProfileSchema.extend({
  phone: z.string().nullable(),
  isActive: z.boolean(),
});
const staffListSchema = staffMutationSchema.extend({
  avatarUrl: z.string().nullable(),
  /** Hesap bir kurumsal kimliğe (SSO) bağlı mı — kimlik ayrıntısı dönmez. */
  ssoLinked: z.boolean(),
  /** MFA durumu — admin, zorunluluğu açmadan önce kimin eksik olduğunu görebilsin. */
  mfaEnabled: z.boolean(),
  createdAt: z.date(),
  _count: z.object({ assignedTickets: z.number().int().nonnegative() }),
  assignedCompanies: z.array(z.object({
    companyId: z.string(),
    company: z.object({ name: z.string() }),
  })),
});

/**
 * Bir personelin TÜM oturumlarını kapatır.
 *
 * Oturumlar `refresh:<staffId>:<sid>` altında tutulur (çoklu cihaz), bu yüzden
 * tek bir DEL yetmez — desen taranır. `scanStream` KEYS yerine kullanılır:
 * KEYS tüm Redis'i bloklar.
 */
async function deleteAllSessions(app: FastifyInstance, staffId: string): Promise<void> {
  const pattern = `refresh:${staffId}:*`;
  const stream = app.redis.scanStream({ match: pattern, count: 100 });
  for await (const keys of stream as AsyncIterable<string[]>) {
    if (keys.length) await app.redis.del(...keys);
  }
}

export const staffRoutes: FastifyPluginAsyncZod = async (app) => {
  // List staff (optionally filtered by company assignment)
  app.get('/', {
    preValidation: [app.authenticate],
    schema: {
      querystring: staffQuerySchema,
      tags: ['Staff'],
      summary: 'Personel listesini getir',
      response: {
        200: z.object({ success: z.literal(true), data: z.array(staffListSchema) }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const { companyId } = request.query;
    const staffUser = request.staffUser!;

    // Liste de şirket kapsamına tabidir: eskiden her personel, kapsamı dışındaki
    // şirketlerin personelini (e-posta, telefon, atandığı şirketler) ve kapsamı
    // dışındaki bir companyId için listeyi görebiliyordu. Admin olmayan biri
    // kendisini, admin'leri ve kapsamındaki şirketlere atanmış personeli görür.
    const scope = await getStaffCompanyScope(app.prisma, staffUser.id, staffUser.role);
    if (companyId && !isCompanyInScope(scope, companyId)) {
      return reply.send({ success: true, data: [] });
    }

    const where: Prisma.StaffWhereInput = {};
    if (scope !== null) {
      where.AND = [{
        OR: [
          { id: staffUser.id },
          { role: StaffRole.admin },
          { assignedCompanies: { some: { companyId: { in: scope } } } },
        ],
      }];
    }
    if (companyId) {
      // Bu şirkete erişebilen personel: o şirkete atanmış olanlar VEYA admin
      // (rolü gereği sınırsız).
      //
      // Buradaki liste kapsam modelini yansıtmak ZORUNDA. Önceden it_manager da
      // "hepsini görür" sayılıyor ve atamasız it_staff sınırsız kabul ediliyordu;
      // it_manager şirket kapsamına alınıp fail-closed'a geçildikten sonra bu iki
      // varsayım da yanlış hale geldi. Tek doğruluk kaynağı utils/staff-scope.ts.
      where.OR = [
        { assignedCompanies: { some: { companyId } } },
        { role: StaffRole.admin },
      ];
    }

    const staff = await app.prisma.staff.findMany({
      where: { ...where, isActive: true },
      orderBy: { fullName: 'asc' },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        department: true,
        phone: true,
        isActive: true,
        avatarUrl: true,
        createdAt: true,
        identityProviderId: true,
        mfaEnabled: true,
        _count: { select: { assignedTickets: true } },
        assignedCompanies: {
          select: { companyId: true, company: { select: { name: true } } },
        },
      },
    });
    reply.send({
      success: true,
      data: staff.map(({ identityProviderId, ...rest }) => ({ ...rest, ssoLinked: Boolean(identityProviderId) })),
    });
  });

  // Create staff
  app.post('/', {
    preValidation: [app.requireRole('admin')],
    schema: {
      body: staffCreateSchema,
      tags: ['Staff'],
      summary: 'Personel oluştur',
      response: {
        201: z.object({ success: z.literal(true), data: staffProfileSchema }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const body = request.body;
    const passwordHash = await bcrypt.hash(body.password, 12);

    const staff = await app.prisma.staff.create({
      data: {
        email: body.email,
        fullName: body.fullName,
        passwordHash,
        role: body.role,
        department: body.department,
        phone: body.phone,
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        department: true,
      },
    });

    await createAuditLog({
      entityType: 'staff',
      entityId: staff.id,
      action: 'create',
      changes: { email: body.email, role: body.role },
      performedBy: request.staffUser!.email,
      ipAddress: request.headers['x-real-ip'] as string,
    });

    reply.status(201).send({ success: true, data: staff });
  });

  // Update staff
  app.put('/:id', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      body: staffUpdateSchema,
      tags: ['Staff'],
      summary: 'Personel güncelle',
      response: {
        200: z.object({ success: z.literal(true), data: staffMutationSchema }),
        ...commonErrorResponses,
      },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;

    const before = await app.prisma.staff.findUnique({
      where: { id },
      select: { role: true, isActive: true },
    });
    if (!before) return reply.status(404).send({ success: false, error: t(request, 'staff.notFound') });

    const { password, ...profileData } = body;
    const updateData: Prisma.StaffUpdateInput = { ...profileData };
    if (password) {
      updateData.passwordHash = await bcrypt.hash(password, 12);

      // Şifre değişti → TÜM oturumlar kapanır (hangi cihazlar olduğu bilinmez).
      // Access token'lar da düşürülür: ele geçirilmiş bir hesabı kurtarmak için
      // yapılan sıfırlamadan sonra saldırganın elindeki token 15 dk daha çalışmasın.
      await deleteAllSessions(app, id);
      await invalidateAccessTokens(app.redis, id);
    }

    const staff = await app.prisma.staff.update({
      where: { id },
      data: updateData,
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        department: true,
        phone: true,
        isActive: true,
      },
    });

    // ROL veya AKTİFLİK değiştiyse mevcut access token'ları geçersiz kıl.
    //
    // authenticate JWT'yi DB'ye bakmadan kabul eder; bu olmadan rolü düşürülen
    // biri access token'ı dolana kadar (15 dk) eski rolüyle çalışmaya devam
    // ederdi. Geçersizleştirme kullanıcıyı DÜŞÜRMEZ: istemci 401 alır, otomatik
    // refresh yapar, refresh rolü DB'den okur ve güncel rolle devam eder.
    const roleChanged = body.role !== undefined && body.role !== before.role;
    const deactivated = body.isActive === false && before.isActive;

    if (roleChanged || deactivated) {
      await invalidateAccessTokens(app.redis, id);
    }
    if (deactivated) {
      // Pasife alındı → refresh de çalışmasın (zaten isActive kontrolü var,
      // ama oturum kaydını da temizle).
      await deleteAllSessions(app, id);
    }

    await createAuditLog({ entityType: 'staff', entityId: id, action: 'update', changes: profileData, performedBy: request.staffUser!.email, ipAddress: request.headers['x-real-ip'] as string });

    reply.send({ success: true, data: staff });
  });

  // Deactivate staff
  app.delete('/:id', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      tags: ['Staff'],
      summary: 'Personeli pasifleştir',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;

    await app.prisma.staff.update({
      where: { id },
      data: { isActive: false },
    });

    await createAuditLog({ entityType: 'staff', entityId: id, action: 'deactivate', performedBy: request.staffUser!.email, ipAddress: request.headers['x-real-ip'] as string });

    // Access token'ları anında öldür + tüm oturumları kapat.
    await invalidateAccessTokens(app.redis, id);
    await deleteAllSessions(app, id);

    reply.send({ success: true });
  });

  // SSO hesap bağlama — tek seferlik onay (admin). Admin/MFA'lı hesaplar ve
  // e-postayı doğrulanmış bildirmeyen sağlayıcılar (LDAP vb.) otomatik
  // bağlanmaz; hesabın sahibi onay süresi içinde SSO ile girince bağlanır.
  app.post('/:id/sso-link-approval', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      tags: ['Staff'],
      summary: 'Personel için tek seferlik SSO bağlama onayı verir',
      response: { 200: successResponseSchema, ...commonErrorResponses, 409: errorResponseSchema },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const staff = await app.prisma.staff.findUnique({ where: { id }, select: { id: true, isActive: true, identityProviderId: true } });
    if (!staff?.isActive) return reply.status(404).send({ success: false, error: t(request, 'staff.notFound') });
    if (staff.identityProviderId) return reply.status(409).send({ success: false, error: t(request, 'staff.ssoAlreadyLinked') });
    await approveSsoLink(app.redis, id);
    await createAuditLog({
      entityType: 'staff', entityId: id, action: 'sso_link_approved',
      changes: { ttlSeconds: LINK_APPROVAL_TTL_SECONDS },
      performedBy: request.staffUser!.email, ipAddress: request.headers['x-real-ip'] as string,
    });
    reply.send({ success: true });
  });

  /**
   * MFA sıfırlama (admin) — telefonunu VE kurtarma kodlarını kaybeden personel için.
   *
   * Eskiden tek yol veritabanına elle müdahaleydi. Sıfırlama ikinci faktörü kaldırdığı
   * için bir yetki değişikliğidir: tüm oturumlar kapatılır ve işlem denetlenir. Admin
   * kendi MFA'sını buradan sıfırlayamaz (parola + kod isteyen /auth/staff/mfa/disable
   * yolunu kullanmalı) — çalınan bir admin oturumu kendi ikinci faktörünü düşüremesin.
   */
  app.post('/:id/mfa/reset', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      tags: ['Staff'],
      summary: 'Personelin MFA kurulumunu sıfırlar',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    if (id === request.staffUser!.id) {
      return reply.status(400).send({ success: false, error: t(request, 'staff.mfaResetSelf') });
    }
    const staff = await app.prisma.staff.findUnique({ where: { id }, select: { id: true, mfaEnabled: true } });
    if (!staff) return reply.status(404).send({ success: false, error: t(request, 'staff.notFound') });
    await app.prisma.staff.update({ where: { id }, data: { mfaEnabled: false, mfaSecretEnc: null, mfaRecoveryCodes: [] } });
    await invalidateAccessTokens(app.redis, id);
    await deleteAllSessions(app, id);
    await createAuditLog({
      entityType: 'staff', entityId: id, action: 'mfa_reset_by_admin',
      changes: { wasEnabled: staff.mfaEnabled },
      performedBy: request.staffUser!.email, ipAddress: request.headers['x-real-ip'] as string,
    });
    reply.send({ success: true });
  });

  // SSO bağlantısını kaldırır (ör. hesabı başka bir sağlayıcıya taşımak için).
  // Mevcut oturumlar kapatılır: bağlantının kaldırılması bir yetki değişikliğidir.
  app.delete('/:id/sso-link', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      tags: ['Staff'],
      summary: 'Personelin SSO bağlantısını kaldırır',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const staff = await app.prisma.staff.findUnique({ where: { id }, select: { id: true } });
    if (!staff) return reply.status(404).send({ success: false, error: t(request, 'staff.notFound') });
    await app.prisma.staff.update({ where: { id }, data: { identityProviderId: null, externalSubject: null } });
    await invalidateAccessTokens(app.redis, id);
    await deleteAllSessions(app, id);
    await createAuditLog({
      entityType: 'staff', entityId: id, action: 'sso_unlinked',
      performedBy: request.staffUser!.email, ipAddress: request.headers['x-real-ip'] as string,
    });
    reply.send({ success: true });
  });

  // Update staff company assignments
  //
  // YALNIZCA admin. Daha önce it_manager'a da açıktı ve handler hedefin
  // çağıranın kendisi olup olmadığına bakmıyordu: kapsamlı bir it_manager
  // PUT /staff/<kendi-id>/companies ile tüm şirketleri kendine atayıp
  // sınırsız erişim kazanabiliyordu (kapsam her istekte DB'den okunduğu için
  // anında etkili olurdu). Şirket ataması bir yetki kararıdır — admin'de kalır.
  app.put('/:id/companies', {
    preValidation: [app.requireRole('admin')],
    schema: {
      params: idParamsSchema,
      body: staffCompaniesSchema,
      tags: ['Staff'],
      summary: 'Personel şirket kapsamını güncelle',
      response: { 200: successResponseSchema, ...commonErrorResponses },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;

    // Delete existing assignments and recreate
    await app.prisma.staffCompany.deleteMany({ where: { staffId: id } });

    if (body.companyIds.length > 0) {
      await app.prisma.staffCompany.createMany({
        data: body.companyIds.map(companyId => ({ staffId: id, companyId })),
      });
    }

    await createAuditLog({
      entityType: 'staff',
      entityId: id,
      action: 'company_assignment',
      changes: { companyIds: body.companyIds },
      performedBy: request.staffUser!.email,
      ipAddress: request.headers['x-real-ip'] as string,
    });

    reply.send({ success: true });
  });
};
