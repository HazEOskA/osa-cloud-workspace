// Stanowy emulator wycinka API GCP / AWS / Azure używanego przez orkiestrator.
// Służy do testów i lokalnego demo. NIE jest dowodem, że prawdziwe chmury zachowają się tak samo.
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const ACCOUNT = '123456789012';
const json = (res, status, data, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };

export function createEmulator({ delayMs = 0, seed = true } = {}) {
  const state = { run: new Map(), gce: new Map(), apps: new Map(), azvm: new Map(), express: new Map(), ec2: new Map(), gcs: new Map(), targets: new Map(), calls: [], fail: [], generation: 100 };
  const ready = (item) => Date.now() >= item.readyAt;
  const later = () => Date.now() + delayMs;
  // Obraz zawierający "broken" nigdy nie staje się gotowy, jak kontener padający przy starcie.
  const broken = (image) => /broken/.test(image ?? '');

  function runView(item) {
    const done = ready(item); const bad = broken(item.template.containers[0].image);
    const { readyAt, ...body } = item;
    return { ...body, reconciling: !done, observedGeneration: done ? item.generation : String(Number(item.generation) - 1), latestReadyRevision: `${item.name}/revisions/r${item.generation}`,
      terminalCondition: done ? { state: bad ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED', message: bad ? 'Container failed to start and listen on PORT' : undefined } : { state: 'CONDITION_RECONCILING' } };
  }
  function run(req, res, url, body) {
    const match = /^\/v2\/(projects\/[^/]+\/locations\/([^/]+)\/services)(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) return json(res, 404, { error: { message: 'no route' } });
    const [, parent, region, id] = match; const name = id && `${parent}/${id}`; const item = state.run.get(name);
    if (req.method === 'GET' && !id) return json(res, 200, { services: [...state.run.values()].filter((s) => s.name.startsWith(`${parent}/`)).map(runView) });
    if (req.method === 'POST') {
      const key = `${parent}/${url.searchParams.get('serviceId')}`;
      if (state.run.has(key)) return json(res, 409, { error: { message: 'already exists' } });
      state.run.set(key, { ...body, name: key, generation: '1', etag: 'e1', uri: `https://${url.searchParams.get('serviceId')}-emu.${region}.run.app`, readyAt: later() });
      return json(res, 200, { name: 'op' });
    }
    if (!item) return json(res, 404, { error: { message: 'not found' } });
    if (req.method === 'GET') return json(res, 200, runView(item));
    if (req.method === 'DELETE') { state.run.delete(name); return json(res, 200, { name: 'op' }); }
    if (body.etag !== item.etag) return json(res, 409, { error: { message: 'etag mismatch' } });
    const generation = String(Number(item.generation) + 1);
    for (const field of (url.searchParams.get('updateMask') ?? '').split(',')) item[field] = body[field];
    Object.assign(item, { generation, etag: `e${generation}`, readyAt: later() });
    return json(res, 200, { name: 'op' });
  }

  function gce(req, res, url) {
    if (url.pathname.includes('/aggregated/')) {
      const items = {}; for (const vm of state.gce.values()) (items[`zones/${vm.zone}`] ??= { instances: [] }).instances.push(vm);
      return json(res, 200, { items });
    }
    const [, name, action] = /instances\/([^/]+)(?:\/(start|stop))?$/.exec(url.pathname) ?? [];
    const vm = state.gce.get(name);
    if (!vm) return json(res, 404, { error: { message: 'not found' } });
    if (action) { vm.status = action === 'start' ? 'RUNNING' : 'TERMINATED'; return json(res, 200, { name: 'op' }); }
    return json(res, 200, vm);
  }

  const azMissing = (res) => json(res, 404, { error: { code: 'ResourceNotFound', message: 'resource not found' } });
  function appView(item) {
    const done = ready(item); const bad = broken(item.properties.template.containers[0].image);
    const { readyAt, revision, stopped, ...body } = item;
    return { ...body, properties: { ...item.properties, provisioningState: !done ? 'InProgress' : bad ? 'Failed' : 'Succeeded', runningStatus: stopped ? 'Stopped' : 'Running',
      latestRevisionName: `${item.name}--${revision}`, latestReadyRevisionName: done && !bad ? `${item.name}--${revision}` : `${item.name}--old`,
      configuration: { ...item.properties.configuration, ingress: { ...item.properties.configuration.ingress, fqdn: `${item.name}.emu.${item.location}.azurecontainerapps.io` } } } };
  }
  function arm(req, res, url, body) {
    if (!url.searchParams.get('api-version')) return json(res, 400, { error: { code: 'MissingApiVersionParameter', message: 'api-version' } });
    const app = /\/resourceGroups\/([^/]+)\/providers\/Microsoft\.App\/containerApps\/([^/]+)(?:\/(start|stop))?$/.exec(url.pathname);
    if (/containerApps$/.test(url.pathname)) return json(res, 200, { value: [...state.apps.values()].map(appView) });
    if (app) {
      const [, group, name, action] = app; const item = state.apps.get(name);
      if (req.method === 'PUT') {
        state.apps.set(name, { ...body, id: url.pathname, name, revision: 'r1', stopped: false, readyAt: later() });
        return json(res, 201, appView(state.apps.get(name)));
      }
      if (group === 'missing-group') return json(res, 404, { error: { code: 'ResourceGroupNotFound', message: 'group not found' } });
      if (!item) return azMissing(res);
      if (req.method === 'GET') return json(res, 200, appView(item));
      if (req.method === 'DELETE') { state.apps.delete(name); return json(res, 202, {}); }
      if (action) { item.stopped = action === 'stop'; item.readyAt = later(); return json(res, 202, {}); }
      const { template, configuration } = body.properties;
      if (template?.revisionSuffix === item.revision) return json(res, 400, { error: { code: 'RevisionExists', message: 'revision suffix in use' } });
      item.properties.template = { ...item.properties.template, ...template }; item.revision = template?.revisionSuffix ?? item.revision;
      if (configuration?.ingress) Object.assign(item.properties.configuration.ingress, configuration.ingress);
      item.readyAt = later(); return json(res, 202, {});
    }
    if (/virtualMachines$/.test(url.pathname)) {
      const only = url.searchParams.get('statusOnly') === 'true';
      return json(res, 200, { value: [...state.azvm.values()].map((vm) => (only ? { id: vm.id, properties: { instanceView: vm.view } } : { id: vm.id, name: vm.name, location: vm.location, properties: vm.properties })) });
    }
    const [, name, action] = /virtualMachines\/([^/]+)(?:\/(start|deallocate))?$/.exec(url.pathname) ?? [];
    const vm = state.azvm.get(name); if (!vm) return azMissing(res);
    if (action) { vm.view = { statuses: [{ code: `PowerState/${action === 'start' ? 'running' : 'deallocated'}` }] }; return json(res, 202, {}); }
    return json(res, 200, { id: vm.id, name, location: vm.location, properties: { ...vm.properties, instanceView: vm.view } });
  }

  const epoch = (ms) => ms / 1000;
  const amzError = (res, type, message, status = 400) => json(res, status, { __type: type, message }, { 'x-amzn-errortype': type });
  const findService = (value) => state.express.get(String(value).split('/').at(-1));
  function expressView(item) {
    return { cluster: item.cluster, serviceName: item.name, serviceArn: item.arn, status: { statusCode: 'ACTIVE' }, tags: item.tags,
      activeConfigurations: ready(item) || !item.previous ? [item.config] : [item.config, item.previous] };
  }
  function deploy(item, config) {
    item.previous = item.config; item.revision = (item.revision ?? 0) + 1;
    item.config = { ...item.config, ...config, serviceRevisionArn: `${item.arn}/rev-${item.revision}`, createdAt: epoch(Date.now()), ingressPaths: [{ accessType: 'PUBLIC', endpoint: `${item.name}.ecs.${item.region}.on.aws` }] };
    item.readyAt = later(); item.deployments.push({ serviceDeploymentArn: `${item.arn}/dep-${item.revision}`, targetServiceRevisionArn: item.config.serviceRevisionArn, createdAt: epoch(Date.now() + item.revision), image: item.config.primaryContainer.image, readyAt: item.readyAt });
  }
  function aws(req, res, raw) {
    const target = req.headers['x-amz-target']?.split('.')[1]; const body = target ? raw : new URLSearchParams(raw);
    const region = /Credential=[^/]+\/\d+\/([^/]+)\//.exec(req.headers.authorization ?? '')?.[1] ?? 'us-east-1';
    const xml = (name, inner) => { res.writeHead(200, { 'content-type': 'text/xml' }); res.end(`<${name}Response>${inner}</${name}Response>`); };
    const action = target ?? body.get('Action');
    state.calls.push({ cloud: 'aws', action, body: target ? raw : Object.fromEntries(body) });
    if (action === 'GetCallerIdentity') return xml(action, `<GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/emu</Arn><UserId>emu</UserId><Account>${ACCOUNT}</Account></GetCallerIdentityResult>`);
    if (action === 'DescribeInstances') {
      const id = body.get('InstanceId.1');
      if (id && !state.ec2.has(id)) { res.writeHead(400, { 'content-type': 'text/xml' }); return res.end(`<Response><Errors><Error><Code>InvalidInstanceID.NotFound</Code><Message>no ${id}</Message></Error></Errors></Response>`); }
      const items = [...state.ec2.values()].filter((vm) => vm.region === region && (!id || vm.id === id));
      return xml(action, `<reservationSet>${items.map((vm) => `<item><instancesSet><item><instanceId>${vm.id}</instanceId><instanceState><name>${vm.state}</name></instanceState><instanceType>t3.small</instanceType><privateIpAddress>10.0.0.4</privateIpAddress><tagSet><item><key>Name</key><value>${vm.label}</value></item></tagSet></item></instancesSet></item>`).join('')}</reservationSet>`);
    }
    if (action === 'StartInstances' || action === 'StopInstances') { state.ec2.get(body.get('InstanceId.1')).state = action === 'StartInstances' ? 'running' : 'stopped'; return xml(action, '<instancesSet/>'); }
    if (action === 'ListClusters') return json(res, 200, { clusterArns: [`arn:aws:ecs:${region}:${ACCOUNT}:cluster/default`] });
    if (action === 'ListServices') return json(res, 200, { serviceArns: [...state.express.values()].filter((s) => s.region === region).map((s) => s.arn) });
    if (action === 'DescribeServices') {
      const found = raw.services.map(findService).filter(Boolean);
      return json(res, 200, { failures: [], services: found.map((s) => ({ serviceName: s.name, serviceArn: s.arn, status: 'ACTIVE', desiredCount: s.desired, runningCount: ready(s) ? s.desired : 0, resourceManagementType: s.plain ? 'CUSTOMER' : 'ECS', taskDefinition: `td/${s.name}:1` })) });
    }
    if (action === 'CreateExpressGatewayService') {
      if (!raw.infrastructureRoleArn || !raw.executionRoleArn) return amzError(res, 'InvalidParameterException', 'roles required');
      if (state.express.has(raw.serviceName)) return amzError(res, 'InvalidParameterException', 'Creation of service was not idempotent.');
      const item = { name: raw.serviceName, cluster: raw.cluster, region, arn: `arn:aws:ecs:${region}:${ACCOUNT}:service/${raw.cluster}/${raw.serviceName}`, tags: raw.tags, deployments: [], desired: Math.max(1, raw.scalingTarget?.minTaskCount ?? 1), network: raw.networkConfiguration };
      deploy(item, { primaryContainer: raw.primaryContainer, scalingTarget: raw.scalingTarget }); state.express.set(item.name, item);
      state.targets.set(`service/${raw.cluster}/${item.name}`, { suspended: false });
      return json(res, 200, { service: expressView(item) });
    }
    if (action === 'DescribeScalableTargets') return json(res, 200, { ScalableTargets: raw.ResourceIds.filter((id) => state.targets.has(id)).map((id) => ({ ServiceNamespace: 'ecs', ResourceId: id, ScalableDimension: raw.ScalableDimension, MinCapacity: 1, MaxCapacity: 2, RoleARN: 'r', CreationTime: 1 })) });
    if (action === 'RegisterScalableTarget') { state.targets.get(raw.ResourceId).suspended = raw.SuspendedState.DynamicScalingOutSuspended; return json(res, 200, {}); }
    const item = findService(raw.serviceArn ?? raw.service);
    if (!item || item.plain) return amzError(res, 'ResourceNotFoundException', 'service not found');
    if (action === 'DescribeExpressGatewayService') return json(res, 200, { service: expressView(item) });
    if (action === 'ListServiceDeployments') return json(res, 200, { serviceDeployments: item.deployments.map(({ image, readyAt, ...d }) => ({ ...d, status: Date.now() < readyAt ? 'IN_PROGRESS' : broken(image) ? 'ROLLBACK_SUCCESSFUL' : 'SUCCESSFUL', statusReason: broken(image) ? 'tasks failed to start' : undefined })) });
    if (action === 'UpdateService') { item.desired = raw.desiredCount; item.readyAt = later(); return json(res, 200, { service: { serviceName: item.name } }); }
    if (action === 'DeleteExpressGatewayService') { state.express.delete(item.name); return json(res, 200, {}); }
    if (action === 'UpdateExpressGatewayService') {
      if (raw.primaryContainer) { deploy(item, { primaryContainer: raw.primaryContainer, scalingTarget: raw.scalingTarget ?? item.config.scalingTarget }); return json(res, 200, { service: { serviceArn: item.arn, targetConfiguration: item.config } }); }
      item.config = { ...item.config, scalingTarget: raw.scalingTarget }; item.desired = Math.max(item.desired, raw.scalingTarget.minTaskCount);
      return json(res, 200, { service: { serviceArn: item.arn } });
    }
    return amzError(res, 'UnsupportedOperation', `emulator: ${action}`);
  }

  function gcs(req, res, url, body) {
    if (req.method === 'POST') {
      const name = url.searchParams.get('name'); const current = state.gcs.get(name);
      if (String(current?.generation ?? 0) !== url.searchParams.get('ifGenerationMatch')) return json(res, 412, { error: { message: 'conditionNotMet' } });
      const generation = String(++state.generation); state.gcs.set(name, { generation, body }); return json(res, 200, { name, generation });
    }
    const name = decodeURIComponent(url.pathname.split('/o/')[1] ?? '');
    if (!name) return json(res, 200, { items: [...state.gcs.keys()].filter((k) => k.startsWith(url.searchParams.get('prefix'))).sort().slice(0, Number(url.searchParams.get('maxResults'))).map((k) => ({ name: k })) });
    const item = state.gcs.get(name); if (!item) return json(res, 404, { error: { message: 'not found' } });
    if (req.method === 'GET') return json(res, 200, item.body, { 'x-goog-generation': item.generation });
    if (item.generation !== url.searchParams.get('ifGenerationMatch')) return json(res, 412, { error: { message: 'conditionNotMet' } });
    state.gcs.delete(name); res.writeHead(204); return res.end();
  }

  if (seed) {
    const old = Date.now() - 1000;
    state.run.set('projects/emulator/locations/europe-west1/services/osa-api', { name: 'projects/emulator/locations/europe-west1/services/osa-api', generation: '4', etag: 'e4', uri: 'https://osa-api-emu.europe-west1.run.app', scaling: {}, readyAt: old,
      template: { revision: 'osa-api-pinned', serviceAccount: 'sa@x', scaling: { minInstanceCount: 1, maxInstanceCount: 3 }, containers: [{ image: 'ghcr.io/osa/api:1.4.0', ports: [{ containerPort: 8080 }], env: [{ name: 'KEEP', value: 'yes' }] }] } });
    state.gce.set('osa-worker-1', { name: 'osa-worker-1', zone: 'europe-west1-b', status: 'RUNNING', machineType: 'zones/x/machineTypes/e2-medium', networkInterfaces: [{ networkIP: '10.132.0.2' }] });
    state.ec2.set('i-0abc1234def567890', { id: 'i-0abc1234def567890', label: 'osa-batch', region: 'eu-west-1', state: 'running' });
    state.express.set('legacy-web', { name: 'legacy-web', plain: true, region: 'eu-west-1', arn: `arn:aws:ecs:eu-west-1:${ACCOUNT}:service/default/legacy-web`, desired: 2, readyAt: old });
    const base = '/subscriptions/sub/resourceGroups/osa-rg/providers';
    state.apps.set('osa-portal', { id: `${base}/Microsoft.App/containerApps/osa-portal`, name: 'osa-portal', location: 'West Europe', tags: {}, revision: 'r7', readyAt: old,
      properties: { configuration: { activeRevisionsMode: 'Single', ingress: { external: true, targetPort: 3000 } }, template: { revisionSuffix: 'r7', containers: [{ name: 'main', image: 'ghcr.io/osa/portal:2.0.1', env: [{ name: 'KEEP', secretRef: 's' }], resources: { cpu: 0.5, memory: '1Gi', ephemeralStorage: '2Gi' } }], scale: { minReplicas: 1, maxReplicas: 4, rules: [{ name: 'http' }] } } } });
    state.azvm.set('osa-build', { id: `${base}/Microsoft.Compute/virtualMachines/osa-build`, name: 'osa-build', location: 'westeurope', properties: { hardwareProfile: { vmSize: 'Standard_B2s' } }, view: { statuses: [{ code: 'PowerState/deallocated' }] } });
  }

  const server = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString(); const url = new URL(req.url, 'http://emulator');
      const [, cloud] = url.pathname.split('/'); url.pathname = url.pathname.slice(cloud.length + 1) || '/';
      const isJson = /json/.test(req.headers['content-type'] ?? ''); const body = isJson && text ? JSON.parse(text) : text;
      if (cloud !== 'aws') state.calls.push({ cloud, method: req.method, path: url.pathname, query: url.search, body });
      const index = state.fail.findIndex((rule) => rule.match({ cloud, method: req.method, path: url.pathname, target: req.headers['x-amz-target'] }));
      if (index >= 0) { const [rule] = state.fail.splice(index, 1); return json(res, rule.status, { error: { message: 'injected failure' } }); }
      if (cloud === 'run') return run(req, res, url, body);
      if (cloud === 'gce') return gce(req, res, url);
      if (cloud === 'arm') return arm(req, res, url, body);
      if (cloud === 'aws') return aws(req, res, body);
      if (cloud === 'gcs') return gcs(req, res, url, body);
      return json(res, 404, { error: { message: `unknown ${cloud}` } });
    } catch (error) { json(res, 500, { error: { message: String(error?.stack ?? error) } }); }
  });
  return { server, state, listen: (port = 0) => new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))), close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

