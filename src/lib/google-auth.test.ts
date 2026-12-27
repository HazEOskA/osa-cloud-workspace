import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseExternalAccountClient } from 'google-auth-library';
import { createGoogleAuth } from './google-auth.ts';

const PROVIDER = 'projects/123/locations/global/workloadIdentityPools/osa-vercel/providers/vercel';
const ACCOUNT = 'osa-panel-vercel@demo.iam.gserviceaccount.com';
const VERCEL = { VERCEL: '1', GCP_PROJECT_ID: 'demo', GCP_WORKLOAD_IDENTITY_PROVIDER: PROVIDER, GCP_SERVICE_ACCOUNT_EMAIL: ACCOUNT };

test('Vercel: token projektu wymieniany w STS, potem dostęp konta usługi', async () => {
  const audiences: string[] = [];
  const auth = createGoogleAuth(VERCEL, async (audience) => { audiences.push(audience); return 'vercel-jwt'; });
  const client = await auth.getClient();
  assert.ok(client instanceof BaseExternalAccountClient);

  const calls: Array<{ url: string; body: string; authorization: string | null }> = [];
  const fetchImplementation = async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: String(init?.body ?? ''), authorization: new Headers(init?.headers).get('authorization') });
    const data = url.startsWith('https://sts.')
      ? { access_token: 'federated', expires_in: 3600, token_type: 'Bearer', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token' }
      : { accessToken: 'service-account', expireTime: new Date(Date.now() + 3_600_000).toISOString() };
    return new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
  };
  client.transporter.defaults.fetchImplementation = fetchImplementation as typeof fetch;
  // Wymiana w STS ma własny transporter w bibliotece Google.
  const sts = (client as unknown as { stsCredential: { transporter: typeof client.transporter } }).stsCredential;
  sts.transporter.defaults.fetchImplementation = fetchImplementation as typeof fetch;

  assert.equal(await auth.getAccessToken(), 'service-account');
  assert.deepEqual(audiences, [`https://iam.googleapis.com/${PROVIDER}`]);
  const body = new URLSearchParams(calls[0].body);
  assert.equal(body.get('audience'), `//iam.googleapis.com/${PROVIDER}`);
  assert.equal(body.get('subject_token'), 'vercel-jwt');
  assert.ok(calls[1].url.includes(`${ACCOUNT}:generateAccessToken`));
  assert.equal(calls[1].authorization, 'Bearer federated');
  assert.equal(await auth.getProjectId(), 'demo');
});

test('Vercel bez konfiguracji zgłasza jasny błąd, a nie brak ADC', () => {
  assert.throws(() => createGoogleAuth({ VERCEL: '1' }), /connect-vercel-gcp\.sh/);
  assert.throws(() => createGoogleAuth({ ...VERCEL, GCP_SERVICE_ACCOUNT_EMAIL: '' }), /connect-vercel-gcp\.sh/);
  assert.throws(() => createGoogleAuth({ ...VERCEL, GCP_WORKLOAD_IDENTITY_PROVIDER: 'https://evil.example' }), /format/);
  assert.throws(() => createGoogleAuth({ ...VERCEL, GCP_SERVICE_ACCOUNT_EMAIL: 'x/../y@demo.iam.gserviceaccount.com' }), /format/);
});

test('Cloud Run i lokalnie zostaje ADC', () => {
  const fail = async () => { throw new Error('nie wolno pytać Vercela'); };
  for (const env of [{}, { ...VERCEL, K_SERVICE: 'osa-cloud-workspace' }]) {
    assert.equal(createGoogleAuth(env, fail).cachedCredential, null);
  }
});
