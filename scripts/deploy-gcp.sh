#!/usr/bin/env bash
# Deploys FuelCloud to Google Cloud (region asia-south1 = Mumbai). Safe to run again after code changes.
#
# One-time setup on your Mac:
#   brew install --cask google-cloud-sdk
#   gcloud auth login
#   gcloud config set project YOUR_PROJECT_ID      (a project with billing turned on)
# Then:
#   ./scripts/deploy-gcp.sh
#
# What it creates: Firestore (database, TTL, weekly backups), Cloud Storage bucket (CORS, lifecycle rules),
# Pub/Sub topics + push subscriptions with retries and a dead-letter topic, Secret Manager secrets,
# a least-privilege service account, Cloud Run service (built by Cloud Build, image in Artifact Registry),
# Cloud Scheduler jobs, and a Cloud Monitoring uptime check.
set -euo pipefail
cd "$(dirname "$0")/.."

REGION="${REGION:-asia-south1}"
SERVICE="fuelcloud"
PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "$PROJECT" ] || [ "$PROJECT" = "(unset)" ]; then
  echo "No project selected. Run:  gcloud config set project YOUR_PROJECT_ID"; exit 1
fi
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')"
BUCKET="${PROJECT}-fuelcloud-files"
SA="fuelcloud-run@${PROJECT}.iam.gserviceaccount.com"
PUBSUB_SA="service-${PROJECT_NUMBER}@gcp-sa-pubsub.iam.gserviceaccount.com"
COMPUTE_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
TMP="$(mktemp -d)"

step()  { echo; echo "==> $*"; }
quiet() { "$@" >/dev/null 2>&1 || true; }                      # ignore "already exists"
retry() { for i in 1 2 3 4 5 6; do "$@" >/dev/null 2>/tmp/fc-err && return 0; echo "   waiting for Google ($i/6)..."; sleep 10; done; echo "FAILED: $*"; cat /tmp/fc-err; return 1; }

echo "Project: $PROJECT   Region: $REGION"

step "1/9 Turning on the Google Cloud APIs (takes ~1 min the first time)"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  firestore.googleapis.com storage.googleapis.com pubsub.googleapis.com secretmanager.googleapis.com \
  cloudscheduler.googleapis.com vision.googleapis.com iamcredentials.googleapis.com \
  monitoring.googleapis.com logging.googleapis.com cloudtrace.googleapis.com

step "2/9 Firestore database (NoSQL, auto-deletes expired items via TTL, weekly backups)"
if ! gcloud firestore databases describe --database="(default)" >/dev/null 2>&1; then
  gcloud firestore databases create --location="$REGION" --type=firestore-native
fi
quiet gcloud firestore fields ttls update expireAt --collection-group=items --enable-ttl --async
if ! gcloud firestore backups schedules list --database="(default)" --format='value(name)' 2>/dev/null | grep -q .; then
  quiet gcloud firestore backups schedules create --database="(default)" --recurrence=weekly --day-of-week=SUN --retention=14w
fi

step "3/9 Cloud Storage bucket (private, CORS for browser uploads, lifecycle rules)"
if ! gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$BUCKET" --location="$REGION" --uniform-bucket-level-access --public-access-prevention
fi
cat > "$TMP/cors.json" <<'EOF'
[{"origin": ["*"], "method": ["PUT", "GET"], "responseHeader": ["Content-Type"], "maxAgeSeconds": 3600}]
EOF
cat > "$TMP/lifecycle.json" <<'EOF'
{"rule": [
  {"action": {"type": "Delete"}, "condition": {"age": 90,  "matchesPrefix": ["uploads/"]}},
  {"action": {"type": "Delete"}, "condition": {"age": 7,   "matchesPrefix": ["ocr/"]}},
  {"action": {"type": "Delete"}, "condition": {"age": 365, "matchesPrefix": ["reports/"]}}
]}
EOF
gcloud storage buckets update "gs://$BUCKET" --cors-file="$TMP/cors.json" --lifecycle-file="$TMP/lifecycle.json" >/dev/null

