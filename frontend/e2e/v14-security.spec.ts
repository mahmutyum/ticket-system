import { expect, test, type Page } from '@playwright/test';

/**
 * v1.4 — step-up, MFA zorunluluğu, kurtarma kodu ve denetim kaydı ekranları.
 * API taklit edilir; sunucu tarafı davranış backend testlerinde sınanır. Buradaki
 * amaç istemcinin sunucu sinyallerine (403 kodları, bayraklar) doğru tepki vermesi.
 */
async function forceTurkish(page: Page) {
  await page.addInitScript(() => localStorage.setItem('lang', 'tr'));
}

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const DASHBOARD = {
  success: true,
  data: {
    summary: { totalOpen: 0, totalInProgress: 0, todayCreated: 0, slaViolations: 0, myOpen: 0 },
    byStatus: [], byPriority: [], byCompany: [], recentTickets: [], accessibleCompanies: [],
  },
};

/** Genel yakalayıcı EN İLK kaydedilir (Playwright'ta son kayıt önceliklidir). */
async function baseMocks(page: Page, session: Record<string, unknown>) {
  await page.route('**/api/**', (route) => route.fulfill(json({ success: true, data: {} })));
  await page.route('**/api/companies/admin/all', (route) => route.fulfill(json({ success: true, data: [] })));
  await page.route('**/api/dashboard/stats', (route) => route.fulfill(json(DASHBOARD)));
  await page.route('**/api/auth/staff/sessions', (route) => route.fulfill(json({ success: true, data: [] })));
  await page.route('**/api/auth/staff/login', (route) => route.fulfill(json({ success: true, data: session })));
}

async function login(page: Page) {
  await page.goto('/staff/login');
  await page.getByLabel('E-posta').fill('admin@example.com');
  await page.getByLabel('Şifre').fill('correct-password');
  await page.getByRole('button', { name: 'Giriş Yap' }).click();
}

