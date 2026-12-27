import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient, GoogleAuth } from 'google-auth-library';

type Env = Record<string, string | undefined>;
type SubjectToken = (audience: string) => Promise<string>;

const SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];
const PROVIDER = /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
const SERVICE_ACCOUNT = /^[a-z0-9-]+@[a-z0-9.:-]+\.iam\.gserviceaccount\.com$/;

/**
 * Cloud Run i lokalnie: Application Default Credentials.
 * Vercel: krótkotrwały token OIDC projektu wymieniany na dostęp konta usługi, bez klucza na stałe.
 */
export function createGoogleAuth(
  env: Env = process.env,
  vercelToken: SubjectToken = (audience) => getVercelOidcToken({ audience }),
): GoogleAuth {
  const provider = env.GCP_WORKLOAD_IDENTITY_PROVIDER?.trim();
  const account = env.GCP_SERVICE_ACCOUNT_EMAIL?.trim();

  if (env.K_SERVICE || (!env.VERCEL && !provider)) return new GoogleAuth({ scopes: SCOPES });

  if (!provider || !account) {
    throw new Error('Vercel niepołączony z Google Cloud. Uruchom scripts/connect-vercel-gcp.sh i wklej zmienne w Vercelu.');
  }
  if (!PROVIDER.test(provider)) throw new Error('GCP_WORKLOAD_IDENTITY_PROVIDER ma nieprawidłowy format.');
  if (!SERVICE_ACCOUNT.test(account)) throw new Error('GCP_SERVICE_ACCOUNT_EMAIL ma nieprawidłowy format.');

  const authClient = ExternalAccountClient.fromJSON({
    type: 'external_account',
    audience: `//iam.googleapis.com/${provider}`,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:generateAccessToken`,
    // Token Vercela istnieje tylko w trakcie żądania, dlatego pobieramy go dopiero przy wymianie.
    subject_token_supplier: { getSubjectToken: () => vercelToken(`https://iam.googleapis.com/${provider}`) },
  });
  if (!authClient) throw new Error('Nie udało się utworzyć klienta federacji Google.');
  authClient.scopes = SCOPES;
  return new GoogleAuth({ authClient, projectId: env.GCP_PROJECT_ID?.trim() || undefined });
}

let shared: GoogleAuth | null = null;

/** Tworzone przy pierwszym użyciu, żeby brak konfiguracji nie wywracał builda. */
export function googleAuth(): GoogleAuth {
  shared ??= createGoogleAuth();
  return shared;
}
