import { FormEvent, useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import api, { reloadSession } from '../../api/client';
import { useAuthStore } from '../../stores/auth.store';
import { PageHeader } from '../../components/ui/PageHeader';

type Session = { sid: string; current: boolean; expiresInSeconds: number };
type MfaStatus = { enabled: boolean; recoveryCodesRemaining: number; required: boolean };
/** Parola + güncel kod isteyen iki işlem: kodları yenile / MFA'yı kapat. */
type ConfirmAction = 'regenerate' | 'disable';

const apiError = (error: unknown) => (error as { response?: { data?: { error?: string } } }).response?.data?.error;

export default function AccountPage() {
  const { t } = useTranslation();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [mfaStatus, setMfaStatus] = useState<MfaStatus | null>(null);
  const [mfaSetup, setMfaSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaPassword, setMfaPassword] = useState('');
  /** Yalnızca üretildikleri anda ekranda duran kurtarma kodları. */
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const logout = useAuthStore((state) => state.logout);
  const navigate = useNavigate();

  const loadSessions = useCallback(async () => {
    const response = await api.get('/auth/staff/sessions');
    setSessions(response.data.data);
  }, []);

  const loadMfaStatus = useCallback(async () => {
    const response = await api.get('/auth/staff/mfa/status');
    setMfaStatus(response.data.data);
  }, []);

  useEffect(() => {
    void loadSessions();
    void loadMfaStatus();
  }, [loadSessions, loadMfaStatus]);

  const resetMfaForm = () => {
    setMfaCode('');
    setMfaPassword('');
    setConfirmAction(null);
  };

  const revokeOthers = async () => {
    const response = await api.delete('/auth/staff/sessions/others');
    toast.success(t('account.sessionsRevoked', { count: response.data.data.revoked }));
    await loadSessions();
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api.post('/auth/staff/change-password', { currentPassword, newPassword });
      logout();
      toast.success(t('account.passwordChanged'));
      navigate('/staff/login');
    } catch (error: unknown) {
      toast.error(apiError(error) || t('account.passwordChangeFailed'));
    } finally {
      setBusy(false);
    }
  };

  const startMfa = async () => {
    try {
      const response = await api.post('/auth/staff/mfa/setup');
      setMfaSetup(response.data.data);
    } catch (error: unknown) {
      toast.error(apiError(error) || t('account.mfaEnableFailed'));
    }
  };

  // Parola istenir: yalnızca açık bir oturuma (access token) erişen biri kendi
  // anahtarını bağlayıp hesabı ele geçiremesin. Etkinleştirme diğer oturumları kapatır.
  const enableMfa = async () => {
    try {
      const response = await api.post('/auth/staff/mfa/enable', { code: mfaCode, password: mfaPassword });
      setRecoveryCodes(response.data.data.recoveryCodes);
      toast.success(t('account.mfaEnabled'));
      setMfaSetup(null);
      resetMfaForm();
      // Sunucu eldeki access token'ı geçersiz kıldı: yenisi MFA'yı karşılar ve (rol için
      // zorunluysa) panelin geri kalanının kilidi açılır.
      await reloadSession();
      await Promise.all([loadSessions(), loadMfaStatus()]);
    } catch (error: unknown) {
      toast.error(apiError(error) || t('account.mfaEnableFailed'));
    }
  };

  const confirmMfaAction = async (event: FormEvent) => {
    event.preventDefault();
    if (!confirmAction) return;
    const body = { code: mfaCode, password: mfaPassword };
    try {
      if (confirmAction === 'regenerate') {
        const response = await api.post('/auth/staff/mfa/recovery-codes', body);
        setRecoveryCodes(response.data.data.recoveryCodes);
        toast.success(t('account.recoveryRegenerated'));
      } else {
        await api.post('/auth/staff/mfa/disable', body);
        setRecoveryCodes(null);
        toast.success(t('account.mfaDisabled'));
        await reloadSession();
      }
      resetMfaForm();
      await loadMfaStatus();
    } catch (error: unknown) {
      toast.error(apiError(error) || t('account.operationFailed'));
    }
  };

  const copyRecoveryCodes = async () => {
    if (!recoveryCodes || !navigator.clipboard) return;
    await navigator.clipboard.writeText(recoveryCodes.join('\n'));
    toast.success(t('account.recoveryCopied'));
  };

  const codeInput = (
    <label className="block text-sm">{t('account.mfaCodeLabel')}
      <input inputMode="numeric" pattern="[0-9]{6}" maxLength={6} value={mfaCode} autoComplete="one-time-code"
        onChange={(event) => setMfaCode(event.target.value.replace(/\D/g, ''))} className="input-field mt-1 w-full" />
    </label>
  );
  const passwordInput = (
    <label className="block text-sm">{t('account.currentPassword')}
      <input type="password" autoComplete="current-password" value={mfaPassword}
        onChange={(event) => setMfaPassword(event.target.value)} className="input-field mt-1 w-full" />
    </label>
  );

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={t('account.eyebrow')} title={t('account.title')} description={t('account.headerDescription')} />
      <div className="grid gap-6 xl:grid-cols-2">
      <section className="card p-6">
        <h2 className="font-semibold mb-4">{t('account.passwordHeading')}</h2>
        <form onSubmit={changePassword} className="space-y-4">
          <label className="block text-sm">{t('account.currentPassword')}
            <input type="password" autoComplete="current-password" required value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)} className="input-field mt-1 w-full" />
          </label>
          <label className="block text-sm">{t('account.newPassword')}
            <input type="password" autoComplete="new-password" required minLength={12} value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)} className="input-field mt-1 w-full" />
          </label>
          <p className="text-xs text-muted">{t('account.passwordHint')}</p>
          <button disabled={busy} className="btn-primary">{busy ? t('account.changing') : t('account.changePassword')}</button>
        </form>
      </section>
      <section className="card p-6 space-y-4">
        <div>
          <h2 className="font-semibold">
            {t('account.mfaHeading')}
            {mfaStatus?.required && (
              <span className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-500/15 dark:text-amber-200">{t('account.mfaRequiredBadge')}</span>
            )}
          </h2>
          <p className="text-sm text-muted">{mfaStatus?.enabled ? t('account.mfaActive') : t('account.mfaDescription')}</p>
        </div>

        {recoveryCodes && (
          <div className="space-y-3 rounded-control border border-amber-300 bg-amber-50 p-4 dark:border-amber-500/40 dark:bg-amber-500/10">
            <h3 className="text-sm font-semibold">{t('account.recoveryHeading')}</h3>
            <p className="text-sm">{t('account.recoveryShownOnce')}</p>
            <ul className="grid grid-cols-2 gap-2 font-mono text-sm" aria-label={t('account.recoveryHeading')}>
              {recoveryCodes.map((code) => <li key={code} className="select-all rounded-sm bg-white px-2 py-1 text-center dark:bg-slate-900">{code}</li>)}
            </ul>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void copyRecoveryCodes()} className="btn-secondary text-sm">{t('account.recoveryCopy')}</button>
              <button type="button" onClick={() => setRecoveryCodes(null)} className="btn-primary text-sm">{t('account.recoverySaved')}</button>
            </div>
          </div>
        )}

        {mfaStatus && !mfaStatus.enabled && (!mfaSetup ? <button onClick={startMfa} className="btn-secondary">{t('account.startMfa')}</button> : <div className="space-y-3">
          <p className="text-sm">{t('account.mfaAddKey')}</p>
          <code className="block break-all rounded-sm bg-gray-100 dark:bg-slate-800 p-3 select-all">{mfaSetup.secret}</code>
          <a className="text-sm text-primary-600 underline" href={mfaSetup.uri}>{t('account.openInAuthenticator')}</a>
          {codeInput}
          {passwordInput}
          <p className="text-xs text-muted">{t('account.mfaEnableHint')}</p>
          <button onClick={enableMfa} disabled={mfaCode.length !== 6 || !mfaPassword} className="btn-primary">{t('account.enable')}</button>
        </div>)}

        {mfaStatus?.enabled && !recoveryCodes && (
          <div className="space-y-3">
            <p className="text-sm">{t('account.recoveryIntro')}</p>
            <p className={`text-sm ${mfaStatus.recoveryCodesRemaining <= 3 ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-muted'}`}>
              {t('account.recoveryRemaining', { count: mfaStatus.recoveryCodesRemaining })}
              {mfaStatus.recoveryCodesRemaining <= 3 && ` — ${t('account.recoveryLow')}`}
            </p>
            {confirmAction ? (
              <form onSubmit={(event) => void confirmMfaAction(event)} className="space-y-3 rounded-control border border-subtle p-4">
                <h3 className="text-sm font-semibold">{t('account.mfaConfirmHeading')}</h3>
                {confirmAction === 'regenerate' && <p className="text-xs text-muted">{t('account.recoveryRegenerateHint')}</p>}
                {passwordInput}
                {codeInput}
                <div className="flex gap-2">
                  <button type="submit" disabled={mfaCode.length !== 6 || !mfaPassword} className="btn-primary text-sm">
                    {confirmAction === 'regenerate' ? t('account.recoveryRegenerate') : t('account.mfaDisable')}
                  </button>
                  <button type="button" onClick={resetMfaForm} className="btn-secondary text-sm">{t('account.cancel')}</button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={() => setConfirmAction('regenerate')} className="btn-secondary text-sm">{t('account.recoveryRegenerate')}</button>
                {mfaStatus.required
                  ? <span className="text-xs text-muted">{t('account.mfaDisableRequired')}</span>
                  : <button type="button" onClick={() => setConfirmAction('disable')} className="btn-secondary text-sm">{t('account.mfaDisable')}</button>}
              </div>
            )}
          </div>
        )}
      </section>
      <section className="card p-6 xl:col-span-2">
        <div className="flex items-center justify-between gap-4">
          <div><h2 className="font-semibold">{t('account.sessionsHeading')}</h2><p className="text-sm text-muted">{t('account.sessionsOpen', { count: sessions.length })}</p></div>
          <button onClick={revokeOthers} className="btn-secondary">{t('account.revokeOthers')}</button>
        </div>
      </section>
      </div>
    </div>
  );
}
