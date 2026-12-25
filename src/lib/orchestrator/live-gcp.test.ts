import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error emulator jest w czystym JS
import { createEmulator } from '../../../scripts/cloud-emulator.mjs';
import { liveTest } from '../../../scripts/live-gcp.ts';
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
      provider, region: 'europe-west1', stateDir,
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
