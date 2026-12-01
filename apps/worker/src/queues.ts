/** Queue & job names shared by producers (scheduler, api, gateway) and the worker. */
export const QUEUES = {
  maintenance: 'maintenance',
} as const;

export const JOBS = {
  ledgerInvariants: 'ledger-invariants',
  releaseExpiredHolds: 'release-expired-holds',
  mediaReconcile: 'media-reconcile',
  retentionPurge: 'retention-purge',
} as const;
