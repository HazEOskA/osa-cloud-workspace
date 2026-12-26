#!/usr/bin/env bash
# Pyta po kolei o klucze panelu i zapisuje je od razu we właściwym miejscu:
# sekrety w Secret Manager, zwykłe ustawienia jako zmienne Cloud Run.
# Enter = pomiń. Wartości sekretów nie są wyświetlane ani zapisywane na dysku.
#
#   bash scripts/set-keys.sh           ustaw klucze
#   bash scripts/set-keys.sh --check   tylko pokaż, co jest ustawione
set -euo pipefail
set +x

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${REGION:-europe-west1}"
SERVICE="${SERVICE:-osa-cloud-workspace}"

die() { echo "BŁĄD: $*" >&2; exit 1; }

[[ -n "$PROJECT_ID" && "$PROJECT_ID" != "(unset)" ]] \
  || die "Brak projektu. Uruchom: gcloud config set project TWOJ_PROJECT_ID"

BUILD_SA="osa-cloud-build@${PROJECT_ID}.iam.gserviceaccount.com"
SERVICE_JSON=""

load_service() {
  SERVICE_JSON="$(gcloud run services describe "$SERVICE" \
    --project="$PROJECT_ID" --region="$REGION" --format=json)" \
    || die "Nie widzę usługi $SERVICE w projekcie $PROJECT_ID ($REGION). Nic nie zmieniono."
}

# Wypisuje: secret | env | puste | brak. Nigdy nie wypisuje wartości.
var_kind() {
  python3 -c '
import json, sys
name = sys.argv[1]
spec = json.load(sys.stdin)["spec"]["template"]["spec"]
for var in spec["containers"][0].get("env", []):
    if var["name"] == name:
        print("secret" if "valueFrom" in var else "env" if var.get("value") else "puste")
        break
else:
    print("brak")
' "$1" <<<"$SERVICE_JSON"
}

show_status() {
  local name
  echo "Stan usługi $SERVICE:"
  for name in GITHUB_TOKEN OSA_EXECUTION_FORCE_API_KEY OSA_EXECUTION_FORCE_URL GOOGLE_CLIENT_ID OSA_ADMIN_EMAIL; do
    printf '  %-30s %s\n' "$name" "$(var_kind "$name")"
  done
}

echo "Projekt: $PROJECT_ID | region: $REGION | usługa: $SERVICE"
load_service
show_status
[[ "${1:-}" == "--check" ]] && exit 0

RUNTIME_SA="$(python3 -c '
import json, sys
print(json.load(sys.stdin)["spec"]["template"]["spec"].get("serviceAccountName", ""))
' <<<"$SERVICE_JSON")"
[[ -n "$RUNTIME_SA" ]] || die "Usługa nie ma przypiętego konta serwisowego."

# Cloud Build czyta token z sekretu wskazanego przez GITHUB_TOKEN_SECRET (src/lib/deploy.ts).
GITHUB_SECRET="$(python3 -c '
import json, sys
spec = json.load(sys.stdin)["spec"]["template"]["spec"]
env = {v["name"]: v for v in spec["containers"][0].get("env", [])}
var = env.get("GITHUB_TOKEN_SECRET", {})
print("?" if "valueFrom" in var else var.get("value", "").strip() or "osa-github-token")
' <<<"$SERVICE_JSON")"
[[ "$GITHUB_SECRET" =~ ^[A-Za-z0-9_-]+$ ]] || die "GITHUB_TOKEN_SECRET nie zawiera poprawnej nazwy sekretu."

ENV_UPDATES=()
SECRET_UPDATES=()
PLAIN_TO_REMOVE=()

ask() { # etykieta, zmienna wynikowa
  local value
  read -rp "$1 (Enter = pomiń): " value
  printf -v "$2" '%s' "${value//[[:space:]]/}"
}

ask_secret() {
  local value
  read -rsp "$1 (niewidoczne, Enter = pomiń): " value
  echo
  printf -v "$2" '%s' "${value//[[:space:]]/}"
}

store_secret() { # zmienna, nazwa sekretu, wartość, konta z dostępem...
  local var="$1" secret="$2" value="$3" version account
  shift 3
  gcloud services enable secretmanager.googleapis.com --project="$PROJECT_ID" --quiet
  if ! gcloud secrets describe "$secret" --project="$PROJECT_ID" >/dev/null 2>&1; then
    gcloud secrets create "$secret" --project="$PROJECT_ID" --replication-policy=automatic --quiet
  fi
  version="$(printf '%s' "$value" | gcloud secrets versions add "$secret" \
    --project="$PROJECT_ID" --data-file=- --format='value(name)')"
  version="${version##*/}"
  [[ "$version" =~ ^[0-9]+$ ]] || die "Nie udało się odczytać wersji sekretu $secret."
  for account in "$@"; do
    gcloud secrets add-iam-policy-binding "$secret" --project="$PROJECT_ID" \
      --member="serviceAccount:$account" --role=roles/secretmanager.secretAccessor \
      --condition=None --quiet >/dev/null
  done
  SECRET_UPDATES+=("$var=$secret:$version")
  case "$(var_kind "$var")" in env|puste) PLAIN_TO_REMOVE+=("$var") ;; esac
  echo "  zapisane: $secret (wersja $version)"
}

