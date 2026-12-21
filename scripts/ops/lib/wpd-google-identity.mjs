// WP-D runtime identity adapter (R5 §5.8, §8.2; D-R2-5, D-R5-4) for the operator wrappers only.
//
// It lives outside backend/functions/src on purpose: the deployed source tree must never reach a
// network or load credentials (billing B1 isolation invariant, PL-PP-WP03-33). The pure enforcement
// logic (backend/functions/src/ops/identityCheck.ts) receives this adapter through its port.
//
// Reads only `type` and `service_account_impersonation_url` from the Application Default Credentials
// file; the access token is sent only in a POST body or an Authorization header and is never printed,
// logged or persisted. Used only on hosted runs; never in tests. Whether these Google APIs behave this
// way under impersonated ADC is hosted obligation O-1/O-7 (NOT_RUN).
import { readFileSync } from 'node:fs';
import path from 'node:path';

export function readAdcInfo(env = process.env, platform = process.platform) {
  const dir = env.CLOUDSDK_CONFIG ?? (platform === 'win32' ? path.join(env.APPDATA ?? '', 'gcloud') : path.join(env.HOME ?? '', '.config', 'gcloud'));
  const parsed = JSON.parse(readFileSync(path.join(dir, 'application_default_credentials.json'), 'utf8'));
  const o = typeof parsed === 'object' && parsed !== null ? parsed : {};
  const url = typeof o.service_account_impersonation_url === 'string' ? o.service_account_impersonation_url : '';
  const m = /serviceAccounts\/([^/:]+@[^/:]+):generateAccessToken$/.exec(url);
  return { type: typeof o.type === 'string' ? o.type : null, impersonationTarget: m?.[1] ? decodeURIComponent(m[1]) : null };
}

/** IdentityPort for an initialized firebase-admin App (its ADC credential supplies the token). */
export function googleIdentityPortFor(app) {
  return {
    adc: () => readAdcInfo(),
    async accessToken() {
      const credential = app?.options?.credential;
      if (!credential) throw new Error('no credential');
      return (await credential.getAccessToken()).access_token;
    },
    async tokenEmail(token) {
      const res = await fetch('https://oauth2.googleapis.com/tokeninfo', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: token }).toString(),
      });
      if (!res.ok) return null;
      const body = await res.json();
      return typeof body?.email === 'string' ? body.email : null;
    },
    async grantedPermissions(token, projectId, permissions) {
      const res = await fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:testIamPermissions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ permissions }),
      });
      if (!res.ok) throw new Error('testIamPermissions failed');
      const body = await res.json();
      return Array.isArray(body?.permissions) ? body.permissions.filter((p) => typeof p === 'string') : [];
    },
  };
}
