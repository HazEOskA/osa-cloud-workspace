import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
// @ts-expect-error emulator jest w czystym JS
import { createEmulator, EMULATOR_ENV } from '../../../scripts/cloud-emulator.mjs';
import { BusyError, isTerminal, matches, Orchestrator, type Run } from './engine.ts';
import { buildOrchestrator, emulatorUrl } from './runtime.ts';
import { parseWorkflow } from './spec.ts';
import { ConflictError, FileStore, GcsStore, type StateStore } from './store.ts';
import type { ProviderRegistry } from './types.ts';

let emulator: any;
let url: string;
let dir: string;
let providers: ProviderRegistry;
let clock: number;
let orchestrator: Orchestrator;
let http = 200;

const make = (store: StateStore) => new Orchestrator({ store, providers, now: () => clock, fetchUrl: async () => http });

beforeEach(async () => {
  await emulator?.close();
  emulator = createEmulator();
  url = await emulator.listen();
  dir = await mkdtemp(path.join(tmpdir(), 'osa-'));
  providers = buildOrchestrator({ ...EMULATOR_ENV, OSA_EMULATOR_URL: url, OSA_STATE_DIR: dir }).providers;
  clock = Date.now();
  http = 200;
  orchestrator = make(new FileStore(dir));
});
after(async () => { await emulator?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });

async function drive(id: string, limit = 60, engine = orchestrator): Promise<Run> {
  let run = await engine.get(id);
  for (let index = 0; index < limit && !isTerminal(run); index += 1) {
    run = await engine.tick(id);
    clock += 70_000; // dłużej niż maksymalny backoff
    if (run.steps.some((step) => step.status === 'WAITING_APPROVAL')) return run;
  }
  return run;
}
const TARGETS = {
  gcp: { provider: 'gcp', region: 'europe-west1' },
  aws: { provider: 'aws', region: 'eu-west-1' },
  azure: { provider: 'azure', region: 'westeurope' },
} as const;
type Cloud = keyof typeof TARGETS;
const deploy = (cloud: Cloud, extra: object = {}) => ({ id: `${cloud}-deploy`, action: 'deploy', ...TARGETS[cloud], name: 'shop', image: 'ghcr.io/osa/shop:1.0.0', port: 8080, min: 1, max: 3, ...extra });
const wf = (steps: object[], extra: object = {}) => ({ name: 'test', steps, ...extra });
const ref = (cloud: Cloud, name = 'shop') => providers[cloud].resolve({ ...TARGETS[cloud], name, scope: null }, 'service');
const explain = (run: Run) => JSON.stringify(run.events, null, 1);

test('inwentarz: trzy chmury, stany znormalizowane, zwykły ECS tylko do odczytu', async () => {
  for (const cloud of ['gcp', 'aws', 'azure'] as const) {
    const status = await providers[cloud].status();
    assert.equal(status.state, 'CONNECTED', status.error ?? '');
    const services = await providers[cloud].listServices();
    const vms = await providers[cloud].listVms();
    assert.deepEqual([services.errors, vms.errors], [[], []]);
    assert.equal(services.items.length, 1);
    assert.equal(vms.items.length, 1);
    assert.equal(services.items[0].status, 'RUNNING');
    assert.equal(vms.items[0].status, cloud === 'azure' ? 'STOPPED' : 'RUNNING');
    assert.equal(services.items[0].readOnlyReason !== null, cloud === 'aws');
  }
});

test('błąd odczytu nie udaje pustego inwentarza', async () => {
  emulator.state.fail.push({ status: 403, match: (r: any) => r.cloud === 'run' });
  const result = await providers.gcp.listServices();
  assert.equal(result.items.length, 0);
  assert.match(result.errors[0].message, /HTTP 403/);
});

