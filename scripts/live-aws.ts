// Pierwszy test orkiestratora na prawdziwym AWS (ECS Express Mode). Uruchamia go scripts/live-aws.sh.
// Tworzy jedną PUBLICZNĄ usługę osa-live-* z przykładową stroną i ją usuwa. Innych usług nie zmienia.
import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { AwsProvider } from '../src/lib/orchestrator/providers/aws.ts';
import { errorText } from '../src/lib/orchestrator/types.ts';
import { abortOnInterrupt, httpStatus, liveTest, removeLeftovers, report, sleep } from './live-test.ts';

const exec = promisify(execFile);

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { region: { type: 'string' }, 'execution-role': { type: 'string' }, 'infrastructure-role': { type: 'string' }, 'cleanup-only': { type: 'boolean' } } });
  const region = values.region;
  if (!region) throw new Error('Wymagane: --region');
  const aws = async (...args: string[]): Promise<string[]> => {
    const { stdout } = await exec('aws', [...args, '--region', region, '--output', 'json'], { maxBuffer: 32 * 1024 * 1024 });
    return (JSON.parse(stdout || '[]') ?? []) as string[];
  };
  const provider = new AwsProvider({ env: {
    AWS_REGIONS: region, AWS_ECS_EXECUTION_ROLE_ARN: values['execution-role'], AWS_ECS_INFRASTRUCTURE_ROLE_ARN: values['infrastructure-role'],
  } });
  const common = { provider, sleep, pollMs: 5_000, timeoutSec: 1_800, log: (text: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`) };

  const removed = await removeLeftovers(common);
  if (values['cleanup-only']) { console.log(`Usunięte usługi testowe: ${removed}`); return; }
  if (!values['execution-role'] || !values['infrastructure-role']) throw new Error('Wymagane: --execution-role, --infrastructure-role');

  const rows = await liveTest({
    ...common, region, min: 1, public: true, httpTries: 120,
    stateDir: await mkdtemp(path.join(tmpdir(), 'osa-live-')),
    http: (url) => httpStatus(url),
    names: async (kind) => {
      if (kind === 'vm') return aws('ec2', 'describe-instances', '--query', "Reservations[].Instances[?State.Name!='terminated'].InstanceId[]");
      const names: string[] = [];
      for (const cluster of await aws('ecs', 'list-clusters', '--query', 'clusterArns')) {
        for (const arn of await aws('ecs', 'list-services', '--cluster', cluster, '--query', 'serviceArns')) names.push(arn.split('/').at(-1)!);
      }
      return names;
    },
    manualDelete: () => 'bash scripts/live-aws.sh cleanup',
    signal: abortOnInterrupt(),
  });
  report(rows, 'start/stop EC2, usługi w prywatnych podsieciach, federacja z Cloud Run, logowanie do panelu.');
}

main().catch((error) => { console.error(errorText(error)); process.exitCode = 1; });
