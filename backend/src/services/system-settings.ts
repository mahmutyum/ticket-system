import type { PrismaClient } from '../generated/prisma/client.js';
import { authSettingsSchema, type AuthSettings } from './sso/config.js';

/** `system_settings.auth` — bozuk/eksik değer varsayılanlara iner. */
export async function getAuthSettings(prisma: Pick<PrismaClient, 'systemSetting'>): Promise<AuthSettings> {
  const row = await prisma.systemSetting.findUnique({ where: { key: 'auth' } });
  const parsed = authSettingsSchema.safeParse(row?.value ?? {});
  return parsed.success ? parsed.data : authSettingsSchema.parse({});
}

/**
 * `authenticate` her istekte MFA zorunluluğunu sorabilir; her seferinde DB'ye gitmemek
 * için ayar kısa süre bellekte tutulur. Ayar değişince aynı süreçte hemen, diğer
 * replikalarda en geç TTL sonunda geçerli olur.
 */
const AUTH_SETTINGS_TTL_MS = 15_000;
let cached: { at: number; value: AuthSettings } | null = null;

export async function getAuthSettingsCached(prisma: Pick<PrismaClient, 'systemSetting'>): Promise<AuthSettings> {
  if (cached && Date.now() - cached.at < AUTH_SETTINGS_TTL_MS) return cached.value;
  const value = await getAuthSettings(prisma);
  cached = { at: Date.now(), value };
  return value;
}

export function invalidateAuthSettingsCache(): void {
  cached = null;
}

/** Bu rol için MFA zorunlu mu? */
export async function isMfaRequiredForRole(prisma: Pick<PrismaClient, 'systemSetting'>, role: string): Promise<boolean> {
  return (await getAuthSettingsCached(prisma)).mfaRequiredRoles.some((r) => r === role);
}
