import { PROVIDER_IDS, type ProviderId } from './types.ts';

export const ACTIONS = ['deploy', 'scale', 'start', 'stop', 'delete', 'vm-start', 'vm-stop', 'verify', 'approval'] as const;
export type Action = (typeof ACTIONS)[number];

export type StepSpec = {
  id: string;
  action: Action;
  dependsOn: string[];
  retries: number;
  timeoutSec: number;
  provider: ProviderId | null;
  region: string | null;
  name: string | null;
  scope: string | null;
  image: string | null;
  port: number;
  min: number;
  max: number;
  public: boolean;
  path: string;
  expectStatus: number;
};

export type WorkflowSpec = { name: string; rollbackOnFailure: boolean; steps: StepSpec[] };

export class SpecError extends Error {
  constructor(message: string) { super(message); this.name = 'SpecError'; }
}

const MAX_STEPS = 20;
const MAX_INSTANCES = 100;
const STEP_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const REGION = /^[a-z][a-z0-9-]{1,39}$/;
// Część wspólna reguł Cloud Run (63), ECS (255) i Container Apps (32, bez "--").
const SERVICE_NAME = /^[a-z](?:[a-z0-9]|-(?!-)){0,30}[a-z0-9]$/;
const VM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9._()-]{0,89}$/;
const IMAGE = /^[a-z0-9][A-Za-z0-9._:/-]{0,400}?(?::([A-Za-z0-9_][A-Za-z0-9._-]{0,127})|@sha256:[a-f0-9]{64})$/;

type Input = Record<string, unknown>;

function object(value: unknown, label: string): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SpecError(`${label}: oczekiwano obiektu.`);
  return value as Input;
}

function text(input: Input, key: string, pattern: RegExp, label: string): string {
  const value = input[key];
  if (typeof value !== 'string' || !pattern.test(value)) throw new SpecError(`${label}: nieprawidłowe pole "${key}".`);
  return value;
}

function integer(input: Input, key: string, fallback: number | null, min: number, max: number, label: string): number {
  const value = input[key] ?? fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new SpecError(`${label}: "${key}" musi być liczbą całkowitą ${min}–${max}.`);
  }
  return value;
}

function flag(input: Input, key: string, fallback: boolean, label: string): boolean {
  const value = input[key] ?? fallback;
  if (typeof value !== 'boolean') throw new SpecError(`${label}: "${key}" musi być true/false.`);
  return value;
}

const COMMON = ['id', 'action', 'dependsOn', 'retries', 'timeoutSec'];
const TARGET = ['provider', 'region', 'name', 'scope'];
const FIELDS: Record<Action, string[]> = {
  deploy: [...TARGET, 'image', 'port', 'min', 'max', 'public'],
  scale: [...TARGET, 'min', 'max'],
  start: TARGET,
  stop: TARGET,
  delete: [...TARGET, 'confirm'],
  'vm-start': TARGET,
  'vm-stop': TARGET,
  verify: [...TARGET, 'path', 'expectStatus'],
  approval: [],
};

function parseStep(raw: unknown, index: number): StepSpec {
  const input = object(raw, `Krok ${index + 1}`);
  const id = text(input, 'id', STEP_ID, `Krok ${index + 1}`);
  const label = `Krok "${id}"`;
  const action = input.action as Action;
  if (!ACTIONS.includes(action)) throw new SpecError(`${label}: nieznana akcja. Dozwolone: ${ACTIONS.join(', ')}.`);

  // Nieznane pola są błędem: literówka w "min" nie może po cichu dać wartości domyślnej.
  const unknown = Object.keys(input).filter((key) => ![...COMMON, ...FIELDS[action]].includes(key));
  if (unknown.length) throw new SpecError(`${label}: pola nieobsługiwane przez "${action}": ${unknown.join(', ')}.`);

  const dependsOn = input.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.some((item) => typeof item !== 'string')) {
    throw new SpecError(`${label}: "dependsOn" musi być listą id kroków.`);
  }

  const step: StepSpec = {
    id, action,
    dependsOn: [...new Set(dependsOn as string[])],
    retries: integer(input, 'retries', action === 'approval' ? 0 : 1, 0, 5, label),
    timeoutSec: integer(input, 'timeoutSec', action === 'approval' ? 86_400 : 900, 5, 604_800, label),
    provider: null, region: null, name: null, scope: null, image: null,
    port: 8080, min: 0, max: 1, public: false, path: '/', expectStatus: 200,
  };
  if (action === 'approval') return step;

  if (!PROVIDER_IDS.includes(input.provider as ProviderId)) throw new SpecError(`${label}: provider musi być jednym z: ${PROVIDER_IDS.join(', ')}.`);
  step.provider = input.provider as ProviderId;
  step.region = text(input, 'region', REGION, label);
  const vm = action === 'vm-start' || action === 'vm-stop';
  // Zasoby utworzone poza orkiestratorem mogą mieć dłuższe nazwy niż wspólne minimum.
  step.name = text(input, 'name', action === 'deploy' ? SERVICE_NAME : VM_NAME, label);
  if (!vm && step.name.includes('..')) throw new SpecError(`${label}: nieprawidłowe pole "name".`);
  if (input.scope !== undefined && input.scope !== null) step.scope = text(input, 'scope', SCOPE, label);

  if (action === 'deploy') {
    step.image = text(input, 'image', IMAGE, `${label} (obraz musi mieć jawny tag albo digest)`);
    if (/:latest$/.test(step.image)) throw new SpecError(`${label}: tag ":latest" jest zabroniony, bo rollback do niego nic nie znaczy.`);
    step.port = integer(input, 'port', 8080, 1, 65_535, label);
    step.public = flag(input, 'public', false, label);
  }
  if (action === 'deploy' || action === 'scale') {
    step.min = integer(input, 'min', action === 'deploy' ? 1 : null, 0, MAX_INSTANCES, label);
    step.max = integer(input, 'max', action === 'deploy' ? 2 : null, 1, MAX_INSTANCES, label);
    if (step.min > step.max) throw new SpecError(`${label}: min nie może być większe niż max.`);
  }
  if (action === 'delete' && input.confirm !== step.name) {
    throw new SpecError(`${label}: usunięcie wymaga pola "confirm" równego nazwie usługi.`);
  }
  if (action === 'verify') {
    if (input.path !== undefined) step.path = text(input, 'path', /^\/(?!\/)[A-Za-z0-9._~\/?=&%-]{0,300}$/, label);
    step.expectStatus = integer(input, 'expectStatus', 200, 100, 599, label);
  }
  return step;
}

