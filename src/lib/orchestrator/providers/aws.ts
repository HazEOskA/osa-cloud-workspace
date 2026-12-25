import { ApplicationAutoScalingClient, DescribeScalableTargetsCommand, RegisterScalableTargetCommand } from '@aws-sdk/client-application-auto-scaling';
import { DescribeInstancesCommand, EC2Client, StartInstancesCommand, StopInstancesCommand, type Instance } from '@aws-sdk/client-ec2';
import {
  CreateExpressGatewayServiceCommand, DeleteExpressGatewayServiceCommand, DescribeExpressGatewayServiceCommand, DescribeServicesCommand,
  ECSClient, ListClustersCommand, ListServiceDeploymentsCommand, ListServicesCommand, UpdateExpressGatewayServiceCommand, UpdateServiceCommand,
  type ECSExpressGatewayService, type Service, type ServiceDeploymentBrief,
} from '@aws-sdk/client-ecs';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import type { AwsCredentialIdentity } from '@smithy/types';
import { lastSegment, list } from '../http.ts';
import {
  ProviderError, errorText,
  type CloudProvider, type Listing, type ProviderStatus, type ReadError, type ResourceRef,
  type ResourceStatus, type ServiceOperation, type ServiceState, type VmState,
} from '../types.ts';

type Env = Record<string, string | undefined>;
type Options = { env: Env; credentials?: AwsCredentialIdentity | (() => Promise<AwsCredentialIdentity>); endpoint?: string };

const RUNTIME = 'ECS Express';
const FAILED_DEPLOYMENT = new Set(['STOPPED', 'ROLLBACK_FAILED', 'ROLLBACK_SUCCESSFUL']);
const time = (value?: Date): number => value?.getTime() ?? 0;

