import type { PrismaClient } from '../../src/generated/prisma/client.js';

/**
 * Portal talebi sunucuda şirketin zorunlu özel alanlarını doğrular. Seed verisinde
 * zorunlu alanlar var (ör. "Agent ID"); entegrasyon testleri bunlar için geçerli
 * birer değer gönderir.
 */
export async function requiredCustomFields(prisma: PrismaClient, companyId: string): Promise<Array<{ fieldId: string; value: string }>> {
  const fields = await prisma.customField.findMany({
    where: { isActive: true, required: true, OR: [{ companyId }, { companyId: null }] },
    select: { id: true, fieldType: true, options: true },
  });
  return fields.map((f) => {
    const value = f.fieldType === 'select' ? String((f.options as Array<string | number> | null)?.[0] ?? '')
      : f.fieldType === 'number' || f.fieldType === 'text' || f.fieldType === 'textarea' ? '1234'
      : f.fieldType === 'email' ? 'test@example.com'
      : f.fieldType === 'url' ? 'https://example.com'
      : '05551112233';
    return { fieldId: f.id, value };
  });
}
