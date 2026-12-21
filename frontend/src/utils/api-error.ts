import axios from 'axios';

export function getApiError(error: unknown, fallback: string): string {
  if (axios.isAxiosError<{ error?: string }>(error)) {
    return error.response?.data?.error || fallback;
  }
  return fallback;
}

/** Sunucu hassas işlem için yeniden doğrulama mı istiyor? (403 + `code: step_up_required`) */
export function isStepUpRequired(error: unknown): boolean {
  return axios.isAxiosError<{ code?: string }>(error)
    && error.response?.status === 403
    && error.response.data?.code === 'step_up_required';
}
