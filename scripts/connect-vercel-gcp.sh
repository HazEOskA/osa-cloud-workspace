#!/usr/bin/env bash
# Łączy panel na Vercelu z Google Cloud bez klucza na stałe (Workload Identity Federation).
# Uruchom raz w Cloud Shell. Ponowne uruchomienie niczego nie dubluje.
#
#   PROJECT_ID=twoj-projekt bash scripts/connect-vercel-gcp.sh
#
# Dostęp dostaje tylko produkcja jednego projektu Vercela, przez osobne konto usługi.
set -euo pipefail
set +x

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
VERCEL_TEAM="${VERCEL_TEAM:-osatech-hazeoska}"
VERCEL_PROJECT="${VERCEL_PROJECT:-osa-cloud-workspace}"
GCP_REGIONS="${GCP_REGIONS:-europe-west1,europe-west4}"

# Te nazwy są na stałe w src/lib/deploy.ts.
DEPLOY_REGION="europe-west1"
AR_REPO="osa-cloud-workspace"
BUILD_SA_NAME="osa-cloud-build"
RUNTIME_SA_NAME="osa-cloud-workspace"
GITHUB_SECRET="osa-github-token"

PANEL_SA_NAME="osa-panel-vercel"
POOL="osa-vercel"
PROVIDER="vercel"

die() { echo "BŁĄD: $*" >&2; exit 1; }

[[ -n "$PROJECT_ID" && "$PROJECT_ID" != "(unset)" ]] || die "Brak projektu. Dopisz PROJECT_ID=twoj-projekt przed poleceniem."
[[ "$VERCEL_TEAM" =~ ^[a-z0-9-]+$ && "$VERCEL_PROJECT" =~ ^[a-z0-9._-]+$ ]] || die "Nieprawidłowa nazwa zespołu lub projektu Vercela."

g() { gcloud --project="$PROJECT_ID" --quiet "$@"; }

# Nowe konto usługi bywa widoczne w IAM dopiero po kilku sekundach.
retry() {
  local attempt
  for attempt in 1 2 3 4 5; do
    "$@" >/dev/null && return 0
    sleep "${RETRY_DELAY:-5}"
  done
  die "Nie udało się: $*"
}

NUMBER="$(g projects describe "$PROJECT_ID" --format='value(projectNumber)')" || die "Nie widzę projektu $PROJECT_ID. Nic nie zmieniono."
[[ "$NUMBER" =~ ^[0-9]+$ ]] || die "Nie udało się odczytać numeru projektu. Nic nie zmieniono."

ISSUER="https://oidc.vercel.com/${VERCEL_TEAM}"
curl -fsS -o /dev/null "${ISSUER}/.well-known/openid-configuration" \
  || die "Vercel nie zna zespołu ${VERCEL_TEAM}. Podaj właściwy: VERCEL_TEAM=... Nic nie zmieniono."

PANEL_SA="${PANEL_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
BUILD_SA="${BUILD_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
SUBJECT="owner:${VERCEL_TEAM}:project:${VERCEL_PROJECT}:environment:production"
POOL_PATH="projects/${NUMBER}/locations/global/workloadIdentityPools/${POOL}"
AUDIENCE="https://iam.googleapis.com/${POOL_PATH}/providers/${PROVIDER}"

echo "Projekt Google: $PROJECT_ID"
echo "Dostęp dla:     Vercel ${VERCEL_TEAM}/${VERCEL_PROJECT}, tylko produkcja"

echo "1/4 Włączam API"
g services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  run.googleapis.com compute.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

echo "2/4 Konto usługi panelu"
if ! g iam service-accounts describe "$PANEL_SA" >/dev/null 2>&1; then
  g iam service-accounts create "$PANEL_SA_NAME" --display-name="OSA panel na Vercelu"
fi
for role in roles/run.viewer roles/compute.viewer roles/artifactregistry.reader roles/cloudbuild.builds.editor; do
  retry g projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$PANEL_SA" --role="$role" --condition=None
done

echo "3/4 Federacja z Vercelem"
if ! g iam workload-identity-pools describe "$POOL" --location=global >/dev/null 2>&1; then
  g iam workload-identity-pools create "$POOL" --location=global --display-name="Vercel"
fi
action=create-oidc
g iam workload-identity-pools providers describe "$PROVIDER" --location=global --workload-identity-pool="$POOL" >/dev/null 2>&1 && action=update-oidc
g iam workload-identity-pools providers "$action" "$PROVIDER" --location=global --workload-identity-pool="$POOL" \
  --issuer-uri="$ISSUER" --allowed-audiences="$AUDIENCE" \
  --attribute-mapping="google.subject=assertion.sub" \
  --attribute-condition="assertion.sub == '${SUBJECT}'"
retry g iam service-accounts add-iam-policy-binding "$PANEL_SA" --role=roles/iam.workloadIdentityUser \
  --member="principal://iam.googleapis.com/${POOL_PATH}/subject/${SUBJECT}"

echo "4/4 Deploy"
missing=()
g iam service-accounts describe "$BUILD_SA" >/dev/null 2>&1 || missing+=("konto $BUILD_SA")
g iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1 || missing+=("konto $RUNTIME_SA")
g artifacts repositories describe "$AR_REPO" --location="$DEPLOY_REGION" >/dev/null 2>&1 || missing+=("repozytorium obrazów $AR_REPO")
if (( ${#missing[@]} )); then
  echo "  Deploy jeszcze nie zadziała. Brakuje:"
  printf '    - %s\n' "${missing[@]}"
  echo "  Utwórz je i uruchom ten skrypt ponownie:"
  echo "    PROJECT_ID=$PROJECT_ID RUNTIME_SA_NAME=$RUNTIME_SA_NAME BUILD_SA_NAME=$BUILD_SA_NAME bash scripts/bootstrap-gcp.sh"
else
  retry g iam service-accounts add-iam-policy-binding "$BUILD_SA" --role=roles/iam.serviceAccountUser --member="serviceAccount:$PANEL_SA"
  echo "  Panel może uruchamiać buildy kontem $BUILD_SA"
  g secrets describe "$GITHUB_SECRET" >/dev/null 2>&1 \
    || echo "  Uwaga: brak sekretu $GITHUB_SECRET, więc deploy prywatnych repo nie zadziała. Publiczne działają."
fi

cat <<EOF

GOTOWE. Wklej całość w Vercelu: Settings → Environment Variables → Production.
To nie są sekrety. Potem Deployments → Redeploy.

GCP_PROJECT_ID=$PROJECT_ID
GCP_REGIONS=$GCP_REGIONS
GCP_SERVICE_ACCOUNT_EMAIL=$PANEL_SA
GCP_WORKLOAD_IDENTITY_PROVIDER=${POOL_PATH}/providers/${PROVIDER}
EOF
