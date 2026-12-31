import { auth } from './firebase';
import { ADMIN_EMAIL, isAdminPhoneExact, normalizeRole } from './participantUtils';

export function getIsAdmin(): boolean {
  // 1. Google user admin check
  if (auth.currentUser?.email === ADMIN_EMAIL) return true;

  // 2. Check local phone user session (igualdade exata de telefone normalizado)
  try {
    const phoneUserSaved = localStorage.getItem('bolao_phone_user');
    if (phoneUserSaved) {
      const parsed = JSON.parse(phoneUserSaved);
      const phone = parsed?.memberData?.phone || parsed?.sessionUser?.phone || '';
      const uid = parsed?.sessionUser?.uid || '';
      if (
        normalizeRole(parsed?.memberData?.role) === 'admin' ||
        parsed?.sessionUser?.email === ADMIN_EMAIL ||
        uid.startsWith('admin_phone_') ||
        isAdminPhoneExact(phone)
      ) {
        return true;
      }
    }
  } catch {}

  // 3. Check generic cached user data
  try {
    const cachedData = localStorage.getItem('bolao_cache_user_data');
    if (cachedData) {
      const parsed = JSON.parse(cachedData);
      const phone = parsed?.phone || '';
      if (
        normalizeRole(parsed?.role) === 'admin' ||
        parsed?.email === ADMIN_EMAIL ||
        isAdminPhoneExact(phone)
      ) {
        return true;
      }
    }
  } catch {}

  return false;
}