export function mapExpress(input: {
  express: ECSExpressGatewayService; service: Service; deployments: ServiceDeploymentBrief[]; ref: ResourceRef; token?: string | null;
}): ServiceState {
  const { express, service, deployments, ref, token } = input;
  const configs = [...(express.activeConfigurations ?? [])].sort((a, b) => time(b.createdAt) - time(a.createdAt));
  const config = configs[0];
  const latest = [...deployments].sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
  // Z tokenem oceniamy wyłącznie własne wdrożenie, nie wynik poprzedniego.
  const deployment = token ? deployments.find((item) => item.targetServiceRevisionArn === token) : latest;
  const failed = FAILED_DEPLOYMENT.has(deployment?.status ?? '');
  const desired = service.desiredCount ?? 0;
  const running = service.runningCount ?? 0;
  const deployed = token ? deployment?.status === 'SUCCESSFUL' : !deployment || deployment.status === 'SUCCESSFUL';
  const settled = deployed && express.status?.statusCode === 'ACTIVE' && configs.length === 1
    && (desired === 0 ? running === 0 : running >= desired);

  let status: ResourceStatus = 'PENDING';
  if (failed) status = 'FAILED';
  else if (settled) status = desired === 0 ? 'STOPPED' : 'RUNNING';
  const endpoint = config?.ingressPaths?.[0]?.endpoint ?? null;

  return {
    ...ref, kind: 'service', runtime: RUNTIME, status, settled,
    failure: failed ? `ECS: wdrożenie ${deployment?.status}${deployment?.statusReason ? `: ${deployment.statusReason}` : ''}` : null,
    image: config?.primaryContainer?.image ?? null,
    port: config?.primaryContainer?.containerPort ?? null,
    min: config?.scalingTarget?.minTaskCount ?? null,
    max: config?.scalingTarget?.maxTaskCount ?? null,
    url: endpoint ? (/^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`) : null,
    revision: config?.serviceRevisionArn ? lastSegment(config.serviceRevisionArn) : null,
    createdByRun: express.tags?.find((tag) => tag.key === 'osa-run')?.value ?? null,
    readOnlyReason: null,
  };
}

const VM_STATUS: Record<string, ResourceStatus> = { running: 'RUNNING', stopped: 'STOPPED', pending: 'PENDING', stopping: 'PENDING', 'shutting-down': 'PENDING' };

function mapVm(raw: Instance, region: string): VmState {
  return {
    kind: 'vm', provider: 'aws', region, scope: null, name: raw.InstanceId ?? 'UNKNOWN',
    displayName: raw.Tags?.find((tag) => tag.Key === 'Name')?.Value || raw.InstanceId || 'UNKNOWN',
    status: VM_STATUS[raw.State?.Name ?? ''] ?? 'UNKNOWN', machineType: raw.InstanceType ?? 'UNKNOWN',
    internalIp: raw.PrivateIpAddress ?? null, externalIp: raw.PublicIpAddress ?? null,
  };
}

const isMissing = (error: unknown): boolean => error instanceof Error
  && ['ResourceNotFoundException', 'ServiceNotFoundException', 'ClusterNotFoundException'].includes(error.name);

/** Błędy SDK mają różne kształty; reszta systemu zna tylko ProviderError. */
function wrap(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const raw = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = raw.$metadata?.httpStatusCode ?? null;
  const retryable = status === null ? /Timeout|Network|ECONN|ENOTFOUND|fetch/i.test(`${raw.name} ${errorText(error)}`)
    : status >= 500 || status === 429 || /Throttl|ServiceNotActive|UpdateInProgress/i.test(raw.name ?? '');
  return new ProviderError(`${raw.name ?? 'AWS'}: ${errorText(error)}`, { status, retryable });
}

export class AwsProvider implements CloudProvider {
  readonly id = 'aws' as const;
  private readonly env: Env;
  private readonly options: Options;
  private readonly regions: string[];
  private readonly cluster: string;
  private identity: Promise<{ account: string; partition: string }> | null = null;
  private readonly clients = new Map<string, { ecs: ECSClient; ec2: EC2Client; scaling: ApplicationAutoScalingClient }>();

  constructor(options: Options) {
    this.options = options;
    this.env = options.env;
    this.regions = list(options.env.AWS_REGIONS);
    this.cluster = options.env.AWS_ECS_CLUSTER?.trim() || 'default';
  }

  private config(region: string) {
    return {
      region, maxAttempts: 2,
      requestHandler: { requestTimeout: 20_000, connectionTimeout: 5_000 },
      ...(this.options.credentials ? { credentials: this.options.credentials } : {}),
      ...(this.options.endpoint ? { endpoint: this.options.endpoint } : {}),
    };
  }

  private client(region: string) {
    let entry = this.clients.get(region);
    if (!entry) {
      const config = this.config(region);
      entry = { ecs: new ECSClient(config), ec2: new EC2Client(config), scaling: new ApplicationAutoScalingClient(config) };
      this.clients.set(region, entry);
    }
    return entry;
  }

  private caller() {
    this.identity ??= new STSClient(this.config(this.regions[0])).send(new GetCallerIdentityCommand({})).then((result) => {
      if (!result.Account || !result.Arn) throw new ProviderError('AWS STS nie zwrócił konta.');
      return { account: result.Account, partition: result.Arn.split(':')[1] };
    }).catch((error) => { this.identity = null; throw error; });
    return this.identity;
  }

  private async arn(ref: ResourceRef): Promise<string> {
    const { account, partition } = await this.caller();
    return `arn:${partition}:ecs:${ref.region}:${account}:service/${ref.scope}/${ref.name}`;
  }

  async status(): Promise<ProviderStatus> {
    const base = {
      provider: this.id, runtime: RUNTIME, regions: this.regions,
      missing: this.regions.length ? [] : ['AWS_REGIONS'],
      missingForDeploy: ['AWS_ECS_EXECUTION_ROLE_ARN', 'AWS_ECS_INFRASTRUCTURE_ROLE_ARN'].filter((key) => !this.env[key]?.trim()),
    };
    if (base.missing.length) return { ...base, state: 'NOT_CONFIGURED', account: null, error: null };
    try {
      return { ...base, state: 'CONNECTED', account: (await this.caller()).account, error: null };
    } catch (error) {
      return { ...base, state: 'ERROR', account: null, error: wrap(error).message };
    }
  }

  resolve(ref: ResourceRef, kind: 'service' | 'vm'): ResourceRef {
    if (!this.regions.includes(ref.region)) throw new ProviderError(`AWS: region ${ref.region} nie jest w AWS_REGIONS.`);
    if (kind === 'vm') {
      if (!/^i-[a-f0-9]{8,17}$/.test(ref.name)) throw new ProviderError('AWS: podaj instance id (i-…).');
      return { ...ref, scope: null };
    }
    return { ...ref, scope: ref.scope ?? this.cluster };
  }

  async listServices(): Promise<Listing<ServiceState>> {
    const errors: ReadError[] = [];
    const groups = await Promise.all(this.regions.map(async (region) => {
      const { ecs } = this.client(region);
      const items: ServiceState[] = [];
      try {
        const clusters: string[] = [];
        let page: string | undefined;
        do {
          const result = await ecs.send(new ListClustersCommand({ nextToken: page }));
          clusters.push(...(result.clusterArns ?? []));
          page = result.nextToken;
        } while (page);

        for (const cluster of clusters) {
          const arns: string[] = [];
          do {
            const result = await ecs.send(new ListServicesCommand({ cluster, nextToken: page, maxResults: 100 }));
            arns.push(...(result.serviceArns ?? []));
            page = result.nextToken;
          } while (page);
          for (let index = 0; index < arns.length; index += 10) { // limit DescribeServices
            const result = await ecs.send(new DescribeServicesCommand({ cluster, services: arns.slice(index, index + 10) }));
            for (const failure of result.failures ?? []) errors.push({ source: 'ecs', scope: region, message: `${failure.arn}: ${failure.reason}` });
            items.push(...await Promise.all((result.services ?? []).map(async (service): Promise<ServiceState> => {
              const ref: ResourceRef = { provider: 'aws', region, scope: lastSegment(cluster), name: service.serviceName ?? 'UNKNOWN' };
              if (service.resourceManagementType === 'ECS') {
                const state = await this.getService(ref);
                if (state) return state;
              }
              const desired = service.desiredCount ?? 0;
              const running = service.runningCount ?? 0;
              return {
                ...ref, kind: 'service', runtime: 'ECS', settled: desired === running,
                status: desired !== running ? 'PENDING' : desired === 0 ? 'STOPPED' : 'RUNNING',
                failure: null, image: null, port: null, min: null, max: null, url: null,
                revision: lastSegment(service.taskDefinition), createdByRun: null,
                readOnlyReason: 'Zwykła usługa ECS. Orkiestrator zmienia tylko ECS Express.',
              };
            })));
          }
        }
      } catch (error) {
        errors.push({ source: 'ecs', scope: region, message: wrap(error).message });
      }
      return items;
    }));
    return { items: groups.flat(), errors };
  }

  async listVms(): Promise<Listing<VmState>> {
    const errors: ReadError[] = [];
    const groups = await Promise.all(this.regions.map(async (region) => {
      const items: VmState[] = [];
      try {
        let page: string | undefined;
        do {
          const result = await this.client(region).ec2.send(new DescribeInstancesCommand({ NextToken: page }));
          for (const reservation of result.Reservations ?? []) {
            for (const vm of reservation.Instances ?? []) if (vm.State?.Name !== 'terminated') items.push(mapVm(vm, region));
          }
          page = result.NextToken;
        } while (page);
      } catch (error) {
        errors.push({ source: 'ec2', scope: region, message: wrap(error).message });
      }
      return items;
    }));
    return { items: groups.flat(), errors };
  }

  private async express(ref: ResourceRef): Promise<ECSExpressGatewayService | null> {
    try {
      const result = await this.client(ref.region).ecs.send(new DescribeExpressGatewayServiceCommand({ serviceArn: await this.arn(ref), include: ['TAGS'] }));
      // Usunięte usługi ECS są jeszcze przez jakiś czas widoczne jako INACTIVE.
      return !result.service || result.service.status?.statusCode === 'INACTIVE' ? null : result.service;
    } catch (error) {
      if (isMissing(error)) return null;
      throw wrap(error);
    }
  }

  async getService(ref: ResourceRef, token?: string | null): Promise<ServiceState | null> {
    const express = await this.express(ref);
    if (!express) return null;
    const { ecs } = this.client(ref.region);
    try {
      const [described, deployments] = await Promise.all([
        ecs.send(new DescribeServicesCommand({ cluster: ref.scope!, services: [ref.name] })),
        ecs.send(new ListServiceDeploymentsCommand({ cluster: ref.scope!, service: ref.name })),
      ]);
      const service = described.services?.[0];
      if (!service) throw new ProviderError(`ECS nie zwrócił liczników usługi ${ref.name}.`, { retryable: true });
      return mapExpress({ express, service, deployments: deployments.serviceDeployments ?? [], ref, token });
    } catch (error) {
      throw wrap(error);
    }
  }

  async getVm(ref: ResourceRef): Promise<VmState | null> {
    try {
      const result = await this.client(ref.region).ec2.send(new DescribeInstancesCommand({ InstanceIds: [ref.name] }));
      const vm = result.Reservations?.[0]?.Instances?.[0];
      return vm && vm.State?.Name !== 'terminated' ? mapVm(vm, ref.region) : null;
    } catch (error) {
      if (error instanceof Error && error.name === 'InvalidInstanceID.NotFound') return null;
      throw wrap(error);
    }
  }

  async setVmPower(ref: ResourceRef, power: 'start' | 'stop'): Promise<void> {
    const { ec2 } = this.client(ref.region);
    try {
      if (power === 'start') await ec2.send(new StartInstancesCommand({ InstanceIds: [ref.name] }));
      else await ec2.send(new StopInstancesCommand({ InstanceIds: [ref.name] }));
    } catch (error) { throw wrap(error); }
  }

  /** Bez wstrzymania autoskalowania ECS mógłby podnieść usługę zatrzymaną przez desiredCount=0. */
  private async suspendScaling(ref: ResourceRef, suspended: boolean): Promise<void> {
    const { scaling } = this.client(ref.region);
    const target = { ServiceNamespace: 'ecs', ScalableDimension: 'ecs:service:DesiredCount' } as const;
    const id = `service/${ref.scope}/${ref.name}`;
    const found = await scaling.send(new DescribeScalableTargetsCommand({ ...target, ResourceIds: [id] }));
    if (!found.ScalableTargets?.length) return;
    await scaling.send(new RegisterScalableTargetCommand({
      ...target, ResourceId: id,
      SuspendedState: { DynamicScalingInSuspended: suspended, DynamicScalingOutSuspended: suspended, ScheduledScalingSuspended: suspended },
    }));
  }

  async applyService(ref: ResourceRef, operation: ServiceOperation): Promise<string | null> {
    try { return await this.apply(ref, operation); } catch (error) { throw wrap(error); }
  }

  private async apply(ref: ResourceRef, operation: ServiceOperation): Promise<string | null> {
    const { ecs } = this.client(ref.region);
    const serviceArn = await this.arn(ref);
    if (operation.type === 'delete') {
      try { await ecs.send(new DeleteExpressGatewayServiceCommand({ serviceArn })); }
      catch (error) { if (!isMissing(error)) throw error; }
      return null;
    }

    const express = await this.express(ref);
    if (operation.type === 'stop') {
      await this.suspendScaling(ref, true);
      await ecs.send(new UpdateServiceCommand({ cluster: ref.scope!, service: ref.name, desiredCount: 0 }));
      return null;
    }
    const config = [...(express?.activeConfigurations ?? [])].sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
    if (operation.type === 'start') {
      await ecs.send(new UpdateServiceCommand({ cluster: ref.scope!, service: ref.name, desiredCount: Math.max(1, config?.scalingTarget?.minTaskCount ?? 1) }));
      await this.suspendScaling(ref, false);
      return null;
    }

    const scalingTarget = { ...config?.scalingTarget, minTaskCount: operation.min, maxTaskCount: operation.max };
    if (operation.type === 'scale') {
      await ecs.send(new UpdateExpressGatewayServiceCommand({ serviceArn, scalingTarget }));
      return null;
    }
    if (express) {
      const result = await ecs.send(new UpdateExpressGatewayServiceCommand({
        serviceArn, scalingTarget,
        primaryContainer: { ...config?.primaryContainer, image: operation.image, containerPort: operation.port },
      }));
      return result.service?.targetConfiguration?.serviceRevisionArn ?? null;
    }

    const executionRoleArn = this.env.AWS_ECS_EXECUTION_ROLE_ARN?.trim();
    const infrastructureRoleArn = this.env.AWS_ECS_INFRASTRUCTURE_ROLE_ARN?.trim();
    if (!executionRoleArn || !infrastructureRoleArn) throw new ProviderError('AWS: brak AWS_ECS_EXECUTION_ROLE_ARN lub AWS_ECS_INFRASTRUCTURE_ROLE_ARN.');
    // O publiczności usługi Express decydują podsieci, nie flaga API.
    const subnets = list(operation.public ? this.env.AWS_PUBLIC_SUBNET_IDS : this.env.AWS_PRIVATE_SUBNET_IDS);
    if (!operation.public && !subnets.length) throw new ProviderError('AWS: usługa prywatna wymaga AWS_PRIVATE_SUBNET_IDS. Bez nich ECS użyłby domyślnego VPC.');
    const result = await ecs.send(new CreateExpressGatewayServiceCommand({
      serviceName: ref.name, cluster: ref.scope!, executionRoleArn, infrastructureRoleArn, scalingTarget,
      primaryContainer: { image: operation.image, containerPort: operation.port },
      // Domyślne /ping z API odrzuciłoby każdą aplikację bez takiej trasy.
      healthCheckPath: this.env.AWS_ECS_HEALTH_CHECK_PATH?.trim() || '/',
      ...(subnets.length ? { networkConfiguration: { subnets } } : {}),
      tags: [{ key: 'managed-by', value: 'osa-orchestrator' }, { key: 'osa-run', value: operation.runId }],
    }));
    return result.service?.activeConfigurations?.[0]?.serviceRevisionArn ?? null;
  }
}
