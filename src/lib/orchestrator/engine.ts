import { randomBytes } from 'node:crypto';
import { assertNoResourceRace, parseWorkflow, resourceKey, SpecError, type StepSpec } from './spec.ts';
import { ConflictError, type StateStore } from './store.ts';
import {
  ProviderError, errorText,
  type ProviderRegistry, type ResourceRef, type ServiceOperation, type ServiceState, type VmState,
} from './types.ts';

export type RunStatus = 'RUNNING' | 'ROLLING_BACK' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'ROLLED_BACK' | 'ROLLBACK_FAILED';
export type StepStatus = 'PENDING' | 'STARTING' | 'RUNNING' | 'WAITING_APPROVAL' | 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
export type CompensationStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';

export type StepState = StepSpec & {
  status: StepStatus;
  attempt: number;
  startedAt: number | null;
  finishedAt: number | null;
  notBefore: number;
  detail: string | null;
  url: string | null;
  token: string | null;
  /** Stan zasobu zapisany przed pierwszą zmianą. null + mutated = zasób nie istniał. */
  snapshot: ServiceState | VmState | null;
  snapshotTaken: boolean;
  /** Ustawiane PRZED wywołaniem API: po awarii wiemy, że zmiana mogła dojść do chmury. */
  mutated: boolean;
  approvedBy: string | null;
  compensation: { status: CompensationStatus; attempt: number; startedAt: number | null; notBefore: number; detail: string | null } | null;
};

export type Run = {
  id: string;
  name: string;
  actor: string;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  status: RunStatus;
  rollbackOnFailure: boolean;
  cancelRequestedBy: string | null;
  steps: StepState[];
  events: Array<{ at: number; text: string }>;
  lease: { owner: string; until: number } | null;
};

type Lock = { runId: string; at: number };
export type EngineDeps = {
  store: StateStore;
  providers: ProviderRegistry;
  now?: () => number;
  fetchUrl?: (url: string) => Promise<number>;
};

// Dłuższe niż najgorszy łańcuch wywołań jednego kroku; odnawiane przy każdym zapisie.
const LEASE_MS = 180_000;
const COMPENSATION_ATTEMPTS = 3;
const MAX_EVENTS = 200;
const TERMINAL = new Set<RunStatus>(['SUCCEEDED', 'FAILED', 'CANCELLED', 'ROLLED_BACK', 'ROLLBACK_FAILED']);
const RUN_ID = /^[a-z0-9]{9}-[a-f0-9]{12}$/;

export const isTerminal = (run: Run): boolean => TERMINAL.has(run.status);
export class NotFoundError extends Error {}
export class BusyError extends Error {}

const backoff = (attempt: number): number => Math.min(60_000, 2_000 * 2 ** attempt);
const refOf = (step: StepSpec): ResourceRef => ({ provider: step.provider!, region: step.region!, name: step.name!, scope: step.scope });
const isVm = (step: StepSpec): boolean => step.action === 'vm-start' || step.action === 'vm-stop';

async function defaultFetchUrl(url: string): Promise<number> {
  const response = await fetch(url, { redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(8_000) });
  await response.body?.cancel();
  return response.status;
}

export class Orchestrator {
  readonly store: StateStore;
  readonly providers: ProviderRegistry;
  private readonly now: () => number;
  private readonly fetchUrl: (url: string) => Promise<number>;

  constructor(deps: EngineDeps) {
    this.store = deps.store;
    this.providers = deps.providers;
    this.now = deps.now ?? Date.now;
    this.fetchUrl = deps.fetchUrl ?? defaultFetchUrl;
  }

  // ---------- API ----------

