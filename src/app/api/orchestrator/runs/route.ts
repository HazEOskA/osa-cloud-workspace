import { adminRoute } from '@/lib/orchestrator/api';
import { orchestrator } from '@/lib/orchestrator/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return adminRoute(request, async () => ({ runs: await orchestrator().list() }));
}

export async function POST(request: Request) {
  return adminRoute(request, async (actor) => orchestrator().create(await request.json(), actor), 201);
}
