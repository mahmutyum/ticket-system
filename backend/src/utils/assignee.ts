import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Bir personel, verilen şirketin talebine atanabilir mi?
 *
 * Atama hedefi eskiden yalnızca biçim olarak (cuid) doğrulanıyordu:
 *  - talebin şirketine ERİŞİMİ OLMAYAN personele atama yapılabiliyordu — atama
 *    bildirimi (konu, açıklama, talep sahibi) kapsam dışındaki kişiye e-postalanıyor,
 *    şirketler arası ayrım bildirim kanalından deliniyordu;
 *  - pasif hesaba atama yapılabiliyordu (talep sahipsiz kalıyordu);
 *  - var olmayan kimlik yabancı anahtar hatasıyla 500 döndürüyordu.
 * Kural: hesap etkin ve (admin ya da şirkete atanmış). `companyId` null (global
 * kategori) ise yalnızca admin her şirkete uygun sayılır.
 */
export async function isAssignableStaff(
  prisma: Pick<PrismaClient, 'staff'>,
  staffId: string,
  companyId: string | null,
): Promise<boolean> {
  const staff = await prisma.staff.findUnique({
    where: { id: staffId },
    select: {
      isActive: true,
      role: true,
      assignedCompanies: { where: { companyId: companyId ?? '' }, select: { companyId: true } },
    },
  });
  if (!staff?.isActive) return false;
  if (staff.role === 'admin') return true;
  return companyId !== null && staff.assignedCompanies.length > 0;
}

/**
 * Birden fazla personelin tümü şirkete atanabilir mi? (görev atananları)
 * Kural isAssignableStaff ile aynıdır: etkin ve (admin ya da şirkete atanmış).
 */
export async function areAllAssignable(
  prisma: Pick<PrismaClient, 'staff'>,
  staffIds: string[],
  companyId: string,
): Promise<boolean> {
  const ids = [...new Set(staffIds)];
  const count = await prisma.staff.count({
    where: {
      id: { in: ids },
      isActive: true,
      OR: [{ role: 'admin' }, { assignedCompanies: { some: { companyId } } }],
    },
  });
  return count === ids.length;
}
