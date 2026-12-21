import { z } from 'zod';
import { emailSchema, strongPassword } from '../../utils/validation.js';
import { StaffRole } from '../../generated/prisma/client.js';

export const staffLoginSchema = z.object({
  // Küçük harf: hesaplar küçük harfle saklanır; kilit sayacı da büyük/küçük harf
  // varyasyonlarıyla bölünemez.
  email: emailSchema,
  password: z.string().min(1, 'Şifre gerekli'),
});

// Refresh token normalde httpOnly cookie'den okunur; frontend gövdeye `{}` gönderir.
// Alan zorunlu olduğunda `{}` doğrulamada 400 alıyordu → sayfa yenilemede oturum geri
// yüklenemiyor ve 401 sonrası otomatik yenileme çalışmıyordu.
export const refreshTokenSchema = z.object({
  refreshToken: z.string().min(1).optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Mevcut şifre gerekli'),
  newPassword: strongPassword,
}).refine((value) => value.currentPassword !== value.newPassword, {
  message: 'Yeni şifre mevcut şifreden farklı olmalı',
  path: ['newPassword'],
});

export const mfaVerifySchema = z.object({
  challenge: z.string().min(16),
  // 6 haneli TOTP ya da tek kullanımlık kurtarma kodu (XXXXX-XXXXX).
  code: z.string().trim().min(6).max(32),
});

/** Hassas işlem öncesi yeniden doğrulama: MFA'lı hesap `code`, MFA'sız hesap `password` gönderir. */
export const stepUpSchema = z.object({
  password: z.string().min(1).max(200).optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
}).refine((v) => v.password !== undefined || v.code !== undefined, { message: 'Parola veya kod gerekli' });

export const stepUpResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ expiresInSeconds: z.number().int() }),
});

export const recoveryCodesResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ recoveryCodes: z.array(z.string()) }),
});

export const mfaStatusResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    enabled: z.boolean(),
    recoveryCodesRemaining: z.number().int(),
    /** Bu hesabın rolü için MFA zorunlu mu (kapatma engellenir). */
    required: z.boolean(),
  }),
});

export const mfaCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/) });

/** MFA etkinleştirme parola ister: çalınan bir access token kalıcı ele geçirmeye dönüşmesin. */
export const mfaEnableSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  password: z.string().min(1),
});

export const disableMfaSchema = z.object({
  password: z.string().min(1),
  code: z.string().regex(/^\d{6}$/),
});

const staffProfileSchema = z.object({
  id: z.string(),
  email: z.string().email(),
  fullName: z.string(),
  role: z.nativeEnum(StaffRole),
  department: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  // Frontend, ayrıcalıklı hesaplar için MFA uyarısını buna göre gösterir.
  mfaEnabled: z.boolean(),
  // Bildirim (e-posta/SMS) dili — frontend UI diliyle senkron tutar.
  locale: z.string(),
});

export const updateLocaleSchema = z.object({ locale: z.enum(['tr', 'en']) });

export const loginResponseSchema = z.object({
  success: z.literal(true),
  data: z.union([
    z.object({ mfaRequired: z.literal(true), challenge: z.string() }),
    z.object({
      accessToken: z.string(),
      user: staffProfileSchema,
      // Sunucu tarafı bayrağı; kapalıysa istemci uyarıyı hiç göstermez.
      mfaWarningEnabled: z.boolean(),
      // Rol için MFA zorunlu ama hesapta kurulu değil: yalnızca kurulum uçları açık.
      mfaSetupRequired: z.boolean(),
    }),
  ]),
});

export const refreshResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    accessToken: z.string(),
    // Sayfa yenilendiğinde kullanıcı + MFA durumu tazelensin diye geri döner.
    user: staffProfileSchema.optional(),
    mfaWarningEnabled: z.boolean().optional(),
    mfaSetupRequired: z.boolean().optional(),
  }),
});

export const sessionsResponseSchema = z.object({
  success: z.literal(true),
  data: z.array(z.object({
    sid: z.string(),
    current: z.boolean(),
    // Redis TTL, süresi olmayan/kaybolan anahtar için -1/-2 dönebilir.
    expiresInSeconds: z.number().int(),
  })),
});

export const revokedSessionsResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ revoked: z.number().int().nonnegative() }),
});

export const mfaSetupResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ secret: z.string(), uri: z.string() }),
});