/** Zwraca kroki w kolejności topologicznej albo rzuca przy cyklu. */
export function topologicalOrder<T extends { id: string; dependsOn: string[] }>(steps: T[]): T[] {
  const done = new Set<string>();
  const ordered: T[] = [];
  let remaining = [...steps];
  while (remaining.length) {
    const ready = remaining.filter((step) => step.dependsOn.every((id) => done.has(id)));
    if (!ready.length) throw new SpecError(`Cykl zależności: ${remaining.map((step) => step.id).join(', ')}.`);
    for (const step of ready) { done.add(step.id); ordered.push(step); }
    remaining = remaining.filter((step) => !done.has(step.id));
  }
  return ordered;
}

export function resourceKey(step: Pick<StepSpec, 'provider' | 'region' | 'scope' | 'name' | 'action'>): string | null {
  if (!step.provider || step.action === 'verify') return null;
  const kind = step.action.startsWith('vm-') ? 'vm' : 'service';
  return [step.provider, kind, step.region, step.scope ?? '-', step.name].join('_').toLowerCase();
}

export function parseWorkflow(raw: unknown): WorkflowSpec {
  const input = object(raw, 'Workflow');
  const unknown = Object.keys(input).filter((key) => !['name', 'rollbackOnFailure', 'steps'].includes(key));
  if (unknown.length) throw new SpecError(`Workflow: nieznane pola: ${unknown.join(', ')}.`);
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 80) throw new SpecError('Workflow: "name" wymagane, maks. 80 znaków.');
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_STEPS) throw new SpecError(`Workflow: wymagane 1–${MAX_STEPS} kroków.`);

  const steps = input.steps.map(parseStep);
  const ids = new Set(steps.map((step) => step.id));
  if (ids.size !== steps.length) throw new SpecError('Workflow: id kroków muszą być unikalne.');
  for (const step of steps) {
    const missing = step.dependsOn.filter((id) => !ids.has(id));
    if (missing.length) throw new SpecError(`Krok "${step.id}": nieznane zależności: ${missing.join(', ')}.`);
  }
  return { name: input.name.trim(), rollbackOnFailure: flag(input, 'rollbackOnFailure', true, 'Workflow'), steps: topologicalOrder(steps) };
}

/** Dwa kroki zmieniające ten sam zasób muszą mieć ustaloną kolejność, inaczej wynik zależy od wyścigu. */
export function assertNoResourceRace(steps: StepSpec[]): void {
  const ancestors = new Map<string, Set<string>>();
  for (const step of steps) {
    const set = new Set(step.dependsOn);
    for (const id of step.dependsOn) for (const up of ancestors.get(id) ?? []) set.add(up);
    ancestors.set(step.id, set);
  }
  steps.forEach((a, index) => {
    for (const b of steps.slice(index + 1)) {
      const key = resourceKey(a);
      if (key && key === resourceKey(b) && !ancestors.get(b.id)!.has(a.id) && !ancestors.get(a.id)!.has(b.id)) {
        throw new SpecError(`Kroki "${a.id}" i "${b.id}" zmieniają ten sam zasób równolegle. Dodaj dependsOn.`);
      }
    }
  });
}
