import { requestJson, type JsonObject } from '../http.ts';
import {
  ProviderError, errorText,
  type CloudProvider, type Listing, type ProviderStatus, type ReadError, type ResourceRef,
  type ResourceStatus, type ServiceOperation, type ServiceState, type VmState,
} from '../types.ts';

type Env = Record<string, string | undefined>;
type Options = { env: Env; token: () => Promise<string>; baseUrl?: string };

const RUNTIME = 'Container Apps';
// Wersje z oficjalnych pakietów @azure/arm-appcontainers 4.0.0 i @azure/arm-compute 25.3.1.
const APPS_API = '2026-07-01';
const COMPUTE_API = '2026-04-01';

const location = (value: unknown): string => String(value ?? 'unknown').toLowerCase().replace(/\s+/g, '');
const group = (id: unknown): string => /\/resourceGroups\/([^/]+)/i.exec(String(id ?? ''))?.[1]?.toLowerCase() ?? 'unknown';

export function mapContainerApp(raw: JsonObject): ServiceState {
  const props: JsonObject = raw.properties ?? {};
  const containers: JsonObject[] = props.template?.containers ?? [];
  const provisioning = props.provisioningState;
  const ready = Boolean(props.latestRevisionName) && props.latestRevisionName === props.latestReadyRevisionName;
  const failed = provisioning === 'Failed' || provisioning === 'Canceled';
  const stopped = props.runningStatus === 'Stopped';
  const settled = provisioning === 'Succeeded' && (stopped || (ready && props.runningStatus !== 'Progressing'));

  let status: ResourceStatus = 'PENDING';
  if (failed) status = 'FAILED';
  else if (settled) status = stopped ? 'STOPPED' : 'RUNNING';

  return {
    kind: 'service', provider: 'azure', runtime: RUNTIME,
    region: location(raw.location), scope: group(raw.id), name: raw.name,
    status, settled,
    failure: failed ? `Container Apps: provisioningState=${provisioning}` : null,
    image: containers[0]?.image ?? null,
    port: props.configuration?.ingress?.targetPort ?? null,
    min: props.template?.scale?.minReplicas ?? 0,
    max: props.template?.scale?.maxReplicas ?? 10,
    url: props.configuration?.ingress?.fqdn ? `https://${props.configuration.ingress.fqdn}` : null,
    revision: props.latestReadyRevisionName || null,
    createdByRun: raw.tags?.['osa-run'] ?? null,
    readOnlyReason: containers.length > 1 ? 'Aplikacja ma sidecary.'
      : props.configuration?.activeRevisionsMode && props.configuration.activeRevisionsMode !== 'Single' ? 'Tryb wielu rewizji.' : null,
  };
}

function power(raw: JsonObject): ResourceStatus {
  const code = (raw.properties?.instanceView?.statuses ?? []).map((item: JsonObject) => String(item.code)).find((item: string) => item.startsWith('PowerState/'));
  switch (code) {
    case 'PowerState/running': return 'RUNNING';
    case 'PowerState/deallocated': return 'STOPPED';
    // "stopped" bez dealokacji nadal nalicza koszt maszyny, więc nie raportujemy go jako STOPPED.
    case 'PowerState/stopped': case 'PowerState/starting': case 'PowerState/stopping': case 'PowerState/deallocating': return 'PENDING';
    default: return 'UNKNOWN';
  }
}

function mapVm(raw: JsonObject, status = power(raw)): VmState {
  return {
    kind: 'vm', provider: 'azure', region: location(raw.location), scope: group(raw.id), name: raw.name, displayName: raw.name,
    status, machineType: raw.properties?.hardwareProfile?.vmSize ?? 'UNKNOWN',
    // Adresy IP są na kartach sieciowych, których nie odczytujemy.
    internalIp: null, externalIp: null,
  };
}

export class AzureProvider implements CloudProvider {
  readonly id = 'azure' as const;
  private readonly env: Env;
  private readonly token: () => Promise<string>;
  private readonly base: string;
  private readonly subscription: string;
  private readonly group: string;

  constructor(options: Options) {
    this.env = options.env;
    this.token = options.token;
    this.base = options.baseUrl ?? 'https://management.azure.com';
    this.subscription = options.env.AZURE_SUBSCRIPTION_ID?.trim() ?? '';
    this.group = options.env.AZURE_RESOURCE_GROUP?.trim().toLowerCase() ?? '';
  }

