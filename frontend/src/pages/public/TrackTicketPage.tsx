import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { KeyRound, LockKeyhole, MailCheck, Search } from 'lucide-react';
import axios from 'axios';
import toast from 'react-hot-toast';

export default function TrackTicketPage() {
  const { t } = useTranslation();
  const [ticketNumber, setTicketNumber] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ticketNumber || !email) return;
    setLoading(true);
    try {
      // Sunucu erişim bağlantısını YALNIZCA talep sahibinin e-postasına gönderir
      // ve eşleşme olsun olmasın aynı yanıtı döner (talep/e-posta doğrulama
      // oracle'ı olmasın). Bu yüzden burada yönlendirme yok, bilgi mesajı var.
      await axios.post('/api/public/track', {
        ticketNumber: ticketNumber.trim(),
        email: email.trim(),
      });
      setSent(true);
    } catch (err) {
      const message =
        axios.isAxiosError(err) && err.response?.data?.error
          ? err.response.data.error
          : t('trackTicket.failed');
      toast.error(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="mx-auto grid max-w-4xl items-stretch gap-6 py-4 md:grid-cols-[.8fr_1.2fr] md:py-12">
      <div className="rounded-overlay bg-primary-700 p-7 text-white shadow-glow sm:p-8">
        <span className="inline-flex h-12 w-12 items-center justify-center rounded-inset bg-white/15"><KeyRound className="h-6 w-6" /></span>
        <h2 className="mt-6 text-2xl font-bold">{t('trackTicket.heroTitle')}</h2>
        <p className="mt-3 text-sm leading-6 text-primary-100">{t('trackTicket.heroDesc')}</p>
        <div className="mt-8 flex gap-3 rounded-inset bg-black/10 p-4 text-sm text-primary-50"><LockKeyhole className="mt-0.5 h-5 w-5 shrink-0" /><p>{t('trackTicket.heroNote')}</p></div>
      </div>
      <div className="card p-6 sm:p-8">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-primary-600 dark:text-primary-300">{t('trackTicket.eyebrow')}</p>
        <h2 className="mt-2 text-2xl font-bold">{t('trackTicket.title')}</h2>
        <p className="mt-2 mb-6 text-sm text-muted">
          {t('trackTicket.subtitle')}
        </p>

        {sent && (
          <div role="status" className="mb-4 flex gap-3 rounded-inset border border-primary-200 bg-primary-50 p-4 text-sm text-primary-800 dark:border-primary-800 dark:bg-primary-950 dark:text-primary-200">
            <MailCheck className="mt-0.5 h-5 w-5 shrink-0" />
            <p>{t('trackTicket.sent')}</p>
          </div>
        )}

        <form onSubmit={handleSearch} className="space-y-4">
          <div>
            <label htmlFor="track-ticket-number" className="block text-sm font-medium mb-1">
              {t('trackTicket.ticketNumberLabel')}
            </label>
            <input
              id="track-ticket-number"
              type="text"
              className="input-field w-full"
              value={ticketNumber}
              onChange={e => setTicketNumber(e.target.value)}
              placeholder={t('trackTicket.ticketNumberPlaceholder')}
              required
            />
          </div>

          <div>
            <label htmlFor="track-email" className="block text-sm font-medium mb-1">
              {t('trackTicket.emailLabel')}
            </label>
            <input
              id="track-email"
              type="email"
              className="input-field w-full"
              value={email}
              onChange={e => setEmail(e.target.value)}
              placeholder={t('trackTicket.emailPlaceholder')}
              required
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="btn-primary flex w-full items-center justify-center gap-2 py-3"
          >
            <Search className="w-4 h-4" />
            {loading ? t('trackTicket.searching') : t('trackTicket.submit')}
          </button>
          {/* Tek sorguluk aramaya alternatif: e-posta doğrulamalı birleşik liste (v1.3). */}
          <p className="text-center text-xs text-muted">
            <Link to="/my" className="text-primary-600 hover:underline">{t('trackTicket.myTicketsLink')}</Link>
          </p>
        </form>
      </div>
    </div>
  );
}