for (const cloud of ['gcp', 'aws', 'azure'] as const) {
  test(`${cloud}: deploy → verify → scale → stop → start → delete`, async () => {
    const target = { ...TARGETS[cloud], name: 'shop' };
    const run = await drive((await orchestrator.create(wf([
      deploy(cloud),
      { id: 'verify', action: 'verify', ...target, path: '/health', dependsOn: [`${cloud}-deploy`] },
      { id: 'scale', action: 'scale', ...target, min: 2, max: 5, dependsOn: ['verify'] },
      { id: 'stop', action: 'stop', ...target, dependsOn: ['scale'] },
      { id: 'start', action: 'start', ...target, dependsOn: ['stop'] },
    ]), 'tester')).id);
    assert.equal(run.status, 'SUCCEEDED', explain(run));
    const state = await providers[cloud].getService(ref(cloud));
    assert.deepEqual([state?.image, state?.min, state?.max, state?.status, state?.createdByRun], ['ghcr.io/osa/shop:1.0.0', 2, 5, 'RUNNING', run.id]);

    const removed = await drive((await orchestrator.create(wf([{ id: 'del', action: 'delete', ...target, confirm: 'shop' }]), 'tester')).id);
    assert.equal(removed.status, 'SUCCEEDED', explain(removed));
    assert.equal(await providers[cloud].getService(ref(cloud)), null);
  });

  test(`${cloud}: nieudany deploy przywraca poprzedni obraz i skalę`, async () => {
    const first = await drive((await orchestrator.create(wf([deploy(cloud)]), 'tester')).id);
    assert.equal(first.status, 'SUCCEEDED', explain(first));
    const run = await drive((await orchestrator.create(wf([deploy(cloud, { image: 'ghcr.io/osa/shop:broken', min: 2, max: 9, port: 9090 })]), 'tester')).id);
    assert.equal(run.status, 'ROLLED_BACK', explain(run));
    const state = await providers[cloud].getService(ref(cloud));
    assert.deepEqual([state?.image, state?.port, state?.min, state?.max, state?.status], ['ghcr.io/osa/shop:1.0.0', 8080, 1, 3, 'RUNNING']);
  });
}

test('awaria w jednej chmurze wycofuje pozostałe; nowe usługi są usuwane', async () => {
  const run = await drive((await orchestrator.create(wf([
    deploy('gcp'), deploy('aws'), deploy('azure', { image: 'ghcr.io/osa/shop:broken' }),
  ]), 'tester')).id);
  assert.equal(run.status, 'ROLLED_BACK', explain(run));
  for (const cloud of ['gcp', 'aws', 'azure'] as const) assert.equal(await providers[cloud].getService(ref(cloud)), null, cloud);
});

test('rollback nie usuwa usługi, której run nie utworzył', async () => {
  const created = await orchestrator.create(wf([deploy('gcp'), { id: 'ok', action: 'approval', dependsOn: ['gcp-deploy'] }]), 'tester');
  await drive(created.id);
  [...emulator.state.run.values()].find((item: any) => item.name.endsWith('/shop')).labels['osa-run'] = 'someone-else';
  await orchestrator.cancel(created.id, 'tester');
  const run = await drive(created.id);
  assert.equal(run.status, 'ROLLBACK_FAILED', explain(run));
  assert.ok(await providers.gcp.getService(ref('gcp')));
});

test('aktualizacja zachowuje zmienne, sekrety i reguły istniejących usług', async () => {
  const run = await drive((await orchestrator.create(wf([
    { id: 'a', action: 'deploy', ...TARGETS.gcp, name: 'osa-api', image: 'ghcr.io/osa/api:1.5.0', min: 1, max: 3 },
    { id: 'b', action: 'deploy', ...TARGETS.azure, name: 'osa-portal', image: 'ghcr.io/osa/portal:2.1.0', port: 3000, min: 1, max: 4 },
  ]), 'tester')).id);
  assert.equal(run.status, 'SUCCEEDED', explain(run));
  const api = [...emulator.state.run.values()][0];
  assert.deepEqual(api.template.containers[0].env, [{ name: 'KEEP', value: 'yes' }]);
  assert.equal(api.template.revision, undefined);
  const portal = emulator.state.apps.get('osa-portal').properties.template;
  assert.deepEqual(portal.containers[0].env, [{ name: 'KEEP', secretRef: 's' }]);
  assert.deepEqual(portal.scale.rules, [{ name: 'http' }]);
  assert.equal(portal.containers[0].resources.ephemeralStorage, undefined);
});