  async create(raw: unknown, actor: string): Promise<Run> {
    const spec = parseWorkflow(raw);
    for (const step of spec.steps) {
      if (!step.provider) continue;
      // Pełny ref (np. domyślny klaster) musi być znany przed blokadami, inaczej alias omija blokadę.
      const ref = this.providers[step.provider].resolve(refOf(step), isVm(step) ? 'vm' : 'service');
      step.region = ref.region;
      step.scope = ref.scope;
    }
    assertNoResourceRace(spec.steps);

    const now = this.now();
    // Odwrócony czas: listowanie leksykograficzne daje najnowsze runy jako pierwsze.
    const id = `${(36 ** 9 - 1 - now).toString(36).padStart(9, '0')}-${randomBytes(6).toString('hex')}`;
    const run: Run = {
      id, name: spec.name, actor, createdAt: now, updatedAt: now, finishedAt: null, status: 'RUNNING',
      rollbackOnFailure: spec.rollbackOnFailure, cancelRequestedBy: null, lease: null, events: [],
      steps: spec.steps.map((step) => ({
        ...step, status: 'PENDING', attempt: 0, startedAt: null, finishedAt: null, notBefore: 0, detail: null, url: null,
        token: null, snapshot: null, snapshotTaken: false, mutated: false, approvedBy: null, compensation: null,
      })),
    };
    this.log(run, `Run utworzony przez ${actor}.`);

    const keys = this.lockKeys(run);
    const taken: string[] = [];
    try {
      for (const key of keys) { await this.lock(key, id); taken.push(key); }
      await this.store.put(`active/${id}`, { at: now }, null);
      await this.store.put(`runs/${id}`, run, null);
    } catch (error) {
      for (const key of taken) await this.unlock(key, id);
      const marker = await this.store.get(`active/${id}`).catch(() => null);
      if (marker) await this.store.remove(`active/${id}`, marker.version).catch(() => undefined);
      throw error;
    }
    return run;
  }

  async get(id: string): Promise<Run> {
    const found = RUN_ID.test(id) ? await this.store.get<Run>(`runs/${id}`) : null;
    if (!found) throw new NotFoundError(`Run ${id} nie istnieje.`);
    return found.value;
  }

  async list(limit = 25): Promise<Run[]> {
    const keys = await this.store.keys('runs', limit);
    const runs = await Promise.all(keys.map((key) => this.store.get<Run>(key)));
    return runs.flatMap((item) => (item ? [item.value] : []));
  }

  approve(id: string, stepId: string, actor: string): Promise<Run> {
    return this.command(id, async (run) => {
      const step = run.steps.find((item) => item.id === stepId);
      if (!step) throw new NotFoundError(`Krok ${stepId} nie istnieje.`);
      if (step.status !== 'WAITING_APPROVAL' || run.status !== 'RUNNING' || run.cancelRequestedBy) throw new SpecError(`Krok ${stepId} nie czeka na zatwierdzenie.`);
      step.approvedBy = actor;
      this.finish(run, step, 'SUCCEEDED', `Zatwierdzone przez ${actor}.`);
    });
  }

  cancel(id: string, actor: string): Promise<Run> {
    return this.command(id, async (run) => {
      if (run.status !== 'RUNNING') throw new SpecError(`Nie można anulować runu w stanie ${run.status}.`);
      if (run.cancelRequestedBy) return;
      run.cancelRequestedBy = actor;
      this.log(run, `Anulowanie zlecone przez ${actor}. Trwające kroki zostaną doprowadzone do końca.`);
    });
  }

  /** Jeden przebieg. Bezpieczny do wołania równolegle: drugi wołający dostaje bieżący stan. */
  async tick(id: string): Promise<Run> {
    const current = await this.get(id);
    if (isTerminal(current)) { await this.release(current); return current; }
    const session = await this.acquire(id);
    if (!session) return this.get(id);
    try {
      await this.advance(session);
    } catch (error) {
      if (error instanceof ConflictError) return this.get(id); // ktoś przejął dzierżawę
      throw error;
    } finally {
      await session.release();
    }
    if (isTerminal(session.run)) await this.release(session.run);
    return session.run;
  }

  async tickAll(limit = 50): Promise<Array<{ id: string; status: RunStatus | 'ERROR'; error?: string }>> {
    const results: Array<{ id: string; status: RunStatus | 'ERROR'; error?: string }> = [];
    for (const key of await this.store.keys('active', limit)) {
      const id = key.slice('active/'.length);
      try {
        results.push({ id, status: (await this.tick(id)).status });
      } catch (error) {
        const marker = await this.store.get<{ at: number }>(key);
        // Znacznik bez runu = awaria w trakcie create(). Chwila zapasu na trwający zapis.
        if (error instanceof NotFoundError && marker && this.now() - marker.value.at > 60_000) await this.store.remove(key, marker.version);
        results.push({ id, status: 'ERROR', error: errorText(error) });
      }
    }
    return results;
  }

