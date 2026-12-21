import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Edit2, UserX, UserCheck, Building2, KeyRound, Link2, Unlink, ShieldOff } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../api/client';
import { qk } from '../../api/query-keys';
import { getApiError } from '../../utils/api-error';
import type { Company, Staff } from '../../types';
import { PageHeader } from '../../components/ui/PageHeader';
import { ErrorState } from '../../components/ui/AsyncState';
import { Modal } from '../../components/ui/Modal';
import { useEnumLabels } from '../../i18n/labels';
import { IdentityProvidersModal } from './IdentityProvidersModal';

const ROLE_VALUES = ['admin', 'it_manager', 'it_staff'];

interface StaffForm {
  email: string;
  fullName: string;
  password: string;
  role: string;
  department: string;
  phone: string;
}

const emptyForm: StaffForm = { email: '', fullName: '', password: '', role: 'it_staff', department: '', phone: '' };

export default function StaffManagementPage() {
  const { t } = useTranslation();
  const labels = useEnumLabels();
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [showSso, setShowSso] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<StaffForm>(emptyForm);

  // Company assignment
  const [showCompanyModal, setShowCompanyModal] = useState(false);
  const [companyStaffId, setCompanyStaffId] = useState('');
  const [companyStaffName, setCompanyStaffName] = useState('');
  const [selectedCompanyIds, setSelectedCompanyIds] = useState<string[]>([]);

  const { data: staffList, isError: staffLoadFailed, refetch: refetchStaff } = useQuery<Staff[]>({
    queryKey: qk.staff.list,
    queryFn: async () => (await api.get('/staff')).data.data,
  });

  const { data: allCompanies } = useQuery<Company[]>({
    queryKey: ['companies'],
    queryFn: async () => (await api.get('/companies')).data.data,
  });

  const update = (fields: Partial<StaffForm>) => setForm(prev => ({ ...prev, ...fields }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editId) {
        const { email: _email, password, ...editable } = form;
        const payload = { ...editable, ...(password ? { password } : {}) };
        await api.put(`/staff/${editId}`, payload);
        toast.success(t('staffMgmt.toast.updated'));
      } else {
        await api.post('/staff', form);
        toast.success(t('staffMgmt.toast.added'));
      }
      queryClient.invalidateQueries({ queryKey: qk.staff.all });
      setShowForm(false);
      setEditId(null);
      setForm(emptyForm);
    } catch (err: unknown) {
      toast.error(getApiError(err, t('common.operationFailed')));
    }
  };

  const handleEdit = (staff: Staff) => {
    setEditId(staff.id);
    setForm({
      email: staff.email,
      fullName: staff.fullName,
      password: '',
      role: staff.role,
      department: staff.department || '',
      phone: staff.phone || '',
    });
    setShowForm(true);
  };

  const handleToggleActive = async (id: string, isActive: boolean) => {
    try {
      if (isActive) {
        await api.delete(`/staff/${id}`);
        toast.success(t('staffMgmt.toast.deactivated'));
      } else {
        await api.put(`/staff/${id}`, { isActive: true });
        toast.success(t('staffMgmt.toast.activated'));
      }
      queryClient.invalidateQueries({ queryKey: qk.staff.all });
    } catch {
      toast.error(t('common.operationFailed'));
    }
  };

  // SSO bağlama: admin/MFA'lı hesaplar ve e-postayı doğrulanmış bildirmeyen
  // sağlayıcılar (LDAP vb.) otomatik bağlanmaz — tek seferlik onay gerekir.
  const handleApproveSsoLink = async (staff: Staff) => {
    try {
      await api.post(`/staff/${staff.id}/sso-link-approval`);
      toast.success(t('staffMgmt.toast.ssoLinkApproved', { name: staff.fullName }));
    } catch (err) {
      toast.error(getApiError(err, t('common.operationFailed')));
    }
  };

  // Telefonunu ve kurtarma kodlarını kaybeden personel için: MFA kurulumu silinir,
  // tüm oturumları kapanır; kişi (zorunluysa girişte) yeniden kurar.
  const handleResetMfa = async (staff: Staff) => {
    if (!confirm(t('staffMgmt.mfaResetConfirm', { name: staff.fullName }))) return;
    try {
      await api.post(`/staff/${staff.id}/mfa/reset`);
      toast.success(t('staffMgmt.toast.mfaReset'));
      queryClient.invalidateQueries({ queryKey: qk.staff.all });
    } catch (err) {
      toast.error(getApiError(err, t('common.operationFailed')));
    }
  };

  const handleUnlinkSso = async (staff: Staff) => {
    if (!confirm(t('staffMgmt.ssoUnlinkConfirm', { name: staff.fullName }))) return;
    try {
      await api.delete(`/staff/${staff.id}/sso-link`);
      toast.success(t('staffMgmt.toast.ssoUnlinked'));
      queryClient.invalidateQueries({ queryKey: qk.staff.all });
    } catch (err) {
      toast.error(getApiError(err, t('common.operationFailed')));
    }
  };

  const openCompanyModal = (staff: Staff) => {
    setCompanyStaffId(staff.id);
    setCompanyStaffName(staff.fullName);
    setSelectedCompanyIds(
      (staff.assignedCompanies || []).map(ac => ac.companyId)
    );
    setShowCompanyModal(true);
  };

  const handleSaveCompanies = async () => {
    try {
      await api.put(`/staff/${companyStaffId}/companies`, { companyIds: selectedCompanyIds });
      queryClient.invalidateQueries({ queryKey: qk.staff.all });
      setShowCompanyModal(false);
      toast.success(t('staffMgmt.toast.companiesUpdated'));
    } catch {
      toast.error(t('staffMgmt.toast.updateFailed'));
    }
  };

  const toggleCompany = (id: string) => {
    setSelectedCompanyIds(prev =>
      prev.includes(id) ? prev.filter(c => c !== id) : [...prev, id]
    );
  };

  return (
    <div className="space-y-4">
      <PageHeader eyebrow={t('staffMgmt.eyebrow')} title={t('staffMgmt.title')} description={t('staffMgmt.description')} actions={
        <div className="flex flex-wrap gap-2">
          <button onClick={() => setShowSso(true)} className="btn-secondary flex items-center gap-2">
            <KeyRound className="w-4 h-4" /> {t('staffMgmt.sso.button')}
          </button>
          <button
            onClick={() => { setShowForm(true); setEditId(null); setForm(emptyForm); }}
            className="btn-primary flex items-center gap-2"
          >
            <Plus className="w-4 h-4" /> {t('staffMgmt.newStaff')}
          </button>
        </div>
      } />

      {showSso && <IdentityProvidersModal onClose={() => setShowSso(false)} />}

      {/* Staff Form Modal */}
      {showForm && (
        <Modal
          open
          onClose={() => { setShowForm(false); setEditId(null); }}
          ariaLabel={editId ? t('staffMgmt.editStaff') : t('staffMgmt.newStaff')}
          closeOnBackdrop={false}
        >
          <h2 className="dialog-title mb-4">{editId ? t('staffMgmt.editStaff') : t('staffMgmt.newStaff')}</h2>
          <form onSubmit={handleSubmit} className="space-y-3">
              {!editId && (
                <div>
                  <label className="block text-sm font-medium mb-1">{t('common.email')} *</label>
                  <input type="email" className="input-field" value={form.email} onChange={e => update({ email: e.target.value })} required />
                </div>
              )}
              <div>
                <label className="block text-sm font-medium mb-1">{t('common.fullName')} *</label>
                <input type="text" className="input-field" value={form.fullName} onChange={e => update({ fullName: e.target.value })} required />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">{editId ? t('staffMgmt.passwordEditLabel') : `${t('staffMgmt.passwordLabel')} *`}</label>
                <input type="password" className="input-field" value={form.password} onChange={e => update({ password: e.target.value })} required={!editId} minLength={8} />
              </div>
              <div>
                <label className="block text-sm font-medium mb-1">{t('common.role')} *</label>
                <select className="input-field" value={form.role} onChange={e => update({ role: e.target.value })}>
                  {ROLE_VALUES.map(r => <option key={r} value={r}>{labels.role(r)}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium mb-1">{t('common.department')}</label>
                  <input type="text" className="input-field" value={form.department} onChange={e => update({ department: e.target.value })} />
                </div>
                <div>
                  <label className="block text-sm font-medium mb-1">{t('common.phone')}</label>
                  <input type="tel" className="input-field" value={form.phone} onChange={e => update({ phone: e.target.value })} />
                </div>
              </div>
              <div className="flex gap-3 pt-2">
                <button type="submit" className="btn-primary flex-1">{t('common.save')}</button>
                <button type="button" onClick={() => { setShowForm(false); setEditId(null); }} className="btn-secondary flex-1">{t('common.cancel')}</button>
              </div>
          </form>
        </Modal>
      )}

      {/* Company Assignment Modal */}
      {showCompanyModal && (
        <Modal
          open
          onClose={() => setShowCompanyModal(false)}
          ariaLabel={t('staffMgmt.companyModal.title')}
          closeOnBackdrop={false}
        >
          <h2 className="dialog-title mb-2">{t('staffMgmt.companyModal.title')}</h2>
          <p className="text-sm text-gray-500 mb-4">
            <strong>{companyStaffName}</strong> {t('staffMgmt.companyModal.question')}
          </p>
          <p className="text-xs text-gray-400 mb-3">
            {t('staffMgmt.companyModal.hint')}
          </p>

            <div className="space-y-2 max-h-60 overflow-y-auto">
              {allCompanies?.map(c => (
                <label
                  key={c.id}
                  className={`flex items-center gap-3 p-3 rounded-inset border cursor-pointer transition-colors ${
                    selectedCompanyIds.includes(c.id) ? 'border-primary-500 bg-primary-50' : 'border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-800/50'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={selectedCompanyIds.includes(c.id)}
                    onChange={() => toggleCompany(c.id)}
                    className="rounded-sm text-primary-600"
                  />
                  <div>
                    <span className="font-medium text-sm">{c.name}</span>
                    <span className="text-xs text-gray-400 ml-2">{labels.groupType(c.groupType)}</span>
                  </div>
                </label>
              ))}
            </div>

          <div className="flex gap-3 pt-4 mt-4 border-t">
            <button onClick={handleSaveCompanies} className="btn-primary flex-1">{t('common.save')}</button>
            <button onClick={() => setShowCompanyModal(false)} className="btn-secondary flex-1">{t('common.cancel')}</button>
          </div>
        </Modal>
      )}

      {/* Staff table */}
      <div className="card p-0 overflow-hidden">
        <table className="data-table">
          <thead>
            <tr className="bg-gray-50 dark:bg-slate-800/50 text-left text-gray-500">
              <th className="px-4 py-3 font-medium">{t('common.fullName')}</th>
              <th className="px-4 py-3 font-medium">{t('common.email')}</th>
              <th className="px-4 py-3 font-medium">{t('common.role')}</th>
              <th className="px-4 py-3 font-medium">{t('staffMgmt.companies')}</th>
              <th className="px-4 py-3 font-medium">{t('staffMgmt.ticketCount')}</th>
              <th className="px-4 py-3 font-medium">{t('common.status')}</th>
              <th className="px-4 py-3 font-medium">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {staffLoadFailed && <tr><td colSpan={6} className="py-4"><ErrorState title={t('common.loadError')} retryLabel={t('common.retry')} onRetry={() => void refetchStaff()} /></td></tr>}
            {staffList?.map(staff => {
              const companyNames = (staff.assignedCompanies || []).map(ac => ac.company.name).filter(Boolean);
              return (
                <tr key={staff.id} className="border-t hover:bg-gray-50 dark:hover:bg-slate-800/50">
                  <td className="px-4 py-3 font-medium">{staff.fullName}</td>
                  <td className="px-4 py-3 text-gray-500">{staff.email}</td>
                  <td className="px-4 py-3 text-xs">{labels.role(staff.role)}</td>
                  <td className="px-4 py-3">
                    {staff.role === 'admin' ? (
                      <span className="text-xs text-gray-400">{t('staffMgmt.allCompanies')}</span>
                    ) : companyNames.length > 0 ? (
                      <div className="flex flex-wrap gap-1">
                        {companyNames.map((name: string) => (
                          <span key={name} className="text-xs bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded-sm">{name}</span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-xs text-red-500">{t('staffMgmt.noAccess')}</span>
                    )}
                  </td>
                  <td className="px-4 py-3">{staff._count?.assignedTickets || 0}</td>
                  <td className="px-4 py-3">
                    <span className={`px-2 py-0.5 rounded-full text-xs ${staff.isActive ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                      {staff.isActive ? t('common.active') : t('common.inactive')}
                    </span>
                    <span className={`ml-1 px-2 py-0.5 rounded-full text-xs ${staff.mfaEnabled ? 'bg-blue-100 text-blue-700' : 'bg-gray-100 text-gray-600'}`}>
                      {staff.mfaEnabled ? t('staffMgmt.mfaOn') : t('staffMgmt.mfaOff')}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex gap-1">
                      <button onClick={() => openCompanyModal(staff)} className="icon-button min-h-8 min-w-8 border-0" title={t('staffMgmt.companyAssignment')} aria-label={t('staffMgmt.aria.companyAssignment', { name: staff.fullName })}>
                        <Building2 className="w-4 h-4 text-purple-500" />
                      </button>
                      <button onClick={() => handleEdit(staff)} className="icon-button min-h-8 min-w-8 border-0" title={t('common.edit')} aria-label={t('staffMgmt.aria.edit', { name: staff.fullName })}>
                        <Edit2 className="w-4 h-4 text-gray-500" />
                      </button>
                      {staff.ssoLinked ? (
                        <button onClick={() => handleUnlinkSso(staff)} className="icon-button min-h-8 min-w-8 border-0" title={t('staffMgmt.ssoUnlink')} aria-label={t('staffMgmt.aria.ssoUnlink', { name: staff.fullName })}>
                          <Unlink className="w-4 h-4 text-amber-600" />
                        </button>
                      ) : staff.isActive && (
                        <button onClick={() => handleApproveSsoLink(staff)} className="icon-button min-h-8 min-w-8 border-0" title={t('staffMgmt.ssoApproveLink')} aria-label={t('staffMgmt.aria.ssoApproveLink', { name: staff.fullName })}>
                          <Link2 className="w-4 h-4 text-primary-600" />
                        </button>
                      )}
                      {staff.mfaEnabled && (
                        <button onClick={() => handleResetMfa(staff)} className="icon-button min-h-8 min-w-8 border-0" title={t('staffMgmt.mfaReset')} aria-label={t('staffMgmt.aria.mfaReset', { name: staff.fullName })}>
                          <ShieldOff className="w-4 h-4 text-amber-600" />
                        </button>
                      )}
                      <button onClick={() => handleToggleActive(staff.id, staff.isActive)} className="icon-button min-h-8 min-w-8 border-0" title={staff.isActive ? t('staffMgmt.deactivate') : t('staffMgmt.activate')} aria-label={staff.isActive ? t('staffMgmt.aria.deactivate', { name: staff.fullName }) : t('staffMgmt.aria.activate', { name: staff.fullName })}>
                        {staff.isActive ? <UserX className="w-4 h-4 text-red-500" /> : <UserCheck className="w-4 h-4 text-green-500" />}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
