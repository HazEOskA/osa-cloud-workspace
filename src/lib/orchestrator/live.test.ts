import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error emulator jest w czystym JS
import { createEmulator, EMULATOR_ENV } from '../../../scripts/cloud-emulator.mjs';
import { liveTest, removeLeftovers } from '../../../scripts/live-test.ts';
import { AwsProvider } from './providers/aws.ts';
import { GcpProvider } from './providers/gcp.ts';

async function harness(work: (emulator: any, start: (extra?: object) => ReturnType<typeof liveTest>) => Promise<void>) {
  const emulator = createEmulator();
  const url = await emulator.listen();
  const stateDir = await mkdtemp(path.join(tmpdir(), 'osa-live-test-'));
  const provider = new GcpProvider({
    env: { GCP_REGIONS: 'europe-west1', GCP_WORKLOAD_SERVICE_ACCOUNT: 'w@x' }, token: async () => 't', projectId: async () => 'emulator',
    runUrl: `${url}/run`, computeUrl: `${url}/gce`,
  });
  const services = () => [...emulator.state.run.values()] as any[];
  try {
    await work(emulator, (extra = {}) => liveTest({
      provider, region: 'europe-west1', stateDir, min: 0, public: false, timeoutSec: 60, pollMs: 0, httpTries: 5, manualDelete: () => '',
      http: async (target) => (services().find((item) => item.uri === target)?.scaling?.manualInstanceCount === 0 ? 503 : 200),
      names: async (kind) => (kind === 'service' ? services().map((item) => item.name.split('/').at(-1)) : [...emulator.state.gce.values()].map((vm: any) => vm.name)),
      sleep: async () => undefined, log: () => undefined, ...extra,
    }));
  } finally {
    await emulator.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}
const leftovers = (emulator: any) => [...emulator.state.run.keys()].filter((key: string) => key.includes('osa-live-'));

test('test na żywo: pełny cykl przechodzi i nie zostawia usługi', () => harness(async (emulator, start) => {
  const before = JSON.stringify([...emulator.state.run]);
  const rows = await start();
  assert.deepEqual(rows.filter((row) => row.status !== 'OK'), []);
  assert.equal(rows.length, 7);
  assert.equal(JSON.stringify([...emulator.state.run]), before, 'obce usługi bez zmian');
}));

test('test na żywo: usługa, która nadal odpowiada po stopie, to BŁĄD, reszta nie udaje OK, sprzątanie działa', () => harness(async (emulator, start) => {
  const rows = await start({ http: async () => 200 });
  assert.equal(rows.find((row) => row.check === 'Stop')?.status, 'BŁĄD');
  assert.equal(rows.find((row) => row.check === 'Usunięcie')?.status, 'NIE SPRAWDZONE');
  assert.deepEqual(leftovers(emulator), []);
}));

test('test na żywo: przerwanie w trakcie deployu sprząta usługę', () => harness(async (emulator, start) => {
  const abort = new AbortController();
  const rows = await start({ signal: abort.signal, sleep: async () => { if (leftovers(emulator).length) abort.abort(); } });
  assert.match(rows.find((row) => row.status === 'BŁĄD')?.evidence ?? '', /Przerwane/);
  assert.deepEqual(leftovers(emulator), []);
}));

test('test na żywo: rozjazd inwentarza z gcloud to BŁĄD', () => harness(async (_emulator, start) => {
  const rows = await start({ names: async () => ['cos-innego'] });
  assert.equal(rows[0].status, 'BŁĄD');
}));

async function awsHarness(work: (emulator: any, common: any, start: (extra?: object) => ReturnType<typeof liveTest>) => Promise<void>) {
  const emulator = createEmulator();
  const url = await emulator.listen();
  const stateDir = await mkdtemp(path.join(tmpdir(), 'osa-live-test-'));
  const provider = new AwsProvider({ env: EMULATOR_ENV, endpoint: `${url}/aws`, credentials: { accessKeyId: 'e', secretAccessKey: 'e' } });
  const services = () => [...emulator.state.express.values()] as any[];
  const common = { provider, sleep: async () => undefined, pollMs: 0, timeoutSec: 60, log: () => undefined };
  try {
    await work(emulator, common, (extra = {}) => liveTest({
      ...common, region: 'eu-west-1', stateDir, min: 1, public: true, httpTries: 5, manualDelete: () => '',
      http: async (target) => (services().find((item) => target.includes(item.name))?.desired === 0 ? 503 : 200),
      names: async (kind) => (kind === 'service' ? services().map((item) => item.name) : [...emulator.state.ec2.values()].map((vm: any) => vm.id)),
      ...extra,
    }));
  } finally {
    await emulator.close();
    await rm(stateDir, { recursive: true, force: true });
  }
}

test('test na żywo AWS: pełny cykl przechodzi, health check nie używa /ping, nic nie zostaje', () => awsHarness(async (emulator, _common, start) => {
  const before = [...emulator.state.express.keys()];
  const rows = await start();
  assert.deepEqual(rows.filter((row) => row.status !== 'OK'), []);
  assert.equal(rows.length, 7);
  const create = emulator.state.calls.find((call: any) => call.action === 'CreateExpressGatewayService');
  assert.equal(create.body.healthCheckPath, '/');
  assert.deepEqual([...emulator.state.express.keys()], before);
}));

test('test na żywo AWS: sprzątanie usuwa tylko osa-live-* ze znacznikiem runu', () => awsHarness(async (emulator, common) => {
  const add = (name: string, runId: string) => common.provider.applyService(
    { provider: 'aws', region: 'eu-west-1', name, scope: 'default' },
    { type: 'deploy', image: 'x/y:1', port: 80, min: 1, max: 1, public: true, runId });
  await add('osa-live-0123abcd', 'r1');
  await add('osa-live-ffffffff', 'r2');
  emulator.state.express.get('osa-live-ffffffff').tags = [];
  await add('sklep', 'r3');
  assert.equal(await removeLeftovers(common), 1);
  const left = [...emulator.state.express.keys()];
  assert.ok(left.includes('sklep') && left.includes('osa-live-ffffffff') && !left.includes('osa-live-0123abcd'));
}));