  // ---------- blokady i dzierżawa ----------

  private lockKeys(run: Pick<Run, 'steps'>): string[] {
    return [...new Set(run.steps.map(resourceKey).filter((key): key is string => key !== null))].sort().map((key) => `locks/${key}`);
  }

  private async lock(key: string, runId: string): Promise<void> {
    const existing = await this.store.get<Lock>(key);
    if (existing) {
      const owner = await this.store.get<Run>(`runs/${existing.value.runId}`);
      const stale = owner ? isTerminal(owner.value) : this.now() - existing.value.at > 60_000;
      if (!stale) throw new BusyError(`Zasób ${key.slice(6)} jest zajęty przez run ${existing.value.runId}.`);
    }
    try {
      await this.store.put<Lock>(key, { runId, at: this.now() }, existing?.version ?? null);
    } catch (error) {
      if (error instanceof ConflictError) throw new BusyError(`Zasób ${key.slice(6)} właśnie zajął inny run.`);
      throw error;
    }
  }

  private async unlock(key: string, runId: string): Promise<void> {
    const existing = await this.store.get<Lock>(key);
    if (existing?.value.runId === runId) await this.store.remove(key, existing.version).catch((error) => { if (!(error instanceof ConflictError)) throw error; });
  }

  private async release(run: Run): Promise<void> {
    const marker = await this.store.get(`active/${run.id}`);
    if (!marker) return; // znacznik znika jako ostatni, więc jego brak = wszystko zwolnione
    for (const key of this.lockKeys(run)) await this.unlock(key, run.id);
    await this.store.remove(`active/${run.id}`, marker.version).catch((error) => { if (!(error instanceof ConflictError)) throw error; });
  }

  private async acquire(id: string) {
    const found = await this.store.get<Run>(`runs/${id}`);
    if (!found) throw new NotFoundError(`Run ${id} nie istnieje.`);
    const run = found.value;
    let version = found.version;
    const owner = randomBytes(8).toString('hex');
    if (run.lease && run.lease.until > this.now()) return null;

    const save = async () => {
      run.updatedAt = this.now();
      version = await this.store.put(`runs/${id}`, run, version);
    };
    run.lease = { owner, until: this.now() + LEASE_MS };
    try { await save(); } catch (error) {
      if (error instanceof ConflictError) return null;
      throw error;
    }
    return {
      run,
      save: async () => { run.lease = { owner, until: this.now() + LEASE_MS }; await save(); },
      release: async () => {
        run.lease = null;
        try { await save(); } catch (error) { if (!(error instanceof ConflictError)) throw error; }
      },
    };
  }

  private async command(id: string, change: (run: Run) => Promise<void>): Promise<Run> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const session = await this.acquire(id);
      if (session) {
        try { await change(session.run); await session.save(); } finally { await session.release(); }
        return session.run;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new BusyError('Run jest właśnie przetwarzany. Spróbuj ponownie za chwilę.');
  }

  // ---------- maszyna stanów ----------

  private log(run: Run, text: string): void {
    run.events.push({ at: this.now(), text });
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
  }

  private finish(run: Run, step: StepState, status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED', detail: string): void {
    step.status = status;
    step.finishedAt = this.now();
    step.detail = detail;
    this.log(run, `${step.id}: ${status}. ${detail}`);
  }

