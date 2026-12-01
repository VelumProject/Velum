import { z } from 'zod';

/** Object storage (SeaweedFS S3 gateway in docker compose, any S3 in production). */
export const s3Env = z.object({
  /** Server-side encryption on top of our client-side AES-256-GCM. Keep AES256 wherever the backend supports it. */
  S3_SSE: z.enum(['AES256', 'none']).default('AES256'),
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().min(1).default('media'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});
