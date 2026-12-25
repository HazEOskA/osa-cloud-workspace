export const PROVIDER_IDS = ['gcp', 'aws', 'azure'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** `scope` = Azure resource group albo klaster ECS. Dla GCP zawsze null. */
export type ResourceRef = {
  provider: ProviderId;
  region: string;
  name: string;
  scope: string | null;
};

export type ResourceStatus = 'RUNNING' | 'STOPPED' | 'PENDING' | 'FAILED' | 'UNKNOWN';

export type ServiceState = ResourceRef & {
  kind: 'service';
  runtime: string;
  status: ResourceStatus;
  /** true = provider zakończył ostatnią zmianę i potwierdził gotowość. */
  settled: boolean;
  failure: string | null;
  image: string | null;
  port: number | null;
  min: number | null;
  max: number | null;
  url: string | null;
  revision: string | null;
  /** Id runu, który utworzył usługę (label/tag osa-run). */
  createdByRun: string | null;
  /** Powód, dla którego orkiestrator nie może zmieniać zasobu; null = może. */
  readOnlyReason: string | null;
};

export type VmState = ResourceRef & {
  kind: 'vm';
  status: ResourceStatus;
  machineType: string;
  displayName: string;
  internalIp: string | null;
  externalIp: string | null;
};

export type ServiceOperation =
  | { type: 'deploy'; image: string; port: number; min: number; max: number; public: boolean; runId: string }
  | { type: 'scale'; min: number; max: number }
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'delete' };

export type ProviderStatus = {
  provider: ProviderId;
  /** CONNECTED tylko po udanym wywołaniu API; NOT_CONFIGURED gdy brak zmiennych. */
  state: 'CONNECTED' | 'NOT_CONFIGURED' | 'ERROR';
  account: string | null;
  runtime: string;
  regions: string[];
  /** Zmienne wymagane do odczytu. */
  missing: string[];
  /** Zmienne wymagane dodatkowo do utworzenia nowej usługi. */
  missingForDeploy: string[];
  error: string | null;
};

export type ReadError = { source: string; scope: string; message: string };
export type Listing<T> = { items: T[]; errors: ReadError[] };

export interface CloudProvider {
  readonly id: ProviderId;
  status(): Promise<ProviderStatus>;
  /** Rzuca ProviderError, gdy ref wskazuje poza skonfigurowany zakres. Zwraca pełny ref. */
  resolve(ref: ResourceRef, kind: 'service' | 'vm'): ResourceRef;
  listServices(): Promise<Listing<ServiceState>>;
  listVms(): Promise<Listing<VmState>>;
  /** null wyłącznie wtedy, gdy provider potwierdził, że zasób nie istnieje. */
  getService(ref: ResourceRef, token?: string | null): Promise<ServiceState | null>;
  getVm(ref: ResourceRef): Promise<VmState | null>;
  /** Zleca zmianę. Zwraca token wdrożenia, jeśli provider go nadaje. */
  applyService(ref: ResourceRef, operation: ServiceOperation): Promise<string | null>;
  setVmPower(ref: ResourceRef, power: 'start' | 'stop'): Promise<void>;
}

export type ProviderRegistry = Record<ProviderId, CloudProvider>;

export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  constructor(message: string, options: { retryable?: boolean; status?: number | null } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.retryable = options.retryable ?? false;
    this.status = options.status ?? null;
  }
}

export function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.slice(0, 600);
}
