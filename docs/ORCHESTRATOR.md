# Multi-cloud Orchestrator

Panel: `/orchestrator`. API: `/api/orchestrator/*`. Każda trasa, także odczyt, wymaga administratora Google.

## Status dowodów

| Zakres | Status |
| --- | --- |
| Silnik, adaptery, UI | sprawdzone na lokalnym emulatorze (`scripts/cloud-emulator.mjs`) |
| GCP Cloud Run: deploy, zatwierdzenie, skala, stop, start, rollback, usunięcie, inwentarz usług | **sprawdzone na żywo** 2026-12-25, `europe-west1`, `scripts/live-gcp.ts`: 7/7 OK, porównane z `gcloud` i HTTP |
| GCP Compute Engine | odczyt listy działa na żywo, ale projekt miał 0 VM; mapowanie, start i stop VM: **UNVERIFIED** |
| GCP: `public`, `verify`, bucket stanu, Cloud Scheduler, logowanie do panelu | **UNVERIFIED** |
| Prawdziwe AWS / Azure | **UNVERIFIED**: żadne wywołanie nie zostało jeszcze wykonane poprawnie na realnym koncie |
| Federacja tożsamości Cloud Run → AWS / Azure | **UNVERIFIED** |

Emulator powstał na podstawie schematów API i typów SDK. Przejście testów nie dowodzi zachowania prawdziwej chmury.

## Co obsługuje

| | GCP | AWS | Azure |
| --- | --- | --- | --- |
| Usługi | Cloud Run | ECS Express Mode | Container Apps |
| Deploy obrazu, skala, start, stop, usuwanie | tak | tak | tak |
| VM: lista, start, stop | Compute Engine | EC2 | Virtual Machines (stop = deallocate) |

Poza zakresem: budowanie z repo do AWS/Azure (dla GCP zostaje `/deploy`), zwykłe usługi ECS (tylko odczyt), usługi z sidecarami, ruch przypięty do rewizji, usuwanie i tworzenie VM, ustawianie zmiennych środowiskowych (istniejące są zachowywane).

## Jak działa

1. Workflow to graf kroków: `deploy`, `scale`, `start`, `stop`, `delete`, `vm-start`, `vm-stop`, `verify`, `approval`.
2. Silnik zapisuje snapshot i zamiar **przed** wywołaniem chmury. Po awarii procesu wznawia pracę po wygaśnięciu dzierżawy (3 min).
3. Krok kończy się sukcesem, gdy stan odczytany od providera zgadza się z żądanym, nie gdy API przyjęło zlecenie.
4. Przy błędzie lub anulowaniu zmiany są cofane w odwrotnej kolejności. Nowa usługa jest usuwana tylko, jeśli nosi znacznik `osa-run` tego runu.
5. `delete` jest nieodwracalne: run z wykonanym `delete`, który potem zawiedzie, kończy się jako `ROLLBACK_FAILED`.
6. Dwa runy nie mogą zmieniać tego samego zasobu jednocześnie (409).

```json
{
  "name": "Deploy shop",
  "rollbackOnFailure": true,
  "steps": [
    { "id": "gcp", "action": "deploy", "provider": "gcp", "region": "europe-west1", "name": "shop", "image": "ghcr.io/owner/shop:1.0.0", "port": 8080, "min": 1, "max": 3, "public": true },
    { "id": "test", "action": "verify", "provider": "gcp", "region": "europe-west1", "name": "shop", "path": "/health", "dependsOn": ["gcp"] },
    { "id": "ok", "action": "approval", "dependsOn": ["test"] },
    { "id": "aws", "action": "deploy", "provider": "aws", "region": "eu-west-1", "name": "shop", "image": "ghcr.io/owner/shop:1.0.0", "public": true, "dependsOn": ["ok"] }
  ]
}
```

`public` działa tylko przy tworzeniu usługi. Obraz musi być dostępny dla docelowej chmury.

## Lokalnie, bez kont

```bash
node scripts/cloud-emulator.mjs
```

Emulator wypisze zmienne. Wklej je do `.env.local`, potem uruchom `npm run dev`. Emulator działa wyłącznie w `next dev` i tylko na localhost. Obraz z `broken` w nazwie symuluje nieudane wdrożenie.

