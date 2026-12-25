#!/usr/bin/env bash
# Przygotowuje konto i uruchamia scripts/live-aws.ts w AWS CloudShell.
# Użycie: bash scripts/live-aws.sh [cleanup]
set -euo pipefail

MODE="${1:-test}"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
[[ -n "$REGION" ]] || { echo "Brak AWS_REGION."; exit 1; }
export AWS_PAGER=""
EXECUTION=osa-ecs-execution
INFRASTRUCTURE=osa-ecs-infrastructure
RESULT="${HOME}/osa-live-wynik.txt"
cd "$(dirname "$0")/.."
# Moduły lądują w katalogu nad repo, żeby nie instalować zależności całego panelu.
MODULES="$(cd .. && pwd)"
export npm_config_cache="${MODULES}/npm-cache"

role_arn() { aws iam get-role --role-name "$1" --query Role.Arn --output text 2>/dev/null; }
balancers() { aws elbv2 describe-load-balancers --region "$REGION" --query 'LoadBalancers[].LoadBalancerName' --output text | tr '\t' '\n' | sed '/^None$/d;/^$/d' | sort; }
ensure_role() { # nazwa, usługa AWS, polityka
  if role_arn "$1" >/dev/null; then echo "Rola $1 już istnieje, nie zmieniam jej."; return; fi
  aws iam create-role --role-name "$1" --query Role.RoleName --output text --assume-role-policy-document \
    "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"$2\"},\"Action\":\"sts:AssumeRole\"}]}"
  aws iam attach-role-policy --role-name "$1" --policy-arn "arn:${PARTITION}:iam::aws:policy/service-role/$3"
  CREATED_ROLE=1
}
live() { npx -y node@22 --experimental-strip-types --no-warnings scripts/live-aws.ts --region="$REGION" "$@"; }

IDENTITY="$(aws sts get-caller-identity --query Arn --output text)"
PARTITION="$(cut -d: -f2 <<<"$IDENTITY")"

if [[ "$MODE" == "test" ]]; then
  VPC="$(aws ec2 describe-vpcs --region "$REGION" --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)"
  [[ "$VPC" == vpc-* ]] || { echo "Region $REGION nie ma domyślnego VPC. Nic nie zmieniono."; exit 1; }
  cat <<TXT
Konto:   $(cut -d: -f5 <<<"$IDENTITY")
Region:  $REGION
Powstaną i zostaną: role $EXECUTION i $INFRASTRUCTURE, klaster ECS "default" (jeśli ich brakuje).
Powstanie i zostanie usunięta: jedna publiczna usługa osa-live-* z przykładową stroną Google
oraz jej load balancer i kontenery Fargate. AWS nalicza za nie opłaty w czasie testu.
TXT
  read -r -p "Zgadzasz się? Wpisz tak: " ANSWER
  [[ "$ANSWER" == "tak" ]] || { echo "Przerwane. Nic nie zmieniono."; exit 1; }
fi

echo "Pobieram SDK AWS..."
npm install --prefix "$MODULES" --no-audit --no-fund --loglevel=error \
  @aws-sdk/client-{application-auto-scaling,ec2,ecs,sts}@3.1197.0 >/dev/null

if [[ "$MODE" == "cleanup" ]]; then live --cleanup-only; exit; fi

CREATED_ROLE=0
ensure_role "$EXECUTION" ecs-tasks.amazonaws.com AmazonECSTaskExecutionRolePolicy
ensure_role "$INFRASTRUCTURE" ecs.amazonaws.com AmazonECSInfrastructureRoleforExpressGatewayServices
if [[ "$(aws ecs describe-clusters --region "$REGION" --clusters default --query 'clusters[0].status' --output text)" != "ACTIVE" ]]; then
  aws ecs create-cluster --region "$REGION" --cluster-name default --query cluster.clusterName --output text
fi
if [[ $CREATED_ROLE -eq 1 ]]; then echo "Czekam 20 s, aż role zaczną działać..."; sleep 20; fi

BEFORE="$(balancers)"
STATUS=0
# tee -i: Ctrl+C nie może zabić wyjścia, zanim test posprząta.
live --execution-role="$(role_arn "$EXECUTION")" --infrastructure-role="$(role_arn "$INFRASTRUCTURE")" 2>&1 | tee -i "$RESULT" || STATUS=$?

echo "Sprawdzam, czy nie został load balancer..." | tee -a "$RESULT"
for _ in $(seq 20); do
  LEFT="$(comm -13 <(echo "$BEFORE") <(balancers))"
  [[ -n "$LEFT" ]] || break
  sleep 15
done
if [[ -n "$LEFT" ]]; then echo "UWAGA: nowy load balancer nadal istnieje i kosztuje: $LEFT" | tee -a "$RESULT"
else echo "Brak nowych load balancerów." | tee -a "$RESULT"; fi
exit "$STATUS"
