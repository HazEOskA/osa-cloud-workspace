import path from 'node:path';
import { ClientAssertionCredential, DefaultAzureCredential, type TokenCredential } from '@azure/identity';
import { fromWebToken } from '@aws-sdk/credential-providers';
import { GoogleAuth } from 'google-auth-library';
import { Orchestrator } from './engine.ts';
import { AwsProvider } from './providers/aws.ts';
import { AzureProvider } from './providers/azure.ts';
import { GcpProvider } from './providers/gcp.ts';
import { FileStore, GcsStore, type StateStore } from './store.ts';
import type { ProviderRegistry } from './types.ts';

type Env = Record<string, string | undefined>;

export class ConfigError extends Error {}

/** Emulator zastępuje chmury i logowanie, więc nigdy nie działa w buildzie produkcyjnym. */
export function emulatorUrl(env: Env = process.env): string | null {
  const url = env.OSA_EMULATOR_URL?.trim().replace(/\/+$/, '');
  if (!url || process.env.NODE_ENV === 'production' || env.K_SERVICE) return null;
  if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new ConfigError('OSA_EMULATOR_URL musi wskazywać localhost.');
  return url;
}

function googleAuth() {
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  return {
    token: async () => {
      const token = await auth.getAccessToken();
      if (!token) throw new ConfigError('ADC nie zwróciło tokenu.');
      return token;
    },
    projectId: () => auth.getProjectId(),
    identityToken: async (audience: string) => (await auth.getIdTokenClient(audience)).idTokenProvider.fetchIdToken(audience),
  };
}

export function buildOrchestrator(env: Env = process.env): Orchestrator {
  const emulator = emulatorUrl(env);
  const google = googleAuth();
  const gcpToken = emulator ? async () => 'emulator' : google.token;

  let providers: ProviderRegistry;
  if (emulator) {
    providers = {
      gcp: new GcpProvider({ env, token: gcpToken, projectId: async () => env.GCP_PROJECT_ID ?? 'emulator', runUrl: `${emulator}/run`, computeUrl: `${emulator}/gce` }),
      aws: new AwsProvider({ env, endpoint: `${emulator}/aws`, credentials: { accessKeyId: 'emulator', secretAccessKey: 'emulator' } }),
      azure: new AzureProvider({ env, token: gcpToken, baseUrl: `${emulator}/arm` }),
    };
  } else {
    const projectId = async () => env.GCP_PROJECT_ID?.trim() || google.projectId();
    // Na Cloud Run: federacja tożsamości Google, bez kluczy AWS/Azure. Lokalnie: standardowe łańcuchy SDK.
    const federated = Boolean(env.K_SERVICE);
    const roleArn = env.AWS_ROLE_ARN?.trim();
    const awsCredentials = federated && roleArn
      ? async () => fromWebToken({ roleArn, roleSessionName: 'osa-orchestrator', webIdentityToken: await google.identityToken('sts.amazonaws.com') })()
      : undefined;
    const tenant = env.AZURE_TENANT_ID?.trim();
    const client = env.AZURE_CLIENT_ID?.trim();
    let azureCredential: TokenCredential | null = null;
    const azureToken = async () => {
      azureCredential ??= federated && tenant && client
        ? new ClientAssertionCredential(tenant, client, () => google.identityToken('api://AzureADTokenExchange'))
        : new DefaultAzureCredential();
      const token = await azureCredential.getToken('https://management.azure.com/.default');
      if (!token) throw new ConfigError('Azure nie zwrócił tokenu.');
      return token.token;
    };
    providers = {
      gcp: new GcpProvider({ env, token: gcpToken, projectId }),
      aws: new AwsProvider({ env, credentials: awsCredentials }),
      azure: new AzureProvider({ env, token: azureToken }),
    };
  }
  return new Orchestrator({ store: buildStore(env, gcpToken, emulator), providers });
}

function buildStore(env: Env, token: () => Promise<string>, emulator: string | null): StateStore {
  const bucket = env.OSA_STATE_BUCKET?.trim();
  if (bucket) return new GcsStore({ bucket, token, baseUrl: emulator ? `${emulator}/gcs` : undefined });
  // Dysk Cloud Run znika z instancją: run w trakcie wdrożenia przepadłby razem ze snapshotem do rollbacku.
  if (env.K_SERVICE) throw new ConfigError('Brak OSA_STATE_BUCKET. Na Cloud Run stan runów wymaga Cloud Storage.');
  return new FileStore(env.OSA_STATE_DIR?.trim() || path.join(process.cwd(), '.osa-state'));
}

let shared: Orchestrator | null = null;

export function orchestrator(): Orchestrator {
  shared ??= buildOrchestrator();
  return shared;
}
