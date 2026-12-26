const GITHUB_API = 'https://api.github.com';

export type AdminCheck =
  | { ok: true; email: string }
  | { ok: false; status: number; error: string };

export type GitHubReadAccess =
  | { ok: true; token: string | null }
  | { ok: false; status: number; error: string };

/**
 * Serwerowy token GitHub widzi prywatne repo, więc używamy go tylko dla
 * zalogowanego administratora. Bez nagłówka Authorization odczyt jest publiczny.
 * Błędne logowanie to błąd, a nie ciche zejście do widoku publicznego.
 */
export async function resolveGitHubReadAccess(
  request: Request,
  checkAdmin: (request: Request) => Promise<AdminCheck>,
): Promise<GitHubReadAccess> {
  if (!request.headers.get('authorization')) return { ok: true, token: null };

  const auth = await checkAdmin(request);
  if (!auth.ok) return auth;
  return { ok: true, token: process.env.GITHUB_TOKEN?.trim() || null };
}

export function githubReadHeaders(token: string | null): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'OSA-Cloud-Workspace',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function repoListUrl(owner: string, token: string | null): string {
  return token
    ? `${GITHUB_API}/user/repos?per_page=100&sort=updated&affiliation=owner`
    : `${GITHUB_API}/users/${owner}/repos?per_page=100&sort=updated`;
}