step "4/9 Pub/Sub topics (event bus) + bucket → Pub/Sub upload events"
for t in fuelcloud-uploads fuelcloud-sensors fuelcloud-shifts fuelcloud-alerts fuelcloud-dead-letter; do
  quiet gcloud pubsub topics create "$t"
done
quiet gcloud pubsub subscriptions create fuelcloud-alerts-inbox --topic=fuelcloud-alerts --message-retention-duration=7d
quiet gcloud pubsub subscriptions create fuelcloud-dead-letter-inbox --topic=fuelcloud-dead-letter --message-retention-duration=7d
GCS_SA="$(gcloud storage service-agent --project="$PROJECT" | tr -d "[:space:]")"
retry gcloud pubsub topics add-iam-policy-binding fuelcloud-uploads --member="serviceAccount:$GCS_SA" --role=roles/pubsub.publisher
if ! gcloud storage buckets notifications list "gs://$BUCKET" 2>/dev/null | grep -q fuelcloud-uploads; then
  gcloud storage buckets notifications create "gs://$BUCKET" --topic=fuelcloud-uploads \
    --event-types=OBJECT_FINALIZE --object-prefix=uploads/ --payload-format=json >/dev/null
fi

step "5/9 Service account with only the permissions the app needs (least privilege)"
quiet gcloud iam service-accounts create fuelcloud-run --display-name="FuelCloud Cloud Run"
for role in roles/datastore.user roles/pubsub.publisher roles/secretmanager.secretAccessor \
            roles/logging.logWriter roles/monitoring.metricWriter roles/cloudtrace.agent; do
  retry gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$SA" --role="$role" --condition=None
done
retry gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" --member="serviceAccount:$SA" --role=roles/storage.objectAdmin
# signed upload/download URLs are signed by the service account itself
retry gcloud iam service-accounts add-iam-policy-binding "$SA" --member="serviceAccount:$SA" --role=roles/iam.serviceAccountTokenCreator
# Cloud Build (deploy from source) runs as the default compute service account
quiet gcloud projects add-iam-policy-binding "$PROJECT" --member="serviceAccount:$COMPUTE_SA" --role=roles/cloudbuild.builds.builder --condition=None
# Pub/Sub may move failed messages to the dead-letter topic
retry gcloud pubsub topics add-iam-policy-binding fuelcloud-dead-letter --member="serviceAccount:$PUBSUB_SA" --role=roles/pubsub.publisher || true

