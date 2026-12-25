// Pierwszy test orkiestratora na prawdziwym GCP. Bez zależności npm; loguje się przez gcloud.
// Tworzy jedną prywatną usługę Cloud Run osa-live-*, przechodzi cały cykl życia i ją usuwa.
// Nie zmienia żadnego innego zasobu. Użycie: docs/ORCHESTRATOR.md.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { isTerminal, Orchestrator, type Run, type RunStatus } from '../src/lib/orchestrator/engine.ts';
import { GcpProvider } from '../src/lib/orchestrator/providers/gcp.ts';
import { FileStore } from '../src/lib/orchestrator/store.ts';
import { errorText, type ProviderRegistry, type ServiceState } from '../src/lib/orchestrator/types.ts';

const IMAGE = 'gcr.io/google-samples/hello-app:1.0';
const BROKEN_IMAGE = 'gcr.io/google-samples/hello-app:osa-broken-missing';

export type Row = { check: string; status: 'OK' | 'BŁĄD' | 'NIE SPRAWDZONE'; evidence: string };
export type LiveDeps = {
  provider: GcpProvider;
  region: string;
  stateDir: string;
  /** Status HTTP usługi, wywołanej z tożsamością użytkownika. */
  http: (url: string) => Promise<number>;
  /** Niezależny odczyt (gcloud), żeby adapter nie potwierdzał sam siebie. */
  names: (kind: 'service' | 'vm') => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  signal?: AbortSignal;
};

export async function liveTest(deps: LiveDeps): Promise<Row[]> {
  const { provider, region, log } = deps;
  const name = `osa-live-${randomBytes(4).toString('hex')}`;
  const target = { provider: 'gcp', region, name };
  const ref = provider.resolve({ provider: 'gcp', region, name, scope: null }, 'service');
  const engine = new Orchestrator({ store: new FileStore(deps.stateDir), providers: { gcp: provider } as unknown as ProviderRegistry });
  const rows: Row[] = [];
  let createdBy: string | null = null;

  const record = (check: string, status: Row['status'], evidence: string) => {
    rows.push({ check, status, evidence });
    log(`[${status}] ${check}: ${evidence}`);
  };
  const ensure = (ok: boolean, text: string) => { if (!ok) throw new Error(text); };
  const alive = () => { if (deps.signal?.aborted) throw new Error('Przerwane przez użytkownika.'); };

  const run = async (steps: object[], expected: RunStatus, onCreate?: (run: Run) => void): Promise<Run> => {
    let current = await engine.create({ name: `live ${name}`, steps }, 'live-gcp');
    onCreate?.(current);
    let seen = 0;
    for (let index = 0; index < 400 && !isTerminal(current); index += 1) {
      alive();
      current = await engine.tick(current.id);
      for (const event of current.events.slice(seen)) log(`    ${event.text}`);
      seen = current.events.length;
      const waiting = current.steps.find((step) => step.status === 'WAITING_APPROVAL');
      if (waiting) current = await engine.approve(current.id, waiting.id, 'live-gcp');
      else if (!isTerminal(current)) await deps.sleep(3_000);
    }
    ensure(current.status === expected, `oczekiwano ${expected}, jest ${current.status}: ${current.steps.map((step) => `${step.id}: ${step.detail}`).join(' | ')}`);
    return current;
  };
  const read = async (): Promise<ServiceState> => {
    const state = await provider.getService(ref);
    if (!state) throw new Error('usługa nie istnieje');
    return state;
  };
  // Zmiana ruchu dociera do frontendu Google z opóźnieniem, stąd odpytywanie.
  const http = async (label: string, ok: (status: number) => boolean): Promise<number> => {
    const { url } = await read();
    ensure(Boolean(url), 'usługa nie ma adresu URL');
    let status = 0;
    for (let index = 0; index < 30; index += 1) {
      alive();
      status = await deps.http(url!);
      if (ok(status)) return status;
      await deps.sleep(3_000);
    }
    throw new Error(`${label}: ostatni HTTP ${status}`);
  };
  /** false = krok nie przeszedł; kolejne kroki od niego zależą. */
  const check = async (label: string, work: () => Promise<string>): Promise<boolean> => {
    try { record(label, 'OK', await work()); return true; } catch (error) { record(label, 'BŁĄD', errorText(error)); return false; }
  };
  const inventory = (kind: 'service' | 'vm') => async () => {
    const listing = kind === 'service' ? await provider.listServices() : await provider.listVms();
    ensure(!listing.errors.length, listing.errors.map((item) => item.message).join(' | '));
    const ours = listing.items.map((item) => item.name).sort();
    const theirs = (await deps.names(kind)).sort();
    ensure(JSON.stringify(ours) === JSON.stringify(theirs), `panel widzi ${ours.length}, gcloud ${theirs.length}`);
    return `${ours.length} pozycji, lista zgodna z gcloud`;
  };

  await check('Inwentarz VM', inventory('vm'));
  const lifecycle: Array<[string, () => Promise<string>]> = [
    ['Deploy + zatwierdzenie + skala', async () => {
      ensure(await provider.getService(ref) === null, 'nazwa testowa jest zajęta');
      await run([
        { id: 'deploy', action: 'deploy', ...target, image: IMAGE, port: 8080, min: 0, max: 1 },
        { id: 'zgoda', action: 'approval', dependsOn: ['deploy'] },
        { id: 'skala', action: 'scale', ...target, min: 0, max: 2, dependsOn: ['zgoda'] },
      ], 'SUCCEEDED', (created) => { createdBy = created.id; });
      const state = await read();
      ensure(state.image === IMAGE && state.max === 2, `obraz ${state.image}, max ${state.max}`);
      return `max 1 → 2, HTTP ${await http('po deployu', (status) => status === 200)}`;
    }],
    ['Inwentarz usług', inventory('service')],
    ['Stop', async () => {
      await run([{ id: 'stop', action: 'stop', ...target }], 'SUCCEEDED');
      return `stan ${(await read()).status}, HTTP ${await http('po stopie', (status) => status >= 400 && status !== 401 && status !== 403)}`;
    }],
    ['Start', async () => {
      await run([{ id: 'start', action: 'start', ...target }], 'SUCCEEDED');
      const state = await read();
      ensure(state.max === 2, `max ${state.max} zamiast 2`);
      return `stan ${state.status}, max 2 zachowane, HTTP ${await http('po starcie', (status) => status === 200)}`;
    }],
    ['Rollback błędnego obrazu', async () => {
      await run([{ id: 'zly-obraz', action: 'deploy', ...target, image: BROKEN_IMAGE, port: 8080, min: 0, max: 1, retries: 0 }], 'ROLLED_BACK');
      const state = await read();
      ensure(state.image === IMAGE && state.max === 2 && state.status === 'RUNNING', `obraz ${state.image}, max ${state.max}, stan ${state.status}`);
      return `poprzedni obraz i skala przywrócone, HTTP ${await http('po rollbacku', (status) => status === 200)}`;
    }],
    ['Usunięcie', async () => {
      await run([{ id: 'usun', action: 'delete', ...target, confirm: name }], 'SUCCEEDED');
      ensure(!(await deps.names('service')).includes(name), 'gcloud nadal widzi usługę');
      return 'gcloud potwierdza brak usługi';
    }],
  ];
  let blocked = false;
  for (const [label, work] of lifecycle) {
    if (blocked) record(label, 'NIE SPRAWDZONE', 'wcześniejszy krok nie przeszedł');
    else blocked = !(await check(label, work));
  }

  // Sprzątanie po błędzie: tylko usługa z etykietą naszego runu.
  try {
    const left = createdBy ? await provider.getService(ref) : null;
    if (left && left.createdByRun === createdBy) {
      await provider.applyService(ref, { type: 'delete' });
      for (let index = 0; index < 40 && await provider.getService(ref); index += 1) await deps.sleep(3_000);
      ensure(await provider.getService(ref) === null, 'usługa nadal istnieje');
      log(`Sprzątanie: usunięto ${name}.`);
    }
  } catch (error) {
    record('Sprzątanie', 'BŁĄD', `${errorText(error)}. Usuń ręcznie: gcloud run services delete ${name} --region=${region}`);
  }
  return rows;
}

