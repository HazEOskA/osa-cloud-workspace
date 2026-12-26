import test from 'node:test';
import assert from 'node:assert/strict';
import { githubReadHeaders, repoListUrl, resolveGitHubReadAccess } from './github-read.ts';

process.env.GITHUB_TOKEN = 'server-token';

const request = (authorization?: string) =>
  new Request('https://panel.example/api/repos', authorization ? { headers: { authorization } } : undefined);

test('anonymous reads never receive the server token', async () => {
  const access = await resolveGitHubReadAccess(request(), async () => {
    throw new Error('admin check must not run without credentials');
  });
  assert.deepEqual(access, { ok: true, token: null });
  assert.equal('Authorization' in githubReadHeaders(null), false);
  assert.match(repoListUrl('HazEOskA', null), /\/users\/HazEOskA\/repos/);
});

test('a rejected login is an error, not a public or authenticated read', async () => {
  const denied = { ok: false as const, status: 403, error: 'nope' };
  assert.deepEqual(await resolveGitHubReadAccess(request('Bearer other'), async () => denied), denied);
});

test('the verified admin reads with the server token', async () => {
  const access = await resolveGitHubReadAccess(request('Bearer good'), async () => ({ ok: true, email: 'a@b.c' }));
  assert.deepEqual(access, { ok: true, token: 'server-token' });
  assert.equal(githubReadHeaders('server-token').Authorization, 'Bearer server-token');
  assert.match(repoListUrl('HazEOskA', 'server-token'), /\/user\/repos/);
});
