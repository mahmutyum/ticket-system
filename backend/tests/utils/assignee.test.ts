import { describe, it, expect } from 'vitest';
import { isAssignableStaff } from '../../src/utils/assignee.js';

/** Atama hedefi: etkin ve (admin ya da talebin şirketine atanmış). */
function prismaWith(staff: { isActive: boolean; role: string; companies: string[] } | null) {
  return {
    staff: {
      findUnique: async (args: { select: { assignedCompanies: { where: { companyId: string } } } }) => staff && {
        isActive: staff.isActive,
        role: staff.role,
        assignedCompanies: staff.companies.filter((c) => c === args.select.assignedCompanies.where.companyId).map((companyId) => ({ companyId })),
      },
    },
  } as never;
}

describe('isAssignableStaff', () => {
  it('şirkete atanmış etkin personel uygun; başka şirket uygun değil', async () => {
    const p = prismaWith({ isActive: true, role: 'it_staff', companies: ['co-a'] });
    expect(await isAssignableStaff(p, 's1', 'co-a')).toBe(true);
    expect(await isAssignableStaff(p, 's1', 'co-b')).toBe(false);
    expect(await isAssignableStaff(p, 's1', null)).toBe(false);
  });

  it('pasif ya da olmayan hesap uygun değil; admin her şirkete uygun', async () => {
    expect(await isAssignableStaff(prismaWith({ isActive: false, role: 'admin', companies: [] }), 's1', 'co-a')).toBe(false);
    expect(await isAssignableStaff(prismaWith(null), 'yok', 'co-a')).toBe(false);
    expect(await isAssignableStaff(prismaWith({ isActive: true, role: 'admin', companies: [] }), 's1', 'co-b')).toBe(true);
    expect(await isAssignableStaff(prismaWith({ isActive: true, role: 'admin', companies: [] }), 's1', null)).toBe(true);
  });
});
