// Pierwszy test orkiestratora na prawdziwym GCP. Bez zależności npm; loguje się przez gcloud.
// Tworzy jedną prywatną usługę Cloud Run osa-live-*, przechodzi cały cykl życia i ją usuwa.
// Nie zmienia żadnego innego zasobu. Użycie: docs/ORCHESTRATOR.md.
import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { GcpProvider } from '../src/lib/orchestrator/providers/gcp.ts';
import { errorText } from '../src/lib/orchestrator/types.ts';
import { abortOnInterrupt, httpStatus, liveTest, report, sleep } from './live-test.ts';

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

  const rows = await liveTest({
    provider: new GcpProvider({ env: { GCP_REGIONS: region, GCP_WORKLOAD_SERVICE_ACCOUNT: serviceAccount }, token, projectId: async () => project }),
    region, min: 0, public: false, timeoutSec: 900, pollMs: 3_000, httpTries: 30,
    stateDir: await mkdtemp(path.join(tmpdir(), 'osa-live-')),
    http: async (url) => {
      identity ||= await gcloud('auth', 'print-identity-token');
      return httpStatus(url, { Authorization: `Bearer ${identity}` });
    },
    names: async (kind) => {
      const args = kind === 'service' ? ['run', 'services', 'list', `--region=${region}`, '--format=value(metadata.name)'] : ['compute', 'instances', 'list', '--format=value(name)'];
      return (await gcloud(...args, `--project=${project}`)).split('\n').filter(Boolean);
    },
    sleep, log: (text) => console.log(text),
    manualDelete: (name) => `gcloud run services delete ${name} --region=${region} --project=${project}`,
    signal: abortOnInterrupt(),
  });
  report(rows, 'start/stop VM, logowanie do panelu, Cloud Scheduler, bucket stanu.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(errorText(error)); process.exitCode = 1; });
}
