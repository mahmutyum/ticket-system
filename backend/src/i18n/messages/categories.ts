export const categoriesMessages = {
  tr: {
    'categories.invalidParent': 'Üst kategori aynı şirkette (ya da global) olmalı ve döngü oluşturmamalı.',
    'categories.assigneeNotAllowed': 'Otomatik atanacak personel etkin olmalı ve kategorinin şirketine erişebilmeli.',
    'categories.reorderForbidden': 'Yetkili olmadığınız kategorileri sıralayamazsınız',
    'categories.companyForbidden': 'Bu şirket için yetkiniz yok',
    'categories.notFound': 'Kategori bulunamadı',
    'categories.forbidden': 'Bu kategori için yetkiniz yok',
    'categories.moveForbidden': 'Kategoriyi yetkili olmadığınız bir şirkete taşıyamazsınız',
  } as Record<string, string>,
  en: {
    'categories.invalidParent': 'The parent category must be in the same company (or global) and must not create a cycle.',
    'categories.assigneeNotAllowed': 'The auto-assignee must be active and have access to the category\'s company.',
    'categories.reorderForbidden': 'You cannot reorder categories you are not authorized for',
    'categories.companyForbidden': 'You do not have permission for this company',
    'categories.notFound': 'Category not found',
    'categories.forbidden': 'You do not have permission for this category',
    'categories.moveForbidden': 'You cannot move a category to a company you are not authorized for',
  } as Record<string, string>,
};