const exec = promisify(execFile);
const gcloud = async (...args: string[]) => (await exec('gcloud', [...args, '--quiet'], { maxBuffer: 32 * 1024 * 1024 })).stdout.trim();

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { project: { type: 'string' }, region: { type: 'string' }, 'service-account': { type: 'string' } } });
  const { project, region, 'service-account': serviceAccount } = values;
  if (!project || !region || !serviceAccount) throw new Error('Wymagane: --project, --region, --service-account');

  let cached = { value: '', at: 0 };
  const token = async () => {
    if (Date.now() - cached.at > 5 * 60_000) cached = { value: await gcloud('auth', 'print-access-token'), at: Date.now() };
    return cached.value;
  };
  let identity = '';
  const abort = new AbortController();
  process.on('SIGINT', () => { console.log('\nPrzerywam i sprzątam...'); abort.abort(); });

  const rows = await liveTest({
    provider: new GcpProvider({ env: { GCP_REGIONS: region, GCP_WORKLOAD_SERVICE_ACCOUNT: serviceAccount }, token, projectId: async () => project }),
    region,
    stateDir: await mkdtemp(path.join(tmpdir(), 'osa-live-')),
    http: async (url) => {
      identity ||= await gcloud('auth', 'print-identity-token');
      try {
        const response = await fetch(url, { headers: { Authorization: `Bearer ${identity}` }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
        await response.body?.cancel();
        return response.status;
      } catch { return 0; }
    },
    names: async (kind) => {
      const args = kind === 'service' ? ['run', 'services', 'list', `--region=${region}`, '--format=value(metadata.name)'] : ['compute', 'instances', 'list', '--format=value(name)'];
      return (await gcloud(...args, `--project=${project}`)).split('\n').filter(Boolean);
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (text) => console.log(text),
    signal: abort.signal,
  });
  console.log('\n| Sprawdzenie | Status | Dowód |\n| --- | --- | --- |');
  for (const row of rows) console.log(`| ${row.check} | ${row.status} | ${row.evidence.replace(/[|\n]/g, ' ')} |`);
  console.log('\nNie objęte tym testem: start/stop VM, logowanie do panelu, Cloud Scheduler, bucket stanu.');
  if (rows.some((row) => row.status !== 'OK')) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(errorText(error)); process.exitCode = 1; });
}