test('zatwierdzenie blokuje dalsze kroki, a anulowanie cofa wykonane', async () => {
  const steps = [deploy('gcp'), { id: 'gate', action: 'approval', dependsOn: ['gcp-deploy'] }, deploy('aws', { dependsOn: ['gate'] })];
  let run = await drive((await orchestrator.create(wf(steps), 'tester')).id);
  assert.equal(run.steps[1].status, 'WAITING_APPROVAL');
  assert.equal(await providers.aws.getService(ref('aws')), null);
  await assert.rejects(orchestrator.approve(run.id, 'gcp-deploy', 'boss'), /nie czeka/);
  await orchestrator.approve(run.id, 'gate', 'boss');
  run = await drive(run.id);
  assert.equal(run.status, 'SUCCEEDED', explain(run));
  assert.equal(run.steps[1].approvedBy, 'boss');
});

test('VM: start i stop w każdej chmurze, rollback przywraca zasilanie', async () => {
  const vms = [
    { id: 'g', action: 'vm-stop', provider: 'gcp', region: 'europe-west1-b', name: 'osa-worker-1' },
    { id: 'a', action: 'vm-stop', provider: 'aws', region: 'eu-west-1', name: 'i-0abc1234def567890' },
    { id: 'z', action: 'vm-start', provider: 'azure', region: 'westeurope', name: 'osa-build' },
  ];
  const run = await orchestrator.create(wf([...vms, { id: 'gate', action: 'approval', dependsOn: ['g', 'a', 'z'] }]), 'tester');
  await drive(run.id);
  assert.equal(emulator.state.gce.get('osa-worker-1').status, 'TERMINATED');
  assert.equal(emulator.state.ec2.get('i-0abc1234def567890').state, 'stopped');
  await orchestrator.cancel(run.id, 'tester');
  const done = await drive(run.id);
  assert.equal(done.status, 'ROLLED_BACK', explain(done));
  assert.equal(emulator.state.gce.get('osa-worker-1').status, 'RUNNING');
  assert.equal(emulator.state.ec2.get('i-0abc1234def567890').state, 'running');
  assert.match(emulator.state.azvm.get('osa-build').view.statuses[0].code, /deallocated/);
});

test('AWS: stop wstrzymuje autoskalowanie, start je wznawia', async () => {
  await drive((await orchestrator.create(wf([deploy('aws'), { id: 's', action: 'stop', ...TARGETS.aws, name: 'shop', dependsOn: ['aws-deploy'] }]), 't')).id);
  assert.equal(emulator.state.targets.get('service/default/shop').suspended, true);
  await drive((await orchestrator.create(wf([{ id: 's', action: 'start', ...TARGETS.aws, name: 'shop' }]), 't')).id);
  assert.equal(emulator.state.targets.get('service/default/shop').suspended, false);
});

test('chwilowy błąd 503 jest ponawiany, 403 od razu kończy krok', async () => {
  emulator.state.fail.push({ status: 503, match: (r: any) => r.cloud === 'run' && r.method === 'POST' });
  const ok = await drive((await orchestrator.create(wf([deploy('gcp')]), 't')).id);
  assert.equal(ok.status, 'SUCCEEDED', explain(ok));
  assert.equal(ok.steps[0].attempt, 2);
  emulator.state.fail.push({ status: 403, match: (r: any) => r.cloud === 'arm' && r.method === 'PUT' });
  const denied = await drive((await orchestrator.create(wf([deploy('azure', { retries: 3 })], { rollbackOnFailure: false }), 't')).id);
  assert.equal(denied.status, 'FAILED');
  assert.equal(denied.steps[0].attempt, 1);
});