  private missing(): string[] {
    return [...(this.subscription ? [] : ['AZURE_SUBSCRIPTION_ID']), ...(this.group ? [] : ['AZURE_RESOURCE_GROUP'])];
  }

  private async call(url: string, extra: { method?: string; body?: unknown; allow?: number[] } = {}) {
    if (this.missing().length) throw new ProviderError(`Azure: brak ${this.missing().join(', ')}.`);
    return requestJson({ url, token: await this.token(), ...extra });
  }

  private root(): string { return `${this.base}/subscriptions/${encodeURIComponent(this.subscription)}`; }

  private app(ref: ResourceRef, action = ''): string {
    return `${this.root()}/resourceGroups/${encodeURIComponent(ref.scope!)}/providers/Microsoft.App/containerApps/${encodeURIComponent(ref.name)}${action}?api-version=${APPS_API}`;
  }

  private vm(ref: ResourceRef, action = '', query = ''): string {
    return `${this.root()}/resourceGroups/${encodeURIComponent(ref.scope!)}/providers/Microsoft.Compute/virtualMachines/${encodeURIComponent(ref.name)}${action}?api-version=${COMPUTE_API}${query}`;
  }

  async status(): Promise<ProviderStatus> {
    const base = {
      provider: this.id, runtime: RUNTIME, regions: this.env.AZURE_LOCATION?.trim() ? [location(this.env.AZURE_LOCATION)] : [],
      missing: this.missing(),
      missingForDeploy: ['AZURE_CONTAINERAPPS_ENVIRONMENT_ID', 'AZURE_LOCATION'].filter((key) => !this.env[key]?.trim()),
    };
    if (base.missing.length) return { ...base, state: 'NOT_CONFIGURED', account: null, error: null };
    try {
      await this.call(`${this.root()}/resourceGroups/${encodeURIComponent(this.group)}/providers/Microsoft.App/containerApps?api-version=${APPS_API}`);
      return { ...base, state: 'CONNECTED', account: this.subscription, error: null };
    } catch (error) {
      return { ...base, state: 'ERROR', account: null, error: errorText(error) };
    }
  }

  resolve(ref: ResourceRef): ResourceRef {
    if (this.missing().length) throw new ProviderError(`Azure: brak ${this.missing().join(', ')}.`);
    const scope = ref.scope?.toLowerCase() ?? this.group;
    if (scope !== this.group) throw new ProviderError(`Azure: zmiany dozwolone tylko w grupie ${this.group}.`);
    return { ...ref, region: location(ref.region), scope };
  }

  private async pages(url: string): Promise<JsonObject[]> {
    const items: JsonObject[] = [];
    let next: string | null = url;
    while (next) {
      // nextLink pochodzi z odpowiedzi, a my dołączamy token: nie wysyłaj go poza host ARM.
      if (new URL(next).origin !== new URL(this.base).origin) throw new ProviderError('Azure: nextLink wskazuje poza ARM.');
      const data: JsonObject = (await this.call(next)).data as JsonObject;
      items.push(...(data?.value ?? []));
      next = data?.nextLink || null;
    }
    return items;
  }

  async listServices(): Promise<Listing<ServiceState>> {
    try {
      const raw = await this.pages(`${this.root()}/providers/Microsoft.App/containerApps?api-version=${APPS_API}`);
      return {
        items: raw.map(mapContainerApp).map((item) => item.scope === this.group ? item : { ...item, readOnlyReason: item.readOnlyReason ?? 'Poza AZURE_RESOURCE_GROUP.' }),
        errors: [],
      };
    } catch (error) {
      return { items: [], errors: [{ source: 'container-apps', scope: 'subscription', message: errorText(error) }] };
    }
  }

  async listVms(): Promise<Listing<VmState>> {
    const url = `${this.root()}/providers/Microsoft.Compute/virtualMachines?api-version=${COMPUTE_API}`;
    let raw: JsonObject[];
    try {
      raw = await this.pages(url);
    } catch (error) {
      return { items: [], errors: [{ source: 'virtual-machines', scope: 'subscription', message: errorText(error) }] };
    }
    const errors: ReadError[] = [];
    const states = new Map<string, ResourceStatus>();
    try {
      // Lista podstawowa nie zawiera stanu zasilania; statusOnly zwraca go osobno.
      for (const item of await this.pages(`${url}&statusOnly=true`)) states.set(String(item.id).toLowerCase(), power(item));
    } catch (error) {
      errors.push({ source: 'virtual-machines', scope: 'power-state', message: errorText(error) });
    }
    return { items: raw.map((item) => mapVm(item, states.get(String(item.id).toLowerCase()) ?? 'UNKNOWN')), errors };
  }

