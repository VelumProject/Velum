import { ed25519FromSeed } from '@gw/providers';
import { createMockProvider } from './server.ts';

const port = Number(process.env.MOCK_PROVIDER_PORT ?? 8090);
// DEV ONLY: act as a TEE host too, signing attestation reports with a root derived from this public dev seed.
const seed = process.env.MOCK_ATTESTATION_SEED;
const attestation = seed && process.env.MOCK_TEE_MEASUREMENT ? { privateKey: ed25519FromSeed(Buffer.from(seed, 'hex')).privateKey, measurement: process.env.MOCK_TEE_MEASUREMENT } : undefined;
createMockProvider(attestation ? { attestation } : {}).listen(port, '0.0.0.0', () => console.log(`mock provider listening on ${port}`));
