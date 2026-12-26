import { NextResponse } from 'next/server';
import { requireAdminIdentity } from '@/lib/admin-auth';
import { githubReadHeaders, repoListUrl, resolveGitHubReadAccess } from '@/lib/github-read';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const OWNER = 'HazEOskA';

type GitHubRepo = {
  name: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  archived: boolean;
  fork: boolean;
};

export async function GET(request: Request) {
  const access = await resolveGitHubReadAccess(request, requireAdminIdentity);
  if (!access.ok) {
    return NextResponse.json({ error: access.error }, { status: access.status });
  }
  const { token } = access;

  try {
    const response = await fetch(repoListUrl(OWNER, token), {
      cache: 'no-store',
      headers: githubReadHeaders(token),
    });

    if (!response.ok) {
      throw new Error(`GitHub API HTTP ${response.status}`);
    }

    const data = (await response.json()) as GitHubRepo[];
    const repos = data
      .filter((repo) => !repo.archived)
      .filter((repo) => token || !repo.private)
      .map((repo) => ({
        name: repo.name,
        cloneUrl: repo.clone_url,
        defaultBranch: repo.default_branch,
        private: repo.private,
        fork: repo.fork,
      }));

    return NextResponse.json({
      owner: OWNER,
      repos,
      scope: token ? 'authenticated' : 'public',
      authenticated: Boolean(token),
    });
  } catch (error) {
    return NextResponse.json(
      {
        owner: OWNER,
        repos: [],
        scope: token ? 'authenticated' : 'public',
        authenticated: Boolean(token),
        error: error instanceof Error ? error.message : 'Nieznany błąd GitHub API.',
      },
      { status: 503 },
    );
  }
}