  private async advance(session: { run: Run; save: () => Promise<void> }): Promise<void> {
    const { run, save } = session;
    if (run.status === 'ROLLING_BACK') return this.rollback(session);

    const halted = () => Boolean(run.cancelRequestedBy) || run.steps.some((step) => step.status === 'FAILED');
    for (const step of run.steps) {
      if (step.status === 'RUNNING') await this.poll(run, step);
      // STARTING przy świeżej dzierżawie = proces padł w trakcie zlecania. Operacje są deklaratywne, więc ponawiamy.
      else if (step.status === 'STARTING') await this.begin(run, step, save);
      else if (step.status === 'WAITING_APPROVAL' && this.expired(step)) this.finish(run, step, 'FAILED', 'Upłynął czas na zatwierdzenie.');
      else continue;
      await save();
    }
    for (const step of run.steps) {
      if (halted()) break;
      const ready = step.status === 'PENDING' && this.now() >= step.notBefore
        && step.dependsOn.every((id) => run.steps.find((item) => item.id === id)?.status === 'SUCCEEDED');
      if (!ready) continue;
      await this.begin(run, step, save);
      await save();
    }

    if (halted()) {
      for (const step of run.steps) {
        if (step.status === 'PENDING' || step.status === 'WAITING_APPROVAL') this.finish(run, step, 'SKIPPED', 'Run zatrzymany.');
      }
      // Wycofujemy dopiero, gdy nic nie jest w locie; inaczej cofalibyśmy stan, który chmura jeszcze zmienia.
      if (run.steps.some((step) => step.status === 'RUNNING' || step.status === 'STARTING')) return save();
      const changed = run.steps.filter((step) => step.mutated);
      if (run.rollbackOnFailure && changed.length) {
        for (const step of changed) step.compensation = { status: 'PENDING', attempt: 0, startedAt: null, notBefore: 0, detail: null };
        run.status = 'ROLLING_BACK';
        this.log(run, `Wycofywanie ${changed.length} zmian.`);
        await save();
        return this.rollback(session);
      }
      return this.close(run, run.cancelRequestedBy ? 'CANCELLED' : 'FAILED', save);
    }
    if (run.steps.every((step) => step.status === 'SUCCEEDED')) return this.close(run, 'SUCCEEDED', save);
  }

  private async close(run: Run, status: RunStatus, save: () => Promise<void>): Promise<void> {
    run.status = status;
    run.finishedAt = this.now();
    this.log(run, `Run zakończony: ${status}.`);
    await save();
  }

  private expired(step: StepState): boolean {
    return step.startedAt !== null && this.now() - step.startedAt > step.timeoutSec * 1000;
  }

  private retryOrFail(run: Run, step: StepState, error: unknown): void {
    const retryable = !(error instanceof ProviderError) || error.retryable;
    if (retryable && step.attempt <= step.retries) {
      step.status = 'PENDING';
      step.notBefore = this.now() + backoff(step.attempt);
      step.detail = `Próba ${step.attempt}: ${errorText(error)}`;
      this.log(run, `${step.id}: ponowienie. ${step.detail}`);
    } else this.finish(run, step, 'FAILED', errorText(error));
  }

  private async begin(run: Run, step: StepState, save: () => Promise<void>): Promise<void> {
    if (step.status !== 'STARTING') {
      step.attempt += 1;
      step.startedAt = this.now();
      step.token = null;
    }
    if (step.action === 'approval') {
      step.status = 'WAITING_APPROVAL';
      step.detail = 'Czeka na zatwierdzenie.';
      this.log(run, `${step.id}: czeka na zatwierdzenie.`);
      return;
    }
    if (step.action === 'verify') { step.status = 'RUNNING'; return this.poll(run, step); }

    const provider = this.providers[step.provider!];
    const ref = refOf(step);
    try {
      if (!step.snapshotTaken) {
        const before = isVm(step) ? await provider.getVm(ref) : await provider.getService(ref);
        this.precondition(step, before);
        step.snapshot = before;
        step.snapshotTaken = true;
      }
      step.mutated = true;
      step.status = 'STARTING';
      step.detail = 'Zlecam zmianę.';
      await save();
      if (isVm(step)) await provider.setVmPower(ref, step.action === 'vm-start' ? 'start' : 'stop');
      else step.token = await provider.applyService(ref, this.operation(run, step));
      step.status = 'RUNNING';
      step.detail = 'Zlecone. Czekam na potwierdzenie stanu przez providera.';
      this.log(run, `${step.id}: zlecono ${step.action} ${step.provider}/${step.region}/${step.name}.`);
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      this.retryOrFail(run, step, error);
    }
  }

  private precondition(step: StepState, before: ServiceState | VmState | null): void {
    if (!before) {
      if (step.action === 'deploy') return;
      throw new ProviderError(`${step.name} nie istnieje w ${step.provider}/${step.region}.`);
    }
    if (before.kind === 'vm') return;
    if (before.readOnlyReason) throw new ProviderError(`Zmiana zablokowana: ${before.readOnlyReason}`);
    if (before.status === 'STOPPED' && (step.action === 'deploy' || step.action === 'scale')) {
      throw new ProviderError('Usługa jest zatrzymana. Dodaj wcześniej krok "start".');
    }
  }