async function goto(page: Page, path: string) {
  await page.evaluate((target) => {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, path);
}

const USER = { id: 'staff-1', email: 'admin@example.com', fullName: 'Admin User', role: 'admin', mfaEnabled: false, locale: 'tr' };

test('kasa görüntüleme step-up ister; doğrulamadan sonra aynı işlem tamamlanır', async ({ page }) => {
  await forceTurkish(page);
  await baseMocks(page, { accessToken: 'access-token', user: USER, mfaWarningEnabled: false, mfaSetupRequired: false });
  await page.route(/\/api\/credentials(?:\?.*)?$/, (route) => route.fulfill(json({
    success: true,
    data: [{ id: 'credential-1', title: 'Sunucu', category: 'Linux', url: null, username: 'root', companyId: null, createdAt: '2026-07-16T10:00:00Z', updatedAt: '2026-07-16T10:00:00Z', company: null }],
  })));
  let verified = false;
  let stepUpBody: unknown = null;
  await page.route('**/api/auth/staff/step-up', async (route) => {
    stepUpBody = route.request().postDataJSON();
    verified = true;
    await route.fulfill(json({ success: true, data: { expiresInSeconds: 300 } }));
  });
  await page.route('**/api/credentials/credential-1/reveal', (route) => route.fulfill(verified
    ? json({ success: true, data: { password: 'very-secret-password', notes: null } })
    : json({ success: false, code: 'step_up_required', error: 'Bu işlem için kimliğinizi yeniden doğrulamanız gerekiyor' }, 403)));

  await login(page);
  await expect(page).toHaveURL(/\/staff$/);
  await goto(page, '/staff/passwords');
  await expect(page.getByText('Sunucu')).toBeVisible({ timeout: 10_000 });

  await page.getByTitle('Şifreyi göster (denetim kaydına yazılır)').click();
  const dialog = page.getByRole('dialog', { name: 'Kimliğinizi doğrulayın' });
  await expect(dialog).toBeVisible();
  await expect(page.getByText('very-secret-password')).toHaveCount(0);

  // MFA'sız hesap parolayla doğrulanır.
  await dialog.getByLabel('Hesap parolanız').fill('correct-password');
  await dialog.getByRole('button', { name: 'Doğrula' }).click();
  await expect(page.getByText('very-secret-password')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(stepUpBody).toEqual({ password: 'correct-password' });
});

test('MFA zorunlu rolde giriş kuruluma yönlendirir; kurulum kurtarma kodlarını bir kez gösterir', async ({ page }) => {
  await forceTurkish(page);
  await baseMocks(page, { accessToken: 'access-token', user: USER, mfaWarningEnabled: true, mfaSetupRequired: true });
  let enabled = false;
  await page.route('**/api/auth/staff/mfa/status', (route) => route.fulfill(json({
    success: true, data: { enabled, recoveryCodesRemaining: enabled ? 10 : 0, required: true },
  })));
  await page.route('**/api/auth/staff/mfa/setup', (route) => route.fulfill(json({
    success: true, data: { secret: 'JBSWY3DPEHPK3PXP', uri: 'otpauth://totp/x' },
  })));
  const codes = Array.from({ length: 10 }, (_, i) => `AAAAA-BBBB${i}`);
  await page.route('**/api/auth/staff/mfa/enable', (route) => {
    enabled = true;
    return route.fulfill(json({ success: true, data: { recoveryCodes: codes } }));
  });
  await page.route('**/api/auth/staff/refresh', (route) => route.fulfill(json({
    success: true,
    data: { accessToken: 'access-token-2', user: { ...USER, mfaEnabled: enabled }, mfaWarningEnabled: true, mfaSetupRequired: !enabled },
  })));

  await login(page);
  await expect(page).toHaveURL(/\/staff\/account$/);
  await expect(page.getByText('İki adımlı doğrulama (MFA) zorunlu')).toBeVisible();

  // Kurulum bitmeden başka bir sayfaya gidilemez.
  await goto(page, '/staff/tickets');
  await expect(page).toHaveURL(/\/staff\/account$/);

  await page.getByRole('button', { name: 'MFA kurulumu başlat' }).click();
  await page.getByLabel('Üretilen 6 haneli kod').fill('123456');
  await page.getByLabel('Mevcut şifre').last().fill('correct-password');
  await page.getByRole('button', { name: 'Etkinleştir' }).click();

  await expect(page.getByText('AAAAA-BBBB0')).toBeVisible();
  await expect(page.getByText(/YALNIZCA şimdi gösteriliyor/)).toBeVisible();
  await expect(page.getByText('İki adımlı doğrulama (MFA) zorunlu')).toHaveCount(0);
  await page.getByRole('button', { name: 'Kodları kaydettim' }).click();
  await expect(page.getByText('AAAAA-BBBB0')).toHaveCount(0);
  await expect(page.getByText('Kalan kurtarma kodu: 10')).toBeVisible();
  // Zorunlu rolde kapatma seçeneği sunulmaz.
  await expect(page.getByRole('button', { name: "MFA'yı kapat" })).toHaveCount(0);

  // Kilit açıldı: diğer sayfalara gidilebilir.
  await goto(page, '/staff/tickets');
  await expect(page).toHaveURL(/\/staff\/tickets$/);
});

test('MFA girişinde kurtarma kodu kullanılabilir', async ({ page }) => {
  await forceTurkish(page);
  await baseMocks(page, { mfaRequired: true, challenge: 'challenge-token-1234567890' });
  let verifyBody: unknown = null;
  await page.route('**/api/auth/staff/mfa/verify-login', async (route) => {
    verifyBody = route.request().postDataJSON();
    await route.fulfill(json({ success: true, data: { accessToken: 'access-token', user: { ...USER, mfaEnabled: true }, mfaWarningEnabled: false, mfaSetupRequired: false } }));
  });

  await login(page);
  await page.getByRole('button', { name: /kurtarma kodu kullan/ }).click();
  await page.getByLabel('Kurtarma kodu').fill('abcde-fghjk');
  await page.getByRole('button', { name: 'Kodu Doğrula' }).click();
  await expect(page).toHaveURL(/\/staff$/);
  expect(verifyBody).toEqual({ challenge: 'challenge-token-1234567890', code: 'abcde-fghjk' });
});

test('denetim kaydı listelenir, filtrelenir ve zincir doğrulama sonucu gösterilir', async ({ page }) => {
  await forceTurkish(page);
  await baseMocks(page, { accessToken: 'access-token', user: USER, mfaWarningEnabled: false, mfaSetupRequired: false });
  const queries: string[] = [];
  await page.route(/\/api\/audit-logs(\?.*)?$/, (route) => {
    queries.push(new URL(route.request().url()).search);
    return route.fulfill(json({
      success: true,
      data: [{
        id: 'a1', seq: 42, entityType: 'credential', entityId: 'c-1', action: 'credential_reveal',
        changes: { title: 'Root şifresi' }, performedBy: 'admin@example.com', ipAddress: '10.0.0.5', createdAt: '2026-12-20T10:00:00Z',
      }],
      pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
      entityTypes: ['auth', 'credential'],
    }));
  });
  await page.route('**/api/audit-logs/verify', (route) => route.fulfill(json({
    success: true,
    data: { ok: false, checked: 41, unsealed: 0, headSeq: 42, headHash: 'abc', prunedSeq: 0, brokenAtSeq: 17, reason: 'hash_mismatch' },
  })));

  await login(page);
  await expect(page).toHaveURL(/\/staff$/);
  await goto(page, '/staff/audit-log');
  await expect(page.getByRole('heading', { name: 'Denetim kaydı' })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText('credential_reveal')).toBeVisible();
  await expect(page.getByText('{"title":"Root şifresi"}')).toBeVisible();

  await page.getByLabel('Kayıt türü').selectOption('credential');
  await expect.poll(() => queries.some((q) => q.includes('entityType=credential'))).toBe(true);

  await page.getByRole('button', { name: 'Zinciri doğrula' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'ZİNCİR BOZUK' })).toContainText('#17');
});
