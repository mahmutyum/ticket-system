import { useState } from 'react';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Download, ShieldCheck } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { getApiError } from '../../utils/api-error';
import { downloadAuthenticated } from '../../utils/download';
import { PageHeader } from '../../components/ui/PageHeader';
import { ErrorState } from '../../components/ui/AsyncState';

/**
 * Denetim kaydı (v1.4, admin) — kayıtlar v1.4'e kadar yalnızca yazılıyordu; kasa
 * görüntülemelerini ya da başarısız girişleri görmek için veritabanına girmek
 * gerekiyordu. Liste filtrelenir, CSV'ye aktarılır ve kurcalama kanıtı zinciri
 * buradan doğrulanır.
 */

type AuditRow = {
  id: string;
  seq: number | null;
  entityType: string;
  entityId: string;
  action: string;
  changes: unknown;
  performedBy: string;
  ipAddress: string | null;
  createdAt: string;
};

type AuditPage = {
  data: AuditRow[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  entityTypes: string[];
};

type Verification = {
  ok: boolean;
  checked: number;
  unsealed: number;
  headSeq: number;
  headHash: string;
  prunedSeq: number;
  brokenAtSeq: number | null;
  reason: 'hash_mismatch' | 'sequence_gap' | 'head_mismatch' | null;
};

type Filters = { entityType: string; action: string; performedBy: string; dateFrom: string; dateTo: string; includeGeneric: boolean };

const EMPTY_FILTERS: Filters = { entityType: '', action: '', performedBy: '', dateFrom: '', dateTo: '', includeGeneric: false };
const PAGE_SIZE = 50;

/** Boş alanları atar; tarih alanlarını gün sınırlarına (yerel saat) çevirir. */
function toParams(filters: Filters): Record<string, string> {
  const params: Record<string, string> = {};
  if (filters.entityType) params.entityType = filters.entityType;
  if (filters.action.trim()) params.action = filters.action.trim();
  if (filters.performedBy.trim()) params.performedBy = filters.performedBy.trim();
  if (filters.dateFrom) params.dateFrom = new Date(`${filters.dateFrom}T00:00:00`).toISOString();
  if (filters.dateTo) params.dateTo = new Date(`${filters.dateTo}T23:59:59.999`).toISOString();
  if (filters.includeGeneric) params.includeGeneric = 'true';
  return params;
}

function formatChanges(changes: unknown): string {
  if (changes === null || typeof changes !== 'object' || Object.keys(changes).length === 0) return '';
  return JSON.stringify(changes);
}

export default function AuditLogPage() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language?.startsWith('tr') ? 'tr-TR' : 'en-GB';
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [exporting, setExporting] = useState(false);

  const setFilter = (patch: Partial<Filters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(1);
  };

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['audit-logs', filters, page],
    placeholderData: keepPreviousData,
    queryFn: async () =>
      (await api.get('/audit-logs', { params: { ...toParams(filters), page, limit: PAGE_SIZE } })).data as AuditPage,
  });

  const verifyMutation = useMutation({
    mutationFn: async () => (await api.get('/audit-logs/verify')).data.data as Verification,
    onSuccess: setVerification,
    onError: (err) => toast.error(getApiError(err, t('auditLog.verifyFailed'))),
  });

  const exportCsv = async () => {
    setExporting(true);
    try {
      const query = new URLSearchParams(toParams(filters)).toString();
      await downloadAuthenticated(`/audit-logs/export/csv${query ? `?${query}` : ''}`, `audit-log-${new Date().toISOString().slice(0, 10)}.csv`);
    } catch (err) {
      toast.error(getApiError(err, t('auditLog.exportFailed')));
    } finally {
      setExporting(false);
    }
  };

  const rows = data?.data ?? [];
  const pagination = data?.pagination;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={t('auditLog.eyebrow')}
        title={t('auditLog.title')}
        description={t('auditLog.description')}
        actions={
          <>
            <button type="button" className="btn-secondary text-sm" disabled={verifyMutation.isPending} onClick={() => verifyMutation.mutate()}>
              <ShieldCheck className="mr-1 inline h-4 w-4" />
              {verifyMutation.isPending ? t('auditLog.verifying') : t('auditLog.verify')}
            </button>
            <button type="button" className="btn-secondary text-sm" disabled={exporting} onClick={() => void exportCsv()}>
              <Download className="mr-1 inline h-4 w-4" />{t('auditLog.export')}
            </button>
          </>
        }
      />

      {verification && (
        <div
          role={verification.ok ? 'status' : 'alert'}
          className={`rounded-control border px-4 py-3 text-sm ${verification.ok
            ? 'border-green-300 bg-green-50 text-green-900 dark:border-green-500/40 dark:bg-green-500/10 dark:text-green-200'
            : 'border-red-300 bg-red-50 text-red-900 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-200'}`}
        >
          <p className="font-semibold">
            {verification.ok
              ? t('auditLog.verifyOk', { count: verification.checked, head: verification.headSeq })
              : t('auditLog.verifyBroken', { seq: verification.brokenAtSeq ?? '?', reason: t(`auditLog.reasons.${verification.reason ?? 'hash_mismatch'}`) })}
          </p>
          {verification.unsealed > 0 && <p>{t('auditLog.verifyUnsealed', { count: verification.unsealed })}</p>}
          {verification.ok && verification.headHash && (
            <p className="mt-1 text-xs">
              <code className="break-all font-mono">#{verification.headSeq} · {verification.headHash}</code>
              <span className="mt-1 block opacity-80">{t('auditLog.headHint')}</span>
            </p>
          )}
        </div>
      )}

      <div className="card grid gap-3 p-4 text-sm sm:grid-cols-2 lg:grid-cols-5">
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{t('auditLog.filters.entityType')}</span>
          <select className="input-field" value={filters.entityType} onChange={(e) => setFilter({ entityType: e.target.value })}>
            <option value="">{t('auditLog.filters.all')}</option>
            {(data?.entityTypes ?? []).map((type) => <option key={type} value={type}>{type}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{t('auditLog.filters.action')}</span>
          <input className="input-field" value={filters.action} maxLength={128} placeholder="credential_reveal"
            onChange={(e) => setFilter({ action: e.target.value })} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{t('auditLog.filters.performedBy')}</span>
          <input className="input-field" value={filters.performedBy} maxLength={254}
            onChange={(e) => setFilter({ performedBy: e.target.value })} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{t('auditLog.filters.dateFrom')}</span>
          <input type="date" className="input-field" value={filters.dateFrom} onChange={(e) => setFilter({ dateFrom: e.target.value })} />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium">{t('auditLog.filters.dateTo')}</span>
          <input type="date" className="input-field" value={filters.dateTo} onChange={(e) => setFilter({ dateTo: e.target.value })} />
        </label>
        <label className="flex items-center gap-2 sm:col-span-2 lg:col-span-4">
          <input type="checkbox" checked={filters.includeGeneric} onChange={(e) => setFilter({ includeGeneric: e.target.checked })} />
          <span>{t('auditLog.filters.includeGeneric')}</span>
        </label>
        <button type="button" className="btn-secondary text-sm" onClick={() => { setFilters(EMPTY_FILTERS); setPage(1); }}>
          {t('auditLog.filters.clear')}
        </button>
      </div>

      {isError ? (
        <ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => void refetch()} />
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase text-muted dark:bg-slate-900">
              <tr>
                <th className="px-4 py-3">#</th>
                <th className="px-4 py-3">{t('auditLog.columns.time')}</th>
                <th className="px-4 py-3">{t('auditLog.columns.actor')}</th>
                <th className="px-4 py-3">{t('auditLog.columns.action')}</th>
                <th className="px-4 py-3">{t('auditLog.columns.entity')}</th>
                <th className="px-4 py-3">{t('auditLog.columns.ip')}</th>
                <th className="px-4 py-3">{t('auditLog.columns.details')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
              {rows.map((row) => (
                <tr key={row.id} className="align-top">
                  <td className="px-4 py-3 font-mono text-xs text-muted">{row.seq ?? t('auditLog.unsealed')}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs">{new Date(row.createdAt).toLocaleString(lang)}</td>
                  <td className="px-4 py-3 text-xs">{row.performedBy}</td>
                  <td className="px-4 py-3 font-mono text-xs">{row.action}</td>
                  <td className="px-4 py-3 text-xs">
                    <span className="font-medium">{row.entityType}</span>
                    <span className="block break-all font-mono text-muted">{row.entityId}</span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">{row.ipAddress ?? '—'}</td>
                  <td className="max-w-xs break-all px-4 py-3 font-mono text-xs text-muted">{formatChanges(row.changes)}</td>
                </tr>
              ))}
              {!isLoading && rows.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-sm text-muted">{t('auditLog.empty')}</td></tr>
              )}
              {isLoading && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-sm text-muted">{t('common.loading')}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {pagination && pagination.total > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <span className="text-muted">{t('auditLog.total', { count: pagination.total })}</span>
          <div className="flex items-center gap-2">
            <button type="button" className="btn-secondary text-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('auditLog.prev')}</button>
            <span>{t('auditLog.page', { page: pagination.page, pages: Math.max(1, pagination.totalPages) })}</span>
            <button type="button" className="btn-secondary text-sm" disabled={page >= pagination.totalPages} onClick={() => setPage(page + 1)}>{t('auditLog.next')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
