import { adminRoute } from '@/lib/orchestrator/api';
import { orchestrator } from '@/lib/orchestrator/runtime';
import { SpecError } from '@/lib/orchestrator/spec';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  return adminRoute(request, async () => orchestrator().get((await context.params).id));
}

export async function POST(request: Request, context: Context) {
  return adminRoute(request, async (actor) => {
    const { id } = await context.params;
    const body = await request.json() as { command?: string; stepId?: string } | null;
    switch (body?.command) {
      case 'tick': return orchestrator().tick(id);
      case 'cancel': return orchestrator().cancel(id, actor);
      case 'approve': return orchestrator().approve(id, String(body.stepId ?? ''), actor);
      default: throw new SpecError('Dozwolone komendy: tick, cancel, approve.');
    }
  });
}
