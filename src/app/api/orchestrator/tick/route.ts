import { schedulerRoute } from '@/lib/orchestrator/api';
import { orchestrator } from '@/lib/orchestrator/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(request: Request) {
  return schedulerRoute(request, async () => ({ runs: await orchestrator().tickAll() }));
}
