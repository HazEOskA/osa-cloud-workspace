import { adminRoute } from '@/lib/orchestrator/api';
import { emulatorUrl, orchestrator } from '@/lib/orchestrator/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(request: Request) {
  return adminRoute(request, async () => {
    const { providers, store } = orchestrator();
    const clouds = await Promise.all(Object.values(providers).map(async (provider) => {
      const status = await provider.status();
      if (status.state !== 'CONNECTED') return { status, services: [], vms: [], errors: [] };
      const [services, vms] = await Promise.all([provider.listServices(), provider.listVms()]);
      return { status, services: services.items, vms: vms.items, errors: [...services.errors, ...vms.errors] };
    }));
    return { mode: emulatorUrl() ? 'EMULATOR' : 'LIVE', store: store.kind, readAt: Date.now(), clouds };
  });
}