join() { local IFS="$1"; shift; echo "$*"; }

echo
echo "1/5 Token GitHub (odczyt repozytoriów, także prywatnych)"
echo "    Uwaga: /api/repos nie wymaga logowania, więc z tokenem pokaże nazwy prywatnych repo."
ask_secret "GITHUB_TOKEN" GITHUB_TOKEN_VALUE
if [[ -n "$GITHUB_TOKEN_VALUE" ]]; then
  # Nagłówek idzie przez stdin, żeby token nie trafił na listę procesów.
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN_VALUE" \
    | curl -sS -K - -o /dev/null -w '%{http_code}' https://api.github.com/user || true)"
  [[ "$code" == 200 ]] || die "GitHub odrzucił token (HTTP $code). Nic nie zapisano."
fi

echo "2/5 Execution Force: klucz"
ask_secret "OSA_EXECUTION_FORCE_API_KEY" FORCE_KEY_VALUE

echo "3/5 Execution Force: adres"
ask "OSA_EXECUTION_FORCE_URL" FORCE_URL_VALUE
[[ -z "$FORCE_URL_VALUE" || "$FORCE_URL_VALUE" == https://* ]] || die "Adres musi zaczynać się od https://. Nic nie zapisano."

echo "4/5 Logowanie Google: Client ID"
ask "GOOGLE_CLIENT_ID" CLIENT_ID_VALUE
[[ -z "$CLIENT_ID_VALUE" || "$CLIENT_ID_VALUE" == *.apps.googleusercontent.com ]] \
  || die "Client ID kończy się na .apps.googleusercontent.com. Nic nie zapisano."

echo "5/5 Logowanie Google: e-mail administratora"
ask "OSA_ADMIN_EMAIL" ADMIN_EMAIL_VALUE
[[ -z "$ADMIN_EMAIL_VALUE" || "$ADMIN_EMAIL_VALUE" =~ ^[^@\|]+@[^@\|]+\.[^@\|]+$ ]] || die "Nieprawidłowy e-mail. Nic nie zapisano."

if [[ -n "$FORCE_URL_VALUE" ]]; then ENV_UPDATES+=("OSA_EXECUTION_FORCE_URL=$FORCE_URL_VALUE"); fi
if [[ -n "$CLIENT_ID_VALUE" ]]; then ENV_UPDATES+=("GOOGLE_CLIENT_ID=$CLIENT_ID_VALUE"); fi
if [[ -n "$ADMIN_EMAIL_VALUE" ]]; then ENV_UPDATES+=("OSA_ADMIN_EMAIL=$ADMIN_EMAIL_VALUE"); fi

echo
if [[ -n "$GITHUB_TOKEN_VALUE" ]]; then
  store_secret GITHUB_TOKEN "$GITHUB_SECRET" "$GITHUB_TOKEN_VALUE" "$RUNTIME_SA" "$BUILD_SA"
fi
if [[ -n "$FORCE_KEY_VALUE" ]]; then
  store_secret OSA_EXECUTION_FORCE_API_KEY osa-execution-force-api-key "$FORCE_KEY_VALUE" "$RUNTIME_SA"
fi
unset GITHUB_TOKEN_VALUE FORCE_KEY_VALUE

if (( ${#ENV_UPDATES[@]} + ${#SECRET_UPDATES[@]} == 0 )); then
  echo "Wszystko pominięte. Nic nie zmieniono."
  exit 0
fi

# Jedno polecenie, żeby żadna rewizja nie działała bez klucza. gcloud najpierw usuwa
# zwykłe zmienne, potem podpina sekrety o tych samych nazwach.
ARGS=()
if (( ${#PLAIN_TO_REMOVE[@]} )); then ARGS+=("--remove-env-vars=$(join , "${PLAIN_TO_REMOVE[@]}")"); fi
if (( ${#ENV_UPDATES[@]} )); then ARGS+=("--update-env-vars=^|^$(join '|' "${ENV_UPDATES[@]}")"); fi
if (( ${#SECRET_UPDATES[@]} )); then ARGS+=("--update-secrets=$(join , "${SECRET_UPDATES[@]}")"); fi
gcloud run services update "$SERVICE" --project="$PROJECT_ID" --region="$REGION" "${ARGS[@]}" --quiet

echo
load_service
show_status
echo "GOTOWE"
