// Wspólny przebieg testu na prawdziwej chmurze: prawdziwy silnik i adapter, jedna usługa osa-live-*.
// Uruchamiają go scripts/live-gcp.ts i scripts/live-aws.ts.
import { randomBytes } from 'node:crypto';
import { isTerminal, Orchestrator, type Run, type RunStatus } from '../src/lib/orchestrator/engine.ts';
import { FileStore } from '../src/lib/orchestrator/store.ts';
import { errorText, type CloudProvider, type ProviderRegistry, type ResourceRef, type ServiceState } from '../src/lib/orchestrator/types.ts';

const IMAGE = 'gcr.io/google-samples/hello-app:1.0';
const BROKEN_IMAGE = 'gcr.io/google-samples/hello-app:osa-broken-missing';

export type Row = { check: string; status: 'OK' | 'BŁĄD' | 'NIE SPRAWDZONE'; evidence: string };
export type LiveDeps = {
  provider: CloudProvider;
  region: string;
  stateDir: string;
  /** Express na AWS wymaga co najmniej jednego zadania; Cloud Run może mieć 0. */
  min: 0 | 1;
  public: boolean;
  timeoutSec: number;
  pollMs: number;
  /** Ile razy pytać o HTTP, zanim uznać zmianę ruchu za nieudaną. */
  httpTries: number;
  /** Status HTTP usługi; 0 = brak odpowiedzi. */
  http: (url: string) => Promise<number>;
  /** Niezależny odczyt (CLI chmury), żeby adapter nie potwierdzał sam siebie. */
  names: (kind: 'service' | 'vm') => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  log: (text: string) => void;
  /** Komenda ręcznego usunięcia, pokazywana gdy sprzątanie zawiedzie. */
  manualDelete: (name: string) => string;
  signal?: AbortSignal;
};

