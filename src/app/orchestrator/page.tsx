'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Run, StepState } from '@/lib/orchestrator/engine';
import type { ProviderId, ProviderStatus, ReadError, ServiceState, VmState } from '@/lib/orchestrator/types';
import styles from './orchestrator.module.css';

type Cloud = { status: ProviderStatus; services: ServiceState[]; vms: VmState[]; errors: ReadError[] };
type Inventory = { mode: 'LIVE' | 'EMULATOR'; store: string; readAt: number; clouds: Cloud[] };
type AuthConfig = { configured: boolean; clientId: string | null };
type Resource = ServiceState | VmState;
type Operation = 'scale' | 'start' | 'stop' | 'delete';
type GoogleAccountsId = {
  initialize(input: { client_id: string; callback: (response: { credential?: string }) => void }): void;
  renderButton(parent: HTMLElement, options: Record<string, string>): void;
};

declare global {
  interface Window { google?: { accounts: { id: GoogleAccountsId } } }
}

const ID_TOKEN_KEY = 'osa-cloud-architect-id-token-v01'; // wspólna sesja z Cloud Architect
const CLOUD_NAME: Record<ProviderId, string> = { gcp: 'Google Cloud', aws: 'AWS', azure: 'Azure' };
const ACTIVE = new Set(['RUNNING', 'ROLLING_BACK']);
const OPERATION_LABEL: Record<Operation, string> = { scale: 'Skaluj', start: 'Uruchom', stop: 'Zatrzymaj', delete: 'Usuń' };

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function tone(status: string): string {
  if (['RUNNING', 'SUCCEEDED', 'CONNECTED', 'DONE'].includes(status)) return styles.good;
  if (['FAILED', 'ERROR', 'ROLLBACK_FAILED'].includes(status)) return styles.bad;
  if (['PENDING', 'STARTING', 'WAITING_APPROVAL', 'ROLLING_BACK', 'ROLLED_BACK'].includes(status)) return styles.warn;
  return styles.idle;
}

function Badge({ value }: { value: string }) {
  return <span className={`${styles.badge} ${tone(value)}`}>{value.replace(/_/g, ' ')}</span>;
}

const resourceId = (item: Resource) => [item.provider, item.kind, item.region, item.scope, item.name].join('/');
const clockTime = (value: number) => new Date(value).toLocaleTimeString('pl-PL');

