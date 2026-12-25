#!/usr/bin/env bash
# Przygotowuje projekt i uruchamia scripts/live-gcp.ts w Cloud Shell.
# Użycie: bash scripts/live-gcp.sh PROJECT_ID [REGION]
set -euo pipefail

PROJECT="${1:?Podaj PROJECT_ID}"
REGION="${2:-europe-west1}"
SA="osa-workload@${PROJECT}.iam.gserviceaccount.com"
RESULT="${HOME}/osa-live-wynik.txt"
cd "$(dirname "$0")/.."

if [[ "$(gcloud billing projects describe "$PROJECT" --format='value(billingEnabled)')" != "True" ]]; then
  mapfile -t ACCOUNTS < <(gcloud billing accounts list --filter='open=true' --format='value(name.basename())')
  if [[ ${#ACCOUNTS[@]} -ne 1 ]]; then
    echo "Projekt $PROJECT nie ma rozliczania, a otwartych kont jest ${#ACCOUNTS[@]}. Podepnij konto ręcznie i uruchom ponownie."
    exit 1
  fi
  echo "Projekt $PROJECT nie ma rozliczania. Płatne zasoby w nim będą obciążać konto ${ACCOUNTS[0]}."
  read -r -p "Podpiąć to konto? Wpisz tak: " ANSWER
  [[ "$ANSWER" == "tak" ]] || { echo "Przerwane. Nic nie zmieniono."; exit 1; }
  gcloud billing projects link "$PROJECT" --billing-account="${ACCOUNTS[0]}"
fi

echo "Włączam API Cloud Run i Compute Engine..."
for attempt in 1 2 3 4; do
  gcloud services enable run.googleapis.com compute.googleapis.com --project="$PROJECT" && break
  [[ $attempt -lt 4 ]] || exit 1
  echo "Nowe rozliczanie może działać z opóźnieniem. Ponawiam za 30 s..."
  sleep 30
done
if ! gcloud iam service-accounts describe "$SA" --project="$PROJECT" >/dev/null 2>&1; then
  gcloud iam service-accounts create osa-workload --project="$PROJECT"
  echo "Czekam 30 s, aż nowe konto będzie widoczne dla Cloud Run..."
  sleep 30
fi

# tee -i: Ctrl+C nie może zabić wyjścia, zanim test posprząta.
npx -y node@22 --experimental-strip-types --no-warnings scripts/live-gcp.ts \
  --project="$PROJECT" --region="$REGION" --service-account="$SA" 2>&1 | tee -i "$RESULT"