export async function liveTest(deps: LiveDeps): Promise<Row[]> {
  const { provider, region, log, min, timeoutSec } = deps;
  const name = `osa-live-${randomBytes(4).toString('hex')}`;
  const target = { provider: provider.id, region, name };
  const ref = provider.resolve({ provider: provider.id, region, name, scope: null }, 'service');
  const engine = new Orchestrator({ store: new FileStore(deps.stateDir), providers: { [provider.id]: provider } as unknown as ProviderRegistry });
  const rows: Row[] = [];
  let createdBy: string | null = null;

  const record = (check: string, status: Row['status'], evidence: string) => {
    rows.push({ check, status, evidence });
    log(`[${status}] ${check}: ${evidence}`);
  };
  const ensure = (ok: boolean, text: string) => { if (!ok) throw new Error(text); };
  const alive = () => { if (deps.signal?.aborted) throw new Error('Przerwane przez użytkownika.'); };

  const run = async (steps: object[], expected: RunStatus, onCreate?: (run: Run) => void): Promise<Run> => {
    let current = await engine.create({ name: `live ${name}`, steps }, 'live-test');
    onCreate?.(current);
    let seen = 0;
    const deadline = Date.now() + (steps.length + 1) * timeoutSec * 1000;
    while (!isTerminal(current) && Date.now() < deadline) {
      alive();
      current = await engine.tick(current.id);
      for (const event of current.events.slice(seen)) log(`    ${event.text}`);
      seen = current.events.length;
      const waiting = current.steps.find((step) => step.status === 'WAITING_APPROVAL');
      if (waiting) current = await engine.approve(current.id, waiting.id, 'live-test');
      else if (!isTerminal(current)) await deps.sleep(deps.pollMs);
    }
    ensure(current.status === expected, `oczekiwano ${expected}, jest ${current.status}: ${current.steps.map((step) => `${step.id}: ${step.detail}`).join(' | ')}`);
    return current;
  };
  const read = async (): Promise<ServiceState> => {
    const state = await provider.getService(ref);
    if (!state) throw new Error('usługa nie istnieje');
    return state;
  };
  // Zmiana ruchu dociera do frontendu chmury z opóźnieniem, stąd odpytywanie.
  const http = async (label: string, ok: (status: number) => boolean): Promise<number> => {
    const { url } = await read();
    ensure(Boolean(url), 'usługa nie ma adresu URL');
    let status = 0;
    for (let index = 0; index < deps.httpTries; index += 1) {
      alive();
      status = await deps.http(url!);
      if (ok(status)) return status;
      await deps.sleep(deps.pollMs);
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
    ensure(JSON.stringify(ours) === JSON.stringify(theirs), `panel widzi ${ours.length}, CLI ${theirs.length}`);
    return `${ours.length} pozycji, lista zgodna z CLI`;
  };

  await check('Inwentarz VM', inventory('vm'));
  const lifecycle: Array<[string, () => Promise<string>]> = [
    ['Deploy + zatwierdzenie + skala', async () => {
      ensure(await provider.getService(ref) === null, 'nazwa testowa jest zajęta');
      await run([
        { id: 'deploy', action: 'deploy', ...target, image: IMAGE, port: 8080, min, max: 1, public: deps.public, timeoutSec },
        { id: 'zgoda', action: 'approval', dependsOn: ['deploy'] },
        { id: 'skala', action: 'scale', ...target, min, max: 2, timeoutSec, dependsOn: ['zgoda'] },
      ], 'SUCCEEDED', (created) => { createdBy = created.id; });
      const state = await read();
      ensure(state.image === IMAGE && state.max === 2, `obraz ${state.image}, max ${state.max}`);
      return `max 1 → 2, HTTP ${await http('po deployu', (status) => status === 200)}`;
    }],
    ['Inwentarz usług', inventory('service')],
    ['Stop', async () => {
      await run([{ id: 'stop', action: 'stop', ...target, timeoutSec }], 'SUCCEEDED');
      return `stan ${(await read()).status}, HTTP ${await http('po stopie', (status) => status >= 400 && status !== 401 && status !== 403)}`;
    }],
    ['Start', async () => {
      await run([{ id: 'start', action: 'start', ...target, timeoutSec }], 'SUCCEEDED');
      const state = await read();
      ensure(state.max === 2, `max ${state.max} zamiast 2`);
      return `stan ${state.status}, max 2 zachowane, HTTP ${await http('po starcie', (status) => status === 200)}`;
    }],
    ['Rollback błędnego obrazu', async () => {
      await run([{ id: 'zly-obraz', action: 'deploy', ...target, image: BROKEN_IMAGE, port: 8080, min, max: 1, retries: 0, timeoutSec }], 'ROLLED_BACK');
      const state = await read();
      ensure(state.image === IMAGE && state.max === 2 && state.status === 'RUNNING', `obraz ${state.image}, max ${state.max}, stan ${state.status}`);
      return `poprzedni obraz i skala przywrócone, HTTP ${await http('po rollbacku', (status) => status === 200)}`;
    }],
    ['Usunięcie', async () => {
      await run([{ id: 'usun', action: 'delete', ...target, confirm: name, timeoutSec }], 'SUCCEEDED');
      for (let index = 0; index < 20 && (await deps.names('service')).includes(name); index += 1) await deps.sleep(deps.pollMs);
      ensure(!(await deps.names('service')).includes(name), 'CLI nadal widzi usługę');
      return 'CLI potwierdza brak usługi';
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
      await remove(deps, ref);
      log(`Sprzątanie: usunięto ${name}.`);
    }
  } catch (error) {
    record('Sprzątanie', 'BŁĄD', `${errorText(error)}. Usuń ręcznie: ${deps.manualDelete(name)}`);
  }
  return rows;
}

async function remove(deps: Pick<LiveDeps, 'provider' | 'sleep' | 'pollMs' | 'timeoutSec'>, ref: ResourceRef): Promise<void> {
  await deps.provider.applyService(ref, { type: 'delete' });
  const deadline = Date.now() + deps.timeoutSec * 1000;
  while (await deps.provider.getService(ref)) {
    if (Date.now() > deadline) throw new Error('usługa nadal istnieje');
    await deps.sleep(deps.pollMs);
  }
}

/** Usuwa usługi po przerwanym teście: nazwa osa-live-* ORAZ znacznik runu orkiestratora. */
export async function removeLeftovers(deps: Pick<LiveDeps, 'provider' | 'sleep' | 'pollMs' | 'timeoutSec' | 'log'>): Promise<number> {
  const listing = await deps.provider.listServices();
  if (listing.errors.length) throw new Error(listing.errors.map((item) => item.message).join(' | '));
  const found = listing.items.filter((item) => /^osa-live-[0-9a-f]{8}$/.test(item.name) && item.createdByRun);
  for (const { provider, region, name, scope } of found) {
    deps.log(`Usuwam pozostałość po przerwanym teście: ${name}`);
    await remove(deps, { provider, region, name, scope });
  }
  return found.length;
}

export function report(rows: Row[], notCovered: string): void {
  console.log('\n| Sprawdzenie | Status | Dowód |\n| --- | --- | --- |');
  for (const row of rows) console.log(`| ${row.check} | ${row.status} | ${row.evidence.replace(/[|\n]/g, ' ')} |`);
  console.log(`\nNie objęte tym testem: ${notCovered}`);
  if (rows.some((row) => row.status !== 'OK')) process.exitCode = 1;
}

/** Ctrl+C przerywa test, ale pozwala mu posprzątać. */
export function abortOnInterrupt(): AbortSignal {
  const abort = new AbortController();
  process.on('SIGINT', () => { console.log('\nPrzerywam i sprzątam. Poczekaj...'); abort.abort(); });
  return abort.signal;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function httpStatus(url: string, headers: Record<string, string> = {}): Promise<number> {
  try {
    const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    await response.body?.cancel();
    return response.status;
  } catch { return 0; }
}