export const EMULATOR_ENV = {
  GCP_PROJECT_ID: 'emulator', GCP_REGIONS: 'europe-west1', GCP_WORKLOAD_SERVICE_ACCOUNT: 'workload@emulator.iam.gserviceaccount.com',
  AWS_REGIONS: 'eu-west-1', AWS_ECS_EXECUTION_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/exec`, AWS_ECS_INFRASTRUCTURE_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/infra`, AWS_PRIVATE_SUBNET_IDS: 'subnet-a,subnet-b',
  AZURE_SUBSCRIPTION_ID: 'sub', AZURE_RESOURCE_GROUP: 'osa-rg', AZURE_LOCATION: 'westeurope', AZURE_CONTAINERAPPS_ENVIRONMENT_ID: '/subscriptions/sub/resourceGroups/osa-rg/providers/Microsoft.App/managedEnvironments/env',
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const emulator = createEmulator({ delayMs: Number(process.env.EMULATOR_DELAY_MS ?? 4000) });
  const url = await emulator.listen(Number(process.env.EMULATOR_PORT ?? 4566));
  console.log(`# Emulator działa. Uruchom w drugim terminalu z tymi zmiennymi:\nOSA_EMULATOR_URL=${url}`);
  for (const [key, value] of Object.entries(EMULATOR_ENV)) console.log(`${key}=${value}`);
}