test('verify: zły kod HTTP nie przechodzi i po czasie kończy krok', async () => {
  http = 500;
  const run = await drive((await orchestrator.create(wf([deploy('gcp'), { id: 'v', action: 'verify', ...TARGETS.gcp, name: 'shop', timeoutSec: 200, dependsOn: ['gcp-deploy'] }]), 't')).id);
  assert.equal(run.status, 'ROLLED_BACK', explain(run));
  assert.match(run.steps[1].detail ?? '', /→ 500, oczekiwano 200/);
});

test('równoległe ticki zlecają zmianę dokładnie raz', async () => {
  const { id } = await orchestrator.create(wf([deploy('gcp')]), 't');
  const others = Array.from({ length: 8 }, () => make(new FileStore(dir)));
  // Osobne FileStore nie dzielą kolejki, więc wyścig CAS sprawdzamy na wspólnym magazynie.
  const shared = orchestrator.store;
  await Promise.all(others.map(() => make(shared).tick(id)));
  assert.equal(emulator.state.calls.filter((call: any) => call.cloud === 'run' && call.method === 'POST').length, 1);
});

test('proces pada po zleceniu: snapshot zostaje, a po wygaśnięciu dzierżawy run kończy pracę', async () => {
  await drive((await orchestrator.create(wf([deploy('gcp')]), 't')).id);
  const { id } = await orchestrator.create(wf([deploy('gcp', { image: 'ghcr.io/osa/shop:2.0.0' })]), 't');
  const crash = new Error('SIGKILL');
  const store = orchestrator.store;
  let dead = false;
  const dying: StateStore = {
    kind: 'file', get: (key) => store.get(key), keys: (...args) => store.keys(...args), remove: (...args) => store.remove(...args),
    put: async (key, value, expected) => {
      if (dead) throw crash;
      const version = await store.put(key, value, expected);
      if ((value as any).steps?.[0].status === 'STARTING') dead = true;
      return version;
    },
  };
  await assert.rejects(make(dying).tick(id), /SIGKILL/);
  const stuck = await orchestrator.tick(id);
  assert.equal(stuck.steps[0].status, 'STARTING'); // cudza dzierżawa jeszcze trwa
  assert.equal((stuck.steps[0].snapshot as any).image, 'ghcr.io/osa/shop:1.0.0');
  clock += 181_000;
  const run = await drive(id);
  assert.equal(run.status, 'SUCCEEDED', explain(run));
  assert.equal((run.steps[0].snapshot as any).image, 'ghcr.io/osa/shop:1.0.0');
});

test('blokada zasobu: drugi run odrzucony, po zakończeniu pierwszego wchodzi', async () => {
  const first = await orchestrator.create(wf([deploy('aws')]), 't');
  // Jawny domyślny klaster nie może ominąć blokady.
  await assert.rejects(orchestrator.create(wf([deploy('gcp'), deploy('aws', { scope: 'default' })]), 't'), BusyError);
  await drive((await orchestrator.create(wf([deploy('gcp')]), 't')).id); // częściowe blokady zostały zwolnione
  assert.equal((await drive(first.id)).status, 'SUCCEEDED');
  await orchestrator.create(wf([deploy('aws')]), 't');
});

test('tickAll napędza runy bez otwartego UI i czyści znaczniki', async () => {
  const { id } = await orchestrator.create(wf([deploy('gcp')]), 't');
  for (let index = 0; index < 4; index += 1) await orchestrator.tickAll();
  assert.equal((await orchestrator.get(id)).status, 'SUCCEEDED');
  assert.deepEqual(await orchestrator.store.keys('active', 10), []);
  assert.deepEqual(await orchestrator.store.keys('locks', 10), []);
});

test('GCS: CAS, listowanie i pełny run', async () => {
  const store = new GcsStore({ bucket: 'b', token: async () => 't', baseUrl: `${url}/gcs` });
  const version = await store.put('runs/x', { a: 1 }, null);
  await assert.rejects(store.put('runs/x', { a: 2 }, null), ConflictError);
  await store.put('runs/x', { a: 2 }, version);
  await assert.rejects(store.put('runs/x', { a: 3 }, version), ConflictError);
  await assert.rejects(store.remove('runs/x', version), ConflictError);
  assert.deepEqual((await store.get<any>('runs/x'))?.value, { a: 2 });
  const engine = make(store);
  const run = await drive((await engine.create(wf([deploy('gcp')]), 't')).id, 20, engine);
  assert.equal(run.status, 'SUCCEEDED', explain(run));
});

