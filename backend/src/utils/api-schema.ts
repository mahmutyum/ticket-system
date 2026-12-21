import { z } from 'zod';

export const errorResponseSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  /**
   * Makinece okunur neden — istemcinin metne bakmadan dallanması gereken durumlar:
   * `mfa_setup_required` (rol için MFA zorunlu, hesapta kurulu değil),
   * `step_up_required` (hassas işlem için yeniden doğrulama gerekli).
   */
  code: z.string().optional(),
});

export const successResponseSchema = z.object({ success: z.literal(true) });

export const commonErrorResponses = {
  400: errorResponseSchema,
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  429: errorResponseSchema,
} as const;
