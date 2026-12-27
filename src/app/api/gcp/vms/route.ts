import { NextResponse } from 'next/server';
import { requireAdminIdentity } from '@/lib/admin-auth';
import { listVms } from '@/lib/gcp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAdminIdentity(request);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });

  try {
    const vms = await listVms();
    return NextResponse.json({ vms });
  } catch (error) {
    return NextResponse.json(
      { vms: [], error: error instanceof Error ? error.message : 'Nieznany błąd Compute Engine API.' },
      { status: 503 },
    );
  }
}