  private operation(run: Run, step: StepState): ServiceOperation {
    switch (step.action) {
      case 'deploy': return { type: 'deploy', image: step.image!, port: step.port, min: step.min, max: step.max, public: step.public, runId: run.id };
      case 'scale': return { type: 'scale', min: step.min, max: step.max };
      case 'start': case 'stop': case 'delete': return { type: step.action };
      default: throw new Error(`Akcja ${step.action} nie zmienia usługi.`);
    }
  }

  private async poll(run: Run, step: StepState): Promise<void> {
    try {
      const provider = this.providers[step.provider!];
      const ref = refOf(step);
      if (step.action === 'verify') {
        const state = await provider.getService(ref);
        if (!state?.url) throw new ProviderError('Usługa nie ma jeszcze adresu URL.', { retryable: true });
        const target = new URL(step.path, state.url);
        if (target.origin !== new URL(state.url).origin) throw new ProviderError('Ścieżka wychodzi poza adres usługi.');
        step.url = target.toString();
        const status = await this.fetchUrl(step.url);
        if (status === step.expectStatus) this.finish(run, step, 'SUCCEEDED', `GET ${step.url} → ${status}`);
        else step.detail = `GET ${step.url} → ${status}, oczekiwano ${step.expectStatus}`;
      } else if (isVm(step)) {
        const wanted = step.action === 'vm-start' ? 'RUNNING' : 'STOPPED';
        const vm = await provider.getVm(ref);
        if (!vm) throw new ProviderError('Maszyna zniknęła w trakcie operacji.');
        step.detail = `Stan: ${vm.status}`;
        if (vm.status === wanted) this.finish(run, step, 'SUCCEEDED', `Provider potwierdza ${wanted}.`);
      } else {
        const state = await provider.getService(ref, step.token);
        const result = matches(this.operation(run, step), state);
        step.url = state?.url ?? null;
        step.detail = result.detail;
        if (result.done) this.finish(run, step, 'SUCCEEDED', result.detail);
        else if (state?.failure) return this.retryOrFail(run, step, new ProviderError(state.failure, { retryable: true }));
      }
    } catch (error) {
      if (error instanceof ProviderError && !error.retryable) return this.finish(run, step, 'FAILED', errorText(error));
      step.detail = errorText(error); // chwilowy błąd odczytu nie przesądza o wyniku zmiany
    }
    // Przekroczenie czasu nie jest ponawiane: zmiana może nadal trwać po stronie chmury.
    if (step.status === 'RUNNING' && this.expired(step)) this.finish(run, step, 'FAILED', `Przekroczono ${step.timeoutSec} s. Ostatni stan: ${step.detail}`);
  }

  // ---------- wycofywanie ----------

  private async rollback({ run, save }: { run: Run; save: () => Promise<void> }): Promise<void> {
    for (const step of [...run.steps].reverse()) {
      const compensation = step.compensation;
      if (!compensation || compensation.status === 'DONE' || compensation.status === 'FAILED') continue;
      if (this.now() < compensation.notBefore) return;
      await this.compensate(run, step, compensation, save);
      await save();
      // Ściśle po kolei: następne cofnięcie dopiero, gdy to jest potwierdzone.
      if ((compensation.status as CompensationStatus) === 'PENDING' || (compensation.status as CompensationStatus) === 'RUNNING') return;
    }
    const failed = run.steps.some((step) => step.compensation?.status === 'FAILED');
    await this.close(run, failed ? 'ROLLBACK_FAILED' : 'ROLLED_BACK', save);
  }

