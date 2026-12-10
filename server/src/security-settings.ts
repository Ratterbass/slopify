import type { DB } from './db.js';
import { config } from './config.js';

let runtimePasswordRecovery = false;
export const setRuntimePasswordRecovery = (value: boolean) => { runtimePasswordRecovery = value; };

export function passwordLoginEnabled(db: DB) {
  if (config.passwordLoginForceEnable) return true;
  if (runtimePasswordRecovery) return true;
  if (config.passwordLoginEnv !== null) return config.passwordLoginEnv;
  const saved = (db.prepare("SELECT v FROM kv WHERE k='security:password-login'").get() as any)?.v;
  return saved !== '0';
}
