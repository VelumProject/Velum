/** Parse redis://[:password@]host:port[/db] into connection options (BullMQ / ioredis compatible). */
export function redisOptions(url: string): { host: string; port: number; password?: string; username?: string; db?: number; tls?: object } {
  const u = new URL(url);
  const out: { host: string; port: number; password?: string; username?: string; db?: number; tls?: object } = {
    host: u.hostname,
    port: Number(u.port || 6379),
  };
  if (u.password) out.password = decodeURIComponent(u.password);
  if (u.username) out.username = decodeURIComponent(u.username);
  const db = u.pathname.replace('/', '');
  if (db) out.db = Number(db);
  if (u.protocol === 'rediss:') out.tls = {};
  return out;
}