test('Azure: brak grupy zasobów nie jest dowodem usunięcia usługi', async () => {
  await assert.rejects(providers.azure.getService({ provider: 'azure', region: 'westeurope', name: 'shop', scope: 'missing-group' }), /group not found/);
});

test('zakres: obcy region, własna usługa i sidecary są odrzucane', async () => {
  await assert.rejects(orchestrator.create(wf([deploy('gcp', { region: 'us-east1' })]), 't'), /GCP_REGIONS/);
  await assert.rejects(orchestrator.create(wf([deploy('azure', { scope: 'other-rg' })]), 't'), /osa-rg/);
  const { GcpProvider } = await import('./providers/gcp.ts');
  const self = new GcpProvider({ env: { ...EMULATOR_ENV, K_SERVICE: 'shop' }, token: async () => '', projectId: async () => 'p' });
  assert.throws(() => self.resolve({ ...TARGETS.gcp, name: 'shop', scope: null }, 'service'), /samego siebie/);
  const legacy = await drive((await orchestrator.create(wf([{ id: 's', action: 'stop', ...TARGETS.aws, name: 'legacy-web' }]), 't')).id);
  assert.equal(legacy.status, 'FAILED');
});

test('walidacja specyfikacji', () => {
  const rejects = (steps: object[], pattern: RegExp) => assert.throws(() => parseWorkflow(wf(steps)), pattern);
  rejects([deploy('gcp', { image: 'nginx' })], /image/);
  rejects([deploy('gcp', { image: 'nginx:latest' })], /latest/);
  rejects([deploy('gcp', { image: 'localhost:5000/nginx' })], /image/);
  rejects([deploy('gcp', { min: 4, max: 2 })], /min/);
  rejects([deploy('gcp', { mni: 4 })], /mni/);
  rejects([deploy('gcp', { name: '../x' })], /name/);
  rejects([{ id: 'd', action: 'delete', ...TARGETS.gcp, name: 'shop' }], /confirm/);
  rejects([{ id: 'v', action: 'verify', ...TARGETS.gcp, name: 'shop', path: '//evil.example' }], /path/);
  rejects([{ id: 'a', action: 'approval', dependsOn: ['b'] }, { id: 'b', action: 'approval', dependsOn: ['a'] }], /Cykl/);
  parseWorkflow(wf([deploy('gcp', { image: `ghcr.io/a/b@sha256:${'a'.repeat(64)}` })]));
});

test('dwa równoległe kroki na jednym zasobie są odrzucane', async () => {
  await assert.rejects(orchestrator.create(wf([deploy('gcp'), { id: 's', action: 'stop', ...TARGETS.gcp, name: 'shop' }]), 't'), /równolegle/);
});

test('sukces wymaga stanu z chmury, nie samego przyjęcia zlecenia', () => {
  const state: any = { settled: false, status: 'PENDING', image: 'a:1', port: 1, min: 1, max: 1 };
  const operation = { type: 'deploy', image: 'a:1', port: 1, min: 1, max: 1, public: false, runId: 'r' } as const;
  assert.equal(matches(operation, state).done, false);
  assert.equal(matches(operation, { ...state, settled: true }).done, true);
  assert.equal(matches(operation, { ...state, settled: true, image: 'a:0' }).done, false);
});

test('emulator jest nieosiągalny na Cloud Run i poza localhost', () => {
  assert.equal(emulatorUrl({ OSA_EMULATOR_URL: 'http://127.0.0.1:1', K_SERVICE: 'x' }), null);
  assert.throws(() => emulatorUrl({ OSA_EMULATOR_URL: 'http://evil.example' }), /localhost/);
  assert.throws(() => buildOrchestrator({ K_SERVICE: 'x' }), /OSA_STATE_BUCKET/);
});