export default function OrchestratorPage() {
  const [token, setToken] = useState('');
  const [auth, setAuth] = useState<AuthConfig | null>(null);
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<ProviderId | 'all'>('all');
  const [pending, setPending] = useState<{ item: Resource; operation: Operation } | null>(null);
  const googleButton = useRef<HTMLDivElement | null>(null);

  const call = useCallback(async <T,>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`/api/orchestrator/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      cache: 'no-store',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null) as (T & { error?: string }) | null;
    if (!response.ok || !data) throw new HttpError(response.status, data?.error ?? `HTTP ${response.status}`);
    return data;
  }, [token]);

  const report = useCallback((cause: unknown) => {
    if (cause instanceof HttpError && cause.status === 401) {
      window.sessionStorage.removeItem(ID_TOKEN_KEY);
      setToken('');
      setInventory(null);
    }
    setError(cause instanceof Error ? cause.message : String(cause));
  }, []);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    try { setInventory(await call<Inventory>('inventory')); } catch (cause) { report(cause); } finally { setLoading(false); }
  }, [call, report]);

  const loadRuns = useCallback(async () => {
    try { setRuns((await call<{ runs: Run[] }>('runs')).runs); } catch (cause) { report(cause); }
  }, [call, report]);

  useEffect(() => {
    setToken(window.sessionStorage.getItem(ID_TOKEN_KEY) ?? '');
    fetch('/api/auth/config', { cache: 'no-store' }).then((response) => response.json()).then(setAuth).catch(report);
  }, [report]);

  // Bez logowania próbujemy tylko, gdy auth nie jest skonfigurowane: tak działa tryb emulatora.
  useEffect(() => {
    if (!auth || (!token && auth.configured)) return;
    setError(null);
    void loadInventory();
    void loadRuns();
  }, [auth, token, loadInventory, loadRuns]);

  useEffect(() => {
    if (!auth?.configured || !auth.clientId || token) return;
    const clientId = auth.clientId;
    const mount = () => {
      if (!window.google || !googleButton.current) return;
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: ({ credential }) => {
          if (!credential) return;
          window.sessionStorage.setItem(ID_TOKEN_KEY, credential);
          setToken(credential);
        },
      });
      googleButton.current.innerHTML = '';
      window.google.accounts.id.renderButton(googleButton.current, { theme: 'filled_black', size: 'large', text: 'signin_with', shape: 'pill' });
    };
    const existing = document.querySelector<HTMLScriptElement>('script[data-osa-google-identity]');
    if (existing) {
      if (window.google) mount(); else existing.addEventListener('load', mount, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.dataset.osaGoogleIdentity = 'true';
    script.addEventListener('load', mount, { once: true });
    document.head.appendChild(script);
  }, [auth, token]);

  // Otwarta karta napędza runy; bez niej robi to Cloud Scheduler.
  const activeIds = runs.filter((run) => ACTIVE.has(run.status)).map((run) => run.id).join(',');
  useEffect(() => {
    if (!activeIds) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const step = async () => {
      try {
        const updated = await Promise.all(activeIds.split(',').map((id) => call<Run>(`runs/${id}`, { command: 'tick' })));
        if (stopped) return;
        setRuns((current) => current.map((run) => updated.find((item) => item.id === run.id) ?? run));
        if (updated.some((run) => !ACTIVE.has(run.status))) void loadInventory();
      } catch (cause) { if (!stopped) report(cause); }
      if (!stopped) timer = setTimeout(step, 3000);
    };
    void step();
    return () => { stopped = true; clearTimeout(timer); };
  }, [activeIds, call, loadInventory, report]);

  async function submit(workflow: unknown): Promise<boolean> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const run = await call<Run>('runs', workflow);
      setRuns((current) => [run, ...current]);
      setNotice(`Uruchomiono „${run.name}”.`);
      return true;
    } catch (cause) { report(cause); return false; } finally { setBusy(false); }
  }

  async function command(id: string, body: object) {
    setError(null);
    try {
      const updated = await call<Run>(`runs/${id}`, body);
      setRuns((current) => current.map((run) => (run.id === id ? updated : run)));
    } catch (cause) { report(cause); }
  }

  const resources = useMemo<Resource[]>(() => (inventory?.clouds ?? [])
    .filter((cloud) => filter === 'all' || cloud.status.provider === filter)
    .flatMap((cloud) => [...cloud.services, ...cloud.vms]), [inventory, filter]);
  const readErrors = inventory?.clouds.flatMap((cloud) => cloud.errors.map((item) => ({ ...item, provider: cloud.status.provider }))) ?? [];

  return (
    <main className={styles.shell}>
      <header className={styles.top}>
        <div>
          <a href="/">← OSA Cloud Workspace</a>
          <h1>Multi-cloud Orchestrator</h1>
          <p>Jeden workflow, trzy chmury. Krok jest zielony dopiero, gdy provider potwierdzi stan.</p>
        </div>
        {inventory?.mode === 'EMULATOR' && <strong className={styles.emulator}>EMULATOR: to nie są prawdziwe chmury</strong>}
      </header>

      {auth && !auth.configured && !inventory && <p className={styles.note}>Logowanie NIEPOŁĄCZONE. Ustaw GOOGLE_CLIENT_ID i OSA_ADMIN_EMAIL.</p>}
      {auth?.configured && !token && <section className={styles.panel}><h2>Zaloguj się jako administrator</h2><div ref={googleButton} /></section>}
      <div aria-live="polite">
        {error && <p className={`${styles.note} ${styles.noteBad}`} role="alert">{error}</p>}
        {notice && <p className={styles.note}>{notice}</p>}
      </div>
      {loading && !inventory && <p className={styles.note}>Odczytuję chmury…</p>}

      {inventory && <>
        <section className={styles.clouds} aria-label="Połączenia">
          {inventory.clouds.map(({ status, services, vms }) => (
            <article key={status.provider} className={styles.panel}>
              <div className={styles.row}><h2>{CLOUD_NAME[status.provider]}</h2><Badge value={status.state} /></div>
              <p className={styles.muted}>{status.runtime} · {status.account ?? 'konto UNKNOWN'}</p>
              {status.state === 'CONNECTED' && <p>Usługi: {services.length} · VM: {vms.length}</p>}
              {status.error && <p className={styles.badText}>{status.error}</p>}
              {status.missing.length > 0 && <p className={styles.muted}>Brakuje: <code>{status.missing.join(', ')}</code></p>}
              {status.state === 'CONNECTED' && status.missingForDeploy.length > 0 && <p className={styles.muted}>Nowe usługi wymagają: <code>{status.missingForDeploy.join(', ')}</code></p>}
            </article>
          ))}
        </section>

        <Composer clouds={inventory.clouds.map((cloud) => cloud.status)} busy={busy} onSubmit={submit} />

        <section className={styles.panel}>
          <div className={styles.row}><h2>Runy</h2></div>
          {runs.length === 0 && <p className={styles.muted}>Brak runów. Uruchom pierwszy deploy powyżej.</p>}
          {runs.map((run, index) => <RunCard key={run.id} run={run} open={index === 0 || ACTIVE.has(run.status)} onCommand={command} />)}
        </section>

        <section className={styles.panel}>
          <div className={styles.row}>
            <h2>Zasoby</h2>
            <div className={styles.actions}>
              {(['all', 'gcp', 'aws', 'azure'] as const).map((id) => (
                <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{id === 'all' ? 'Wszystkie' : CLOUD_NAME[id]}</button>
              ))}
              <button onClick={() => void loadInventory()} disabled={loading}>{loading ? 'Odczyt…' : `Odśwież (${clockTime(inventory.readAt)})`}</button>
            </div>
          </div>
          {readErrors.map((item, index) => <p key={index} className={`${styles.note} ${styles.noteBad}`}>{CLOUD_NAME[item.provider]} / {item.source} / {item.scope}: {item.message}. Lista jest niepełna.</p>)}
          {resources.length === 0 && <p className={styles.muted}>{readErrors.length ? 'Zasoby UNKNOWN.' : 'Brak zasobów w połączonych chmurach.'}</p>}
          <ul className={styles.resources}>
            {resources.map((item) => (
              <li key={resourceId(item)}>
                <div className={styles.resource}>
                  <div className={styles.grow}>
                    <b>{item.kind === 'vm' ? item.displayName : item.name}</b>
                    <small>{CLOUD_NAME[item.provider]} · {item.region} · {item.kind === 'vm' ? `VM ${item.machineType}` : item.runtime}</small>
                    {item.kind === 'service' && <small>{item.image ?? 'obraz UNKNOWN'} · skala {item.min ?? '?'}–{item.max ?? '?'}</small>}
                    {item.kind === 'service' && item.url && <a href={item.url} target="_blank" rel="noreferrer">{item.url}</a>}
                    {item.kind === 'service' && item.failure && <small className={styles.badText}>{item.failure}</small>}
                  </div>
                  <Badge value={item.status} />
                  <ResourceActions item={item} onPick={(operation) => setPending({ item, operation })} />
                </div>
                {pending && resourceId(pending.item) === resourceId(item) && (
                  <Confirm key={pending.operation} item={item} operation={pending.operation} busy={busy} onClose={() => setPending(null)}
                    onSubmit={async (workflow) => { if (await submit(workflow)) setPending(null); }} />
                )}
              </li>
            ))}
          </ul>
        </section>
      </>}
    </main>
  );
}

function ResourceActions({ item, onPick }: { item: Resource; onPick: (operation: Operation) => void }) {
  if (item.kind === 'service' && item.readOnlyReason) return <small className={styles.muted}>Tylko odczyt. {item.readOnlyReason}</small>;
  const operations: Operation[] = item.status === 'STOPPED' ? ['start'] : item.status === 'RUNNING' ? (item.kind === 'vm' ? ['stop'] : ['scale', 'stop']) : [];
  if (item.kind === 'service') operations.push('delete');
  return <div className={styles.actions}>{operations.map((operation) => <button key={operation} onClick={() => onPick(operation)}>{OPERATION_LABEL[operation]}</button>)}</div>;
}

function Confirm({ item, operation, busy, onClose, onSubmit }: { item: Resource; operation: Operation; busy: boolean; onClose: () => void; onSubmit: (workflow: unknown) => void }) {
  const service = item.kind === 'service' ? item : null;
  const [min, setMin] = useState(service?.min ?? 0);
  const [max, setMax] = useState(service?.max ?? 1);
  const [typed, setTyped] = useState('');
  const action = item.kind === 'vm' ? `vm-${operation}` : operation;
  return (
    <form className={styles.confirm} onSubmit={(event) => {
      event.preventDefault();
      onSubmit({
        name: `${OPERATION_LABEL[operation]} ${item.kind === 'vm' ? item.displayName : item.name}`,
        rollbackOnFailure: operation !== 'delete',
        steps: [{
          id: operation, action, provider: item.provider, region: item.region, name: item.name, ...(item.scope ? { scope: item.scope } : {}),
          ...(operation === 'scale' ? { min, max } : {}), ...(operation === 'delete' ? { confirm: typed } : {}),
        }],
      });
    }}>
      {operation === 'scale' && <>
        <label>Min<input type="number" min={0} max={100} value={min} onChange={(event) => setMin(event.target.valueAsNumber || 0)} /></label>
        <label>Max<input type="number" min={1} max={100} value={max} onChange={(event) => setMax(event.target.valueAsNumber || 1)} /></label>
      </>}
      {operation === 'delete' && <label>Usunięcia nie da się cofnąć. Wpisz <b>{item.name}</b><input value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" /></label>}
      {operation === 'stop' && <span>{item.kind === 'vm' ? 'Maszyna' : 'Usługa'} przestanie działać do ponownego uruchomienia.</span>}
      {operation === 'start' && <span>Uruchomienie wznawia naliczanie kosztów.</span>}
      <button type="submit" className={operation === 'delete' ? styles.danger : styles.primary} disabled={busy || (operation === 'delete' && typed !== item.name)}>{OPERATION_LABEL[operation]}</button>
      <button type="button" onClick={onClose}>Anuluj</button>
    </form>
  );
}

function Composer({ clouds, busy, onSubmit }: { clouds: ProviderStatus[]; busy: boolean; onSubmit: (workflow: unknown) => Promise<boolean> }) {
  const [targets, setTargets] = useState<ProviderId[]>([]);
  const [regions, setRegions] = useState<Partial<Record<ProviderId, string>>>({});
  const [form, setForm] = useState({ name: '', image: '', port: 8080, min: 1, max: 2, path: '/', public: false, canary: true, verify: true, rollback: true });
  const [json, setJson] = useState<string | null>(null);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((current) => ({ ...current, [key]: value }));

  const workflow = useMemo(() => {
    const steps: object[] = [];
    let gate: string[] = [];
    targets.forEach((provider, index) => {
      const target = { provider, region: regions[provider] ?? clouds.find((cloud) => cloud.provider === provider)?.regions[0] ?? '', name: form.name };
      steps.push({ id: `deploy-${provider}`, action: 'deploy', ...target, image: form.image, port: form.port, min: form.min, max: form.max, public: form.public, dependsOn: gate });
      let last = `deploy-${provider}`;
      if (form.verify) { steps.push({ id: `verify-${provider}`, action: 'verify', ...target, path: form.path, dependsOn: [last] }); last = `verify-${provider}`; }
      if (form.canary && index === 0 && targets.length > 1) { steps.push({ id: 'zatwierdz', action: 'approval', dependsOn: [last] }); gate = ['zatwierdz']; }
    });
    return { name: `Deploy ${form.name}`, rollbackOnFailure: form.rollback, steps };
  }, [targets, regions, form, clouds]);

  return (
    <section className={styles.panel}>
      <div className={styles.row}>
        <h2>Nowy deploy</h2>
        <button onClick={() => { setJsonError(null); setJson(json === null ? JSON.stringify(workflow, null, 2) : null); }}>{json === null ? 'Edytuj jako JSON' : 'Wróć do formularza'}</button>
      </div>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (json === null) { void onSubmit(workflow); return; }
        let parsed: unknown;
        try { parsed = JSON.parse(json); } catch (cause) { setJsonError(cause instanceof Error ? cause.message : String(cause)); return; }
        setJsonError(null);
        void onSubmit(parsed);
      }}>
        {json !== null ? <label>Workflow<textarea rows={18} spellCheck={false} value={json} onChange={(event) => setJson(event.target.value)} /></label> : <>
          <fieldset className={styles.targets}>
            <legend>Cele, w kolejności zaznaczenia</legend>
            {clouds.map((cloud) => {
              const available = cloud.state === 'CONNECTED' && cloud.regions.length > 0;
              const checked = targets.includes(cloud.provider);
              return (
                <div key={cloud.provider}>
                  <label className={styles.check}>
                    <input type="checkbox" disabled={!available} checked={checked} onChange={() => setTargets(checked ? targets.filter((id) => id !== cloud.provider) : [...targets, cloud.provider])} />
                    {CLOUD_NAME[cloud.provider]}{checked && ` (${targets.indexOf(cloud.provider) + 1})`}{!available && ' (niedostępne)'}
                  </label>
                  {available && <select aria-label={`Region ${CLOUD_NAME[cloud.provider]}`} value={regions[cloud.provider] ?? cloud.regions[0]} onChange={(event) => setRegions({ ...regions, [cloud.provider]: event.target.value })}>
                    {cloud.regions.map((region) => <option key={region}>{region}</option>)}
                  </select>}
                </div>
              );
            })}
          </fieldset>
          <div className={styles.fields}>
            <label>Nazwa usługi<input required value={form.name} onChange={(event) => set('name', event.target.value)} placeholder="osa-api" pattern="[a-z][a-z0-9\-]{0,30}[a-z0-9]" title="2–32 znaki: małe litery, cyfry, myślniki" /></label>
            <label className={styles.wide}>Obraz z tagiem lub digestem<input required value={form.image} onChange={(event) => set('image', event.target.value)} placeholder="ghcr.io/owner/app:1.0.0" /></label>
            <label>Port<input type="number" min={1} max={65535} value={form.port} onChange={(event) => set('port', event.target.valueAsNumber || 0)} /></label>
            <label>Min<input type="number" min={0} max={100} value={form.min} onChange={(event) => set('min', event.target.valueAsNumber || 0)} /></label>
            <label>Max<input type="number" min={1} max={100} value={form.max} onChange={(event) => set('max', event.target.valueAsNumber || 0)} /></label>
            {form.verify && <label>Ścieżka testu<input value={form.path} onChange={(event) => set('path', event.target.value)} /></label>}
          </div>
          <div className={styles.checks}>
            <label className={styles.check}><input type="checkbox" checked={form.public} onChange={(event) => set('public', event.target.checked)} />Nowa usługa publiczna</label>
            <label className={styles.check}><input type="checkbox" checked={form.verify} onChange={(event) => set('verify', event.target.checked)} />Sprawdź HTTP 200</label>
            <label className={styles.check}><input type="checkbox" checked={form.canary} onChange={(event) => set('canary', event.target.checked)} />Zatwierdzenie po pierwszej chmurze</label>
            <label className={styles.check}><input type="checkbox" checked={form.rollback} onChange={(event) => set('rollback', event.target.checked)} />Wycofaj wszystko przy błędzie</label>
          </div>
          {form.verify && !form.public && <p className={styles.muted}>Test HTTP wychodzi z panelu bez logowania. Prywatna usługa odpowie zwykle 403 albo będzie nieosiągalna.</p>}
        </>}
        {jsonError && <p className={styles.badText} role="alert">Nieprawidłowy JSON: {jsonError}</p>}
        <button type="submit" className={styles.primary} disabled={busy || (json === null && targets.length === 0)}>{busy ? 'Uruchamiam…' : json === null ? `Wdróż (chmury: ${targets.length})` : 'Uruchom workflow'}</button>
      </form>
    </section>
  );
}

function RunCard({ run, open, onCommand }: { run: Run; open: boolean; onCommand: (id: string, body: object) => void }) {
  return (
    <details className={styles.run} open={open}>
      <summary><b>{run.name}</b><small>{new Date(run.createdAt).toLocaleString('pl-PL')} · {run.actor}</small><Badge value={run.status} /></summary>
      <ol className={styles.steps}>{run.steps.map((step) => <Step key={step.id} step={step} runActive={run.status === 'RUNNING' && !run.cancelRequestedBy} onApprove={() => onCommand(run.id, { command: 'approve', stepId: step.id })} />)}</ol>
      {run.status === 'RUNNING' && (run.cancelRequestedBy
        ? <p className={styles.muted}>Anulowanie: czekam na zakończenie trwających kroków.</p>
        : <button onClick={() => onCommand(run.id, { command: 'cancel' })}>{run.rollbackOnFailure ? 'Anuluj i wycofaj zmiany' : 'Anuluj'}</button>)}
      <details><summary>Dziennik ({run.events.length})</summary><ul className={styles.log}>{run.events.map((event, index) => <li key={index}><time>{clockTime(event.at)}</time> {event.text}</li>)}</ul></details>
    </details>
  );
}

function Step({ step, runActive, onApprove }: { step: StepState; runActive: boolean; onApprove: () => void }) {
  return (
    <li>
      <div className={styles.grow}>
        <b>{step.id}</b>
        <small>{step.action}{step.provider && ` · ${CLOUD_NAME[step.provider]} · ${step.region} · ${step.name}`}{step.dependsOn.length > 0 && ` · po: ${step.dependsOn.join(', ')}`}{step.attempt > 1 && ` · próba ${step.attempt}`}</small>
        {step.detail && <small>{step.detail}</small>}
        {step.compensation && <small>Rollback: {step.compensation.status}{step.compensation.detail && `. ${step.compensation.detail}`}</small>}
      </div>
      {step.status === 'WAITING_APPROVAL' && runActive && <button className={styles.primary} onClick={onApprove}>Zatwierdź</button>}
      <Badge value={step.status} />
    </li>
  );
}
