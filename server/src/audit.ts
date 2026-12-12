import type { FastifyRequest } from 'fastify';
import type { DB } from './db.js';
import { proxyConfig } from './deviceAccess.js';
import { requestIp } from './proxy.js';

/** Record security events without credentials, bearer tokens, or provider claims. */
export function auditEvent(db: DB, req: FastifyRequest, event: string, actorId: string | null, actorName: string | null, target: string | null, details: object = {}) {
  actorName ??= (req as any).user?.name ?? (actorId ? (db.prepare('SELECT name FROM users WHERE id=?').get(actorId) as any)?.name : null) ?? null;
  db.prepare('INSERT INTO audit_events (at,actor_id,actor_name,event,target,ip,details) VALUES (?,?,?,?,?,?,?)')
    .run(Date.now(), actorId, actorName, event, target, requestIp(req, proxyConfig), JSON.stringify(details));
}
