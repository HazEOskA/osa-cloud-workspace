import { NextResponse } from 'next/server';
import { requireAdminIdentity } from '@/lib/admin-auth';
import { listCloudRunServices } from '@/lib/gcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAdminIdentity(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const result = await listCloudRunServices();
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      {
        services: [],
        errors: [{
          source: 'cloud-run-service',
          scope: 'UNKNOWN',
          resource: null,
          message: error instanceof Error ? error.message : 'Nieznany błąd Cloud Run API.',
        }],
      },
      { status: 503 },
    );
  }
}
