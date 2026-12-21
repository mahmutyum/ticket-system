import { FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import api from '../api/client';
import { getApiError } from '../utils/api-error';
import { useAuthStore } from '../stores/auth.store';
import { Modal } from './ui/Modal';

type StepUpDialogProps = {
  open: boolean;
  onClose: () => void;
  /** Doğrulama başarılı — bekleyen işlem yeniden denenir. */
  onVerified: () => void;
};

/**
 * Hassas işlem (kasa görüntüleme) öncesi kimlik yeniden doğrulama penceresi.
 * MFA'lı hesap authenticator koduyla, MFA'sız hesap parolayla doğrulanır; sunucu
 * MFA'lı hesapta parolayı kabul etmez.
 *
 * Form yalnızca pencere açıkken mount edilir: girilen parola/kod bileşen durumunda
 * yaşar ve pencere kapanınca (unmount) bellekten düşer.
 */
export function StepUpDialog({ open, onClose, onVerified }: StepUpDialogProps) {
  const { t } = useTranslation();
  return (
    <Modal open={open} onClose={onClose} title={t('stepUp.title')} ariaLabel={t('stepUp.title')} closeOnBackdrop={false}>
      {open && <StepUpForm onClose={onClose} onVerified={onVerified} />}
    </Modal>
  );
}

function StepUpForm({ onClose, onVerified }: Omit<StepUpDialogProps, 'open'>) {
  const { t } = useTranslation();
  const mfaEnabled = useAuthStore((s) => s.user?.mfaEnabled === true);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/staff/step-up', mfaEnabled ? { code: value } : { password: value });
      onVerified();
    } catch (err) {
      setError(getApiError(err, t('stepUp.failed')));
      setValue('');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="space-y-4 text-sm">
      <p className="text-muted">{t('stepUp.description')}</p>
      <label className="block">
        <span className="mb-1 block text-xs font-medium">{mfaEnabled ? t('stepUp.code') : t('stepUp.password')}</span>
        {mfaEnabled ? (
          <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required autoFocus
            className="input-field w-full text-center tracking-[0.35em]"
            value={value} onChange={(e) => setValue(e.target.value.replace(/\D/g, ''))} />
        ) : (
          <input type="password" autoComplete="current-password" required autoFocus
            className="input-field w-full" value={value} onChange={(e) => setValue(e.target.value)} />
        )}
      </label>
      {!mfaEnabled && <p className="text-xs text-muted">{t('stepUp.ssoHint')}</p>}
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onClose}>{t('common.cancel')}</button>
        <button type="submit" className="btn-primary" disabled={busy || !value}>{busy ? t('stepUp.verifying') : t('stepUp.confirm')}</button>
      </div>
    </form>
  );
}