  private async compensate(run: Run, step: StepState, compensation: NonNullable<StepState['compensation']>, save: () => Promise<void>): Promise<void> {
    const provider = this.providers[step.provider!];
    const ref = refOf(step);
    const settle = (status: 'DONE' | 'FAILED', detail: string) => {
      compensation.status = status;
      compensation.detail = detail;
      this.log(run, `${step.id}: rollback ${status}. ${detail}`);
    };
    try {
      if (isVm(step)) {
        const before = (step.snapshot as VmState).status;
        if (before !== 'RUNNING' && before !== 'STOPPED') return settle('FAILED', `Stan sprzed zmiany był ${before}; nie wiadomo, do czego wrócić.`);
        const vm = await provider.getVm(ref);
        if (vm?.status === before) return settle('DONE', `Przywrócono ${before}.`);
        if (compensation.status === 'PENDING') {
          await this.markCompensating(compensation, save);
          await provider.setVmPower(ref, before === 'RUNNING' ? 'start' : 'stop');
        }
      } else {
        const undo = this.undo(run, step);
        if (typeof undo === 'string') return settle('FAILED', undo);
        const state = await provider.getService(ref);
        if (undo.type === 'delete' && state && state.createdByRun !== run.id) return settle('FAILED', 'Usługa nie nosi znacznika tego runu, więc jej nie usuwam.');
        const result = matches(undo, state);
        if (result.done) return settle('DONE', result.detail);
        compensation.detail = result.detail;
        if (compensation.status === 'PENDING') {
          await this.markCompensating(compensation, save);
          await provider.applyService(ref, undo);
        } else if (state?.failure) throw new ProviderError(state.failure, { retryable: true });
      }
      if (compensation.startedAt !== null && this.now() - compensation.startedAt > step.timeoutSec * 1000) {
        settle('FAILED', `Rollback przekroczył ${step.timeoutSec} s. ${compensation.detail ?? ''}`);
      }
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      if (compensation.attempt >= COMPENSATION_ATTEMPTS || (error instanceof ProviderError && !error.retryable)) return settle('FAILED', errorText(error));
      if (compensation.status === 'PENDING') compensation.attempt += 1;
      compensation.status = 'PENDING';
      compensation.notBefore = this.now() + backoff(compensation.attempt);
      compensation.detail = errorText(error);
    }
  }

  private async markCompensating(compensation: NonNullable<StepState['compensation']>, save: () => Promise<void>): Promise<void> {
    compensation.status = 'RUNNING';
    compensation.attempt += 1;
    compensation.startedAt ??= this.now();
    await save();
  }

  /** Operacja przywracająca stan ze snapshotu albo powód, dla którego to niemożliwe. */
  private undo(run: Run, step: StepState): ServiceOperation | string {
    const before = step.snapshot as ServiceState | null;
    if (step.action === 'delete') return 'Usunięcia nie da się cofnąć.';
    if (!before) return { type: 'delete' };
    if (step.action === 'start' || step.action === 'stop') {
      if (before.status === 'STOPPED') return { type: 'stop' };
      return before.status === 'RUNNING' ? { type: 'start' } : `Stan sprzed zmiany był ${before.status}.`;
    }
    if (before.min === null || before.max === null) return 'Snapshot nie zawiera skali.';
    if (step.action === 'scale') return { type: 'scale', min: before.min, max: before.max };
    if (!before.image || before.port === null) return 'Snapshot nie zawiera obrazu lub portu.';
    return { type: 'deploy', image: before.image, port: before.port, min: before.min, max: before.max, public: false, runId: run.id };
  }
}

/** Jedyne miejsce, które decyduje „zrobione”: porównuje stan odczytany z chmury z żądanym. */
export function matches(operation: ServiceOperation, state: ServiceState | null): { done: boolean; detail: string } {
  if (operation.type === 'delete') return state ? { done: false, detail: `Usuwanie: ${state.status}` } : { done: true, detail: 'Provider potwierdza brak zasobu.' };
  if (!state) return { done: false, detail: 'Provider nie widzi jeszcze usługi.' };
  if (!state.settled) return { done: false, detail: `Stan: ${state.status}` };
  if (operation.type === 'start' || operation.type === 'stop') {
    const wanted = operation.type === 'start' ? 'RUNNING' : 'STOPPED';
    return { done: state.status === wanted, detail: `Stan: ${state.status}` };
  }
  if (state.min !== operation.min || state.max !== operation.max) return { done: false, detail: `Skala ${state.min}–${state.max}, żądana ${operation.min}–${operation.max}` };
  if (operation.type === 'scale') return { done: true, detail: `Skala ${state.min}–${state.max}` };
  if (state.image !== operation.image) return { done: false, detail: `Obraz ${state.image ?? 'UNKNOWN'}, żądany ${operation.image}` };
  if (state.port !== operation.port) return { done: false, detail: `Port ${state.port}, żądany ${operation.port}` };
  return { done: true, detail: `Gotowa rewizja ${state.revision ?? 'UNKNOWN'}` };
}