## Produkcja

Zmienne: `.env.example`. Uprawnienia, od których warto zacząć i które trzeba potwierdzić na koncie:

- **GCP** (konto panelu): `roles/run.developer`, `run.services.setIamPolicy` jeśli nowe usługi mają być publiczne, `roles/iam.serviceAccountUser` na `GCP_WORKLOAD_SERVICE_ACCOUNT`, `compute.instances.start/stop`, `roles/storage.objectUser` na buckecie stanu.
- **AWS** (`AWS_ROLE_ARN`): `ecs:List*`, `ecs:Describe*`, `ecs:CreateExpressGatewayService`, `ecs:UpdateExpressGatewayService`, `ecs:DeleteExpressGatewayService`, `ecs:UpdateService`, `ecs:TagResource`, `application-autoscaling:DescribeScalableTargets`, `application-autoscaling:RegisterScalableTarget`, `ec2:DescribeInstances`, `ec2:StartInstances`, `ec2:StopInstances`, `iam:PassRole` na dwie role ECS.
- **Azure**: Contributor na `AZURE_RESOURCE_GROUP`, dołączenie do środowiska Container Apps, Reader na subskrypcji dla inwentarza.

Cloud Scheduler: `POST /api/orchestrator/tick` co minutę z tokenem OIDC konta `OSA_SCHEDULER_SERVICE_ACCOUNT` i audience `OSA_SCHEDULER_AUDIENCE`. Bez niego runy idą dalej tylko przy otwartej karcie.

### Pierwszy test na żywo

#### GCP: Cloud Shell

`scripts/live-gcp.ts` używa prawdziwego silnika i adaptera, loguje się przez `gcloud` i nie wymaga `npm install`. Tworzy jedną prywatną usługę `osa-live-*` (min 0), sprawdza inwentarz, deploy z zatwierdzeniem, skalę, stop, start, rollback błędnego obrazu i usuwanie, a na końcu ją kasuje. Wyniki porównuje z `gcloud` i z odpowiedzią HTTP usługi. Innych zasobów nie zmienia.

W terminalu [Cloud Shell](https://shell.cloud.google.com/?show=terminal) (nie w czacie Gemini), na projekcie testowym:

```bash
cd ~ && rm -rf osa-live-test && git clone -q -b claude/friendly-thompson-lgkwr6 https://github.com/HazEOskA/osa-cloud-workspace.git osa-live-test && bash osa-live-test/scripts/live-gcp.sh PROJECT_ID
```

`live-gcp.sh` pyta przed podpięciem rozliczania, włącza dwa API i tworzy konto `osa-workload` bez ról. Wynik zapisuje też w `~/osa-live-wynik.txt`.

Nie obejmuje: start/stop VM, logowania do panelu, Cloud Schedulera i bucketu stanu.

#### AWS: CloudShell

`scripts/live-aws.sh` przechodzi ten sam cykl na ECS Express Mode. Usługa testowa jest **publiczna** (domyślny VPC, przykładowa strona Google), a load balancer i Fargate są płatne w czasie testu. Skrypt pokazuje konto i region i pyta o zgodę. Zostawia role `osa-ecs-execution` i `osa-ecs-infrastructure` oraz klaster `default`.

W [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home?region=eu-west-1):

```bash
D=/tmp/osa-live; rm -rf $D && mkdir $D && git clone -q -b claude/friendly-thompson-lgkwr6 https://github.com/HazEOskA/osa-cloud-workspace.git $D/repo && bash $D/repo/scripts/live-aws.sh
```

CloudShell kończy sesję po 20–30 minutach bez klawiatury, nawet gdy skrypt działa. Po przerwaniu uruchom tę samą linię z `cleanup` na końcu: usunie tylko usługi `osa-live-*` ze znacznikiem orkiestratora.

Nowe usługi mają health check pod `/` (`AWS_ECS_HEALTH_CHECK_PATH`), bo domyślne `/ping` z API odrzuca aplikacje bez takiej trasy.

#### Azure

Dla każdej chmury osobno, na koncie testowym: inwentarz → deploy nowej usługi → zmiana skali → stop → start → deploy błędnego obrazu (sprawdza rollback) → usunięcie. Dopiero wynik tego testu zmienia status z UNVERIFIED.
