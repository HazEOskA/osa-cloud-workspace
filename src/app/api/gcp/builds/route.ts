import { NextResponse } from 'next/server';
import { requireAdminIdentity } from '@/lib/admin-auth';
import { listCloudBuilds } from '@/lib/gcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAdminIdentity(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const result = await listCloudBuilds();
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      {
        builds: [],
        scope: 'global',
        error: error instanceof Error ? error.message : 'Nieznany błąd Cloud Build API.',
      },
      { status: 503 },
    );
  }
}
