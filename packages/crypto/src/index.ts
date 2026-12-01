export * from './kms.ts';
export * from './envelope.ts';
export * from './hmac.ts';
import { LocalKms, type Kms } from './kms.ts';

export function createKms(env: { KMS_PROVIDER: 'local'; KMS_LOCAL_MASTER_KEY: string }): Kms {
  switch (env.KMS_PROVIDER) {
    case 'local':
      return new LocalKms(env.KMS_LOCAL_MASTER_KEY);
  }
}