step "6/9 Secret Manager (token signing key, task token, users)"
new_secret() { printf %s "$2" | gcloud secrets create "$1" --data-file=- --replication-policy=automatic >/dev/null; }
gcloud secrets describe fuelcloud-jwt-secret >/dev/null 2>&1 || new_secret fuelcloud-jwt-secret "$(openssl rand -hex 32)"
gcloud secrets describe fuelcloud-task-token >/dev/null 2>&1 || new_secret fuelcloud-task-token "$(openssl rand -hex 24)"
TASK_TOKEN="$(gcloud secrets versions access latest --secret=fuelcloud-task-token)"
if ! gcloud secrets describe fuelcloud-users >/dev/null 2>&1 || [ "${RESET_USERS:-}" = 1 ]; then
  echo "Choose passwords for the two app logins (at least 8 characters; typing is hidden)."
  read -r -s -p "  Password for user 'owner': " OWNER_PW; echo
  read -r -s -p "  Password for user 'staff1': " STAFF_PW; echo
  if [ ${#OWNER_PW} -lt 8 ] || [ ${#STAFF_PW} -lt 8 ]; then echo "Passwords must be at least 8 characters."; exit 1; fi
  USERS_JSON="$(node -e '
    import("./gcp/adapters.mjs").then(({ hashPassword }) => {
      const [o, s] = process.argv.slice(1);
      console.log(JSON.stringify({
        owner:  { role: "owner", pumpId: "pump1", ...hashPassword(o) },
        staff1: { role: "staff", pumpId: "pump1", ...hashPassword(s) } }));
    });' "$OWNER_PW" "$STAFF_PW")"
  if gcloud secrets describe fuelcloud-users >/dev/null 2>&1; then
    printf %s "$USERS_JSON" | gcloud secrets versions add fuelcloud-users --data-file=- >/dev/null
  else
    new_secret fuelcloud-users "$USERS_JSON"
  fi
fi

step "7/9 Build with Cloud Build → store image in Artifact Registry → deploy on Cloud Run (5-8 min)"
gcloud run deploy "$SERVICE" --source . --region "$REGION" --service-account "$SA" --allow-unauthenticated \
  --set-env-vars "TARGET=gcp,BUCKET_NAME=$BUCKET,GCP_REGION=$REGION,ALERTS_TOPIC=fuelcloud-alerts,SHIFTS_TOPIC=fuelcloud-shifts" \
  --set-secrets "JWT_SECRET=fuelcloud-jwt-secret:latest,TASK_TOKEN=fuelcloud-task-token:latest,USERS_JSON=fuelcloud-users:latest" \
  --memory 512Mi --cpu 1 --min-instances 0 --max-instances 3 --concurrency 40 --timeout 60 --quiet
URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"

step "8/9 Event wiring: Pub/Sub push → Cloud Run (retries + dead-letter), Cloud Scheduler jobs"
push() {   # subscription topic path
  local endpoint="$URL$3?token=$TASK_TOKEN"
  if gcloud pubsub subscriptions describe "$1" >/dev/null 2>&1; then
    gcloud pubsub subscriptions update "$1" --push-endpoint="$endpoint" >/dev/null
  else
    gcloud pubsub subscriptions create "$1" --topic="$2" --push-endpoint="$endpoint" --ack-deadline=60 \
      --dead-letter-topic=fuelcloud-dead-letter --max-delivery-attempts=5 --min-retry-delay=10s --max-retry-delay=300s >/dev/null
  fi
  retry gcloud pubsub subscriptions add-iam-policy-binding "$1" --member="serviceAccount:$PUBSUB_SA" --role=roles/pubsub.subscriber || true
}
push fuelcloud-uploads-push fuelcloud-uploads /tasks/import
push fuelcloud-sensors-push fuelcloud-sensors /tasks/sensor
push fuelcloud-shifts-push  fuelcloud-shifts  /tasks/shift-alert

schedule() {   # job cron path
  quiet gcloud scheduler jobs delete "$1" --location="$REGION" --quiet
  gcloud scheduler jobs create http "$1" --location="$REGION" --schedule="$2" --time-zone="Asia/Kolkata" \
    --uri="$URL$3" --http-method=POST --headers="X-Task-Token=$TASK_TOKEN" --attempt-deadline=300s >/dev/null
}
schedule fuelcloud-daily-summary  "0 21 * * *" /tasks/daily-summary     # every night 9 PM IST
schedule fuelcloud-monthly-report "0 7 1 * *"  /tasks/monthly-report    # 1st of every month, 7 AM IST

step "9/9 Cloud Monitoring uptime check on /api/health"
if ! gcloud monitoring uptime list-configs --format='value(displayName)' 2>/dev/null | grep -q fuelcloud-health; then
  quiet gcloud monitoring uptime create fuelcloud-health --resource-type=uptime-url \
    --resource-labels="host=${URL#https://},project_id=$PROJECT" --path=/api/health --period=5
fi
rm -rf "$TMP"

echo
echo "================================================================"
echo " FuelCloud is live on Google Cloud:  $URL"
echo " Logins: owner / staff1  (the passwords you chose)"
echo " Health check: $URL/api/health"
echo " Owner alerts: gcloud pubsub subscriptions pull fuelcloud-alerts-inbox --auto-ack --limit=10"
echo " Tank sensor:  node scripts/tank-sensor.mjs --gcp"
echo " Console: https://console.cloud.google.com/run?project=$PROJECT"
echo "================================================================"