  private async raw(ref: ResourceRef, url: string): Promise<JsonObject | null> {
    const result = await this.call(url, { allow: [404] });
    const data = result.data as JsonObject;
    if (result.status === 404) {
      // 404 znaczy też "nie ma grupy zasobów". Tylko ResourceNotFound dowodzi braku zasobu.
      if (data?.error?.code === 'ResourceNotFound') return null;
      throw new ProviderError(`Azure 404: ${data?.error?.message ?? data?.error?.code ?? 'brak szczegółów'}`, { status: 404 });
    }
    if (location(data.location) !== ref.region) throw new ProviderError(`Azure: ${ref.name} jest w regionie ${location(data.location)}, nie ${ref.region}.`);
    return data;
  }

  async getService(ref: ResourceRef): Promise<ServiceState | null> {
    const raw = await this.raw(ref, this.app(ref));
    return raw ? mapContainerApp(raw) : null;
  }

  async getVm(ref: ResourceRef): Promise<VmState | null> {
    const raw = await this.raw(ref, this.vm(ref, '', '&$expand=instanceView'));
    return raw ? mapVm(raw) : null;
  }

  async setVmPower(ref: ResourceRef, action: 'start' | 'stop'): Promise<void> {
    await this.call(this.vm(ref, action === 'start' ? '/start' : '/deallocate'), { method: 'POST' });
  }

  async applyService(ref: ResourceRef, operation: ServiceOperation): Promise<string | null> {
    if (operation.type === 'delete') {
      await this.call(this.app(ref), { method: 'DELETE', allow: [404] });
      return null;
    }
    if (operation.type === 'start' || operation.type === 'stop') {
      await this.call(this.app(ref, `/${operation.type}`), { method: 'POST' });
      return null;
    }

    const raw = await this.raw(ref, this.app(ref));
    const scale = { minReplicas: operation.min, maxReplicas: operation.max };
    if (!raw) {
      if (operation.type !== 'deploy') throw new ProviderError(`Azure: aplikacja ${ref.name} nie istnieje.`);
      const environmentId = this.env.AZURE_CONTAINERAPPS_ENVIRONMENT_ID?.trim();
      if (!environmentId) throw new ProviderError('Azure: brak AZURE_CONTAINERAPPS_ENVIRONMENT_ID.');
      await this.call(this.app(ref), {
        method: 'PUT',
        body: {
          location: ref.region,
          tags: { 'managed-by': 'osa-orchestrator', 'osa-run': operation.runId },
          properties: {
            environmentId,
            configuration: { activeRevisionsMode: 'Single', ingress: { external: operation.public, targetPort: operation.port, transport: 'auto' } },
            template: { containers: [{ name: ref.name, image: operation.image, resources: { cpu: 0.5, memory: '1Gi' } }], scale },
          },
        },
      });
      return null;
    }

    // PATCH to JSON merge patch: tablica containers jest podmieniana w całości, więc wysyłamy pełny kontener.
    const template: JsonObject = {
      // Zmiana szablonu tworzy rewizję; stary sufiks kolidowałby z istniejącą.
      revisionSuffix: `osa-${Date.now().toString(36)}`,
      scale: { ...raw.properties?.template?.scale, ...scale },
    };
    const properties: JsonObject = { template };
    if (operation.type === 'deploy') {
      const container = structuredClone(raw.properties?.template?.containers?.[0] ?? { name: ref.name });
      if (container.resources) delete container.resources.ephemeralStorage; // pole tylko do odczytu
      template.containers = [{ ...container, image: operation.image }];
      if (raw.properties?.configuration?.ingress && raw.properties.configuration.ingress.targetPort !== operation.port) {
        properties.configuration = { ingress: { ...raw.properties.configuration.ingress, targetPort: operation.port } };
        delete properties.configuration.ingress.fqdn;
      }
    }
    await this.call(this.app(ref), { method: 'PATCH', body: { location: raw.location, properties } });
    return null;
  }
}

