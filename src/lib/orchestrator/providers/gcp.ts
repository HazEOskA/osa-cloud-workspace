import { lastSegment, list, requestJson, type JsonObject } from '../http.ts';
import {
  ProviderError, errorText,
  type CloudProvider, type Listing, type ProviderStatus, type ReadError, type ResourceRef,
  type ResourceStatus, type ServiceOperation, type ServiceState, type VmState,
} from '../types.ts';

type Env = Record<string, string | undefined>;
type Options = {
  env: Env;
  token: () => Promise<string>;
  projectId: () => Promise<string>;
  runUrl?: string;
  computeUrl?: string;
};

const RUNTIME = 'Cloud Run';

export function mapCloudRun(raw: JsonObject, region: string): ServiceState {
  const template: JsonObject = raw.template ?? {};
  const containers: JsonObject[] = template.containers ?? [];
  const main = containers.find((item) => item.ports?.length) ?? containers[0];
  const service: JsonObject = raw.scaling ?? {};
  const revision: JsonObject = template.scaling ?? {};
  const manual = service.scalingMode === 'MANUAL' ? service.manualInstanceCount ?? 0 : null;
  const condition = raw.terminalCondition?.state;
  const current = !raw.reconciling && (!raw.generation || raw.generation === raw.observedGeneration);
  const failed = current && condition === 'CONDITION_FAILED';
  const settled = current && condition === 'CONDITION_SUCCEEDED';
  const pinned = (raw.traffic ?? []).some((item: JsonObject) => item.type === 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' && item.percent);
  const caps = [service.maxInstanceCount, revision.maxInstanceCount].filter((value) => typeof value === 'number' && value > 0);

  let status: ResourceStatus = 'PENDING';
  if (failed) status = 'FAILED';
  else if (settled) status = manual === 0 ? 'STOPPED' : 'RUNNING';
  else if (current) status = 'UNKNOWN';

  return {
    kind: 'service', provider: 'gcp', runtime: RUNTIME, region, scope: null,
    name: lastSegment(raw.name),
    status, settled,
    failure: failed ? raw.terminalCondition?.message ?? 'Cloud Run: CONDITION_FAILED' : null,
    image: main?.image ?? null,
    port: main?.ports?.[0]?.containerPort ?? 8080,
    min: manual || Math.max(service.minInstanceCount ?? 0, revision.minInstanceCount ?? 0),
    max: manual || (caps.length ? Math.min(...caps) : 100),
    url: raw.uri ?? null,
    revision: raw.latestReadyRevision ? lastSegment(raw.latestReadyRevision) : null,
    createdByRun: raw.labels?.['osa-run'] ?? null,
    readOnlyReason: containers.length > 1 ? 'Usługa ma sidecary.'
      : pinned ? 'Ruch jest przypięty do rewizji.' : null,
  };
}

const VM_STATUS: Record<string, ResourceStatus> = {
  RUNNING: 'RUNNING', TERMINATED: 'STOPPED', STOPPED: 'STOPPED', SUSPENDED: 'STOPPED',
  PROVISIONING: 'PENDING', STAGING: 'PENDING', STOPPING: 'PENDING', SUSPENDING: 'PENDING', REPAIRING: 'PENDING',
};

function mapVm(raw: JsonObject): VmState {
  const nic = raw.networkInterfaces?.[0];
  return {
    kind: 'vm', provider: 'gcp', region: lastSegment(raw.zone), name: raw.name, scope: null,
    displayName: raw.name, status: VM_STATUS[raw.status] ?? 'UNKNOWN', machineType: lastSegment(raw.machineType),
    internalIp: nic?.networkIP ?? null, externalIp: nic?.accessConfigs?.[0]?.natIP ?? null,
  };
}

export class GcpProvider implements CloudProvider {
  readonly id = 'gcp' as const;
  private readonly options: Options;
  private readonly run: string;
  private readonly compute: string;
  private readonly regions: string[];

  constructor(options: Options) {
    this.options = options;
    this.run = options.runUrl ?? 'https://run.googleapis.com';
    this.compute = options.computeUrl ?? 'https://compute.googleapis.com';
    this.regions = list(options.env.GCP_REGIONS);
  }

  private async call(url: string, extra: { method?: string; body?: unknown; allow?: number[] } = {}) {
    return requestJson({ url, token: await this.options.token(), ...extra });
  }

  private async parent(region: string): Promise<string> {
    return `${this.run}/v2/projects/${encodeURIComponent(await this.options.projectId())}/locations/${encodeURIComponent(region)}/services`;
  }

  private async zone(zone: string): Promise<string> {
    return `${this.compute}/compute/v1/projects/${encodeURIComponent(await this.options.projectId())}/zones/${encodeURIComponent(zone)}/instances`;
  }

  async status(): Promise<ProviderStatus> {
    const base = {
      provider: this.id, runtime: RUNTIME, regions: this.regions,
      missing: this.regions.length ? [] : ['GCP_REGIONS'],
      missingForDeploy: this.options.env.GCP_WORKLOAD_SERVICE_ACCOUNT?.trim() ? [] : ['GCP_WORKLOAD_SERVICE_ACCOUNT'],
    };
    if (base.missing.length) return { ...base, state: 'NOT_CONFIGURED', account: null, error: null };
    try {
      const account = await this.options.projectId();
      await this.call(`${await this.parent(this.regions[0])}?pageSize=1`);
      return { ...base, state: 'CONNECTED', account, error: null };
    } catch (error) {
      return { ...base, state: 'ERROR', account: null, error: errorText(error) };
    }
  }

  resolve(ref: ResourceRef, kind: 'service' | 'vm'): ResourceRef {
    const region = kind === 'vm' ? ref.region.replace(/-[a-z]$/, '') : ref.region;
    if (!this.regions.includes(region)) throw new ProviderError(`GCP: region ${region} nie jest w GCP_REGIONS.`);
    if (ref.scope) throw new ProviderError('GCP: pole scope nie jest obsługiwane.');
    const self = this.options.env.K_SERVICE;
    if (kind === 'service' && self && ref.name === self) throw new ProviderError('Orkiestrator nie może zmieniać samego siebie.');
    return { ...ref, scope: null };
  }

  private async pages(url: string, pick: (data: JsonObject) => JsonObject[]): Promise<JsonObject[]> {
    const items: JsonObject[] = [];
    let page: string | undefined;
    do {
      const next = new URL(url);
      if (page) next.searchParams.set('pageToken', page);
      const data = (await this.call(next.toString())).data as JsonObject;
      items.push(...pick(data ?? {}));
      page = data?.nextPageToken || undefined;
    } while (page);
    return items;
  }

  async listServices(): Promise<Listing<ServiceState>> {
    const errors: ReadError[] = [];
    const groups = await Promise.all(this.regions.map(async (region) => {
      try {
        const raw = await this.pages(`${await this.parent(region)}?pageSize=100`, (data) => data.services ?? []);
        return raw.map((item) => mapCloudRun(item, region));
      } catch (error) {
        errors.push({ source: 'cloud-run', scope: region, message: errorText(error) });
        return [];
      }
    }));
    return { items: groups.flat(), errors };
  }

  async listVms(): Promise<Listing<VmState>> {
    try {
      const project = encodeURIComponent(await this.options.projectId());
      const warnings: ReadError[] = [];
      const raw = await this.pages(`${this.compute}/compute/v1/projects/${project}/aggregated/instances?returnPartialSuccess=true`, (data) => {
        for (const item of data.unreachables ?? []) warnings.push({ source: 'compute', scope: String(item), message: 'Lokalizacja nieosiągalna.' });
        return Object.values((data.items ?? {}) as Record<string, JsonObject>).flatMap((group) => group.instances ?? []);
      });
      return { items: raw.map(mapVm), errors: warnings };
    } catch (error) {
      return { items: [], errors: [{ source: 'compute', scope: 'global', message: errorText(error) }] };
    }
  }

  async getService(ref: ResourceRef): Promise<ServiceState | null> {
    const raw = await this.raw(ref);
    return raw ? mapCloudRun(raw, ref.region) : null;
  }

  private async raw(ref: ResourceRef): Promise<JsonObject | null> {
    const result = await this.call(`${await this.parent(ref.region)}/${encodeURIComponent(ref.name)}`, { allow: [404] });
    return result.status === 404 ? null : result.data as JsonObject;
  }

  async getVm(ref: ResourceRef): Promise<VmState | null> {
    const result = await this.call(`${await this.zone(ref.region)}/${encodeURIComponent(ref.name)}`, { allow: [404] });
    return result.status === 404 ? null : mapVm(result.data as JsonObject);
  }

  async setVmPower(ref: ResourceRef, power: 'start' | 'stop'): Promise<void> {
    await this.call(`${await this.zone(ref.region)}/${encodeURIComponent(ref.name)}/${power}`, { method: 'POST' });
  }

  async applyService(ref: ResourceRef, operation: ServiceOperation): Promise<string | null> {
    const parent = await this.parent(ref.region);
    const url = `${parent}/${encodeURIComponent(ref.name)}`;
    if (operation.type === 'delete') {
      await this.call(url, { method: 'DELETE', allow: [404] });
      return null;
    }

    const raw = await this.raw(ref);
    if (!raw) {
      if (operation.type !== 'deploy') throw new ProviderError(`GCP: usługa ${ref.name} nie istnieje.`);
      const serviceAccount = this.options.env.GCP_WORKLOAD_SERVICE_ACCOUNT?.trim();
      if (!serviceAccount) throw new ProviderError('GCP: brak GCP_WORKLOAD_SERVICE_ACCOUNT. Bez niego usługa dostałaby domyślne konto Compute.');
      await this.call(`${parent}?serviceId=${encodeURIComponent(ref.name)}`, {
        method: 'POST',
        body: {
          labels: { 'managed-by': 'osa-orchestrator', 'osa-run': operation.runId },
          ingress: 'INGRESS_TRAFFIC_ALL',
          invokerIamDisabled: operation.public,
          template: {
            serviceAccount,
            scaling: { minInstanceCount: operation.min, maxInstanceCount: operation.max },
            containers: [{ image: operation.image, ports: [{ containerPort: operation.port }] }],
          },
        },
      });
      return null;
    }

    // Odczyt-modyfikacja-zapis z etag: zmienne, sekrety i wolumeny zostają nietknięte.
    const template: JsonObject = structuredClone(raw.template ?? {});
    const scaling: JsonObject = { ...raw.scaling };
    delete template.revision;
    if (operation.type === 'stop') {
      scaling.scalingMode = 'MANUAL';
      scaling.manualInstanceCount = 0;
    } else {
      scaling.scalingMode = 'AUTOMATIC';
      delete scaling.manualInstanceCount;
    }
    if (operation.type === 'deploy' || operation.type === 'scale') {
      template.scaling = { ...template.scaling, minInstanceCount: operation.min, maxInstanceCount: operation.max };
      delete scaling.minInstanceCount;
      delete scaling.maxInstanceCount;
    }
    if (operation.type === 'deploy') {
      const container = template.containers?.[0] ?? {};
      template.containers = [{ ...container, image: operation.image, ports: [{ ...container.ports?.[0], containerPort: operation.port }] }];
    }
    const query = operation.type === 'deploy' ? '?updateMask=template,scaling&forceNewRevision=true' : '?updateMask=template,scaling';
    await this.call(`${url}${query}`, { method: 'PATCH', body: { name: raw.name, etag: raw.etag, template, scaling } });
    return null;
  }
}
