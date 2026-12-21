#!/usr/bin/env bash

set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project)}"
REGION="${REGION:-asia-south1}"
FIRESTORE_DB="${FIRESTORE_DB:-"(default)"}"
GCS_BUCKET="${GCS_BUCKET:-${PROJECT_ID}-kaamsetu-demo}"
SERVICE_NAME="${SERVICE_NAME:-kaamsetu}"

case "$FIRESTORE_DB" in
  "'(default)'")
    FIRESTORE_DB="(default)"
    ;;
  "\"(default)\"")
    FIRESTORE_DB="(default)"
    ;;
esac

echo "Project: $PROJECT_ID"
echo "Region: $REGION"
echo "Firestore database: $FIRESTORE_DB"
echo "Bucket: $GCS_BUCKET"

gcloud config set project "$PROJECT_ID"

gcloud auth list

if [[ ! -f firebase-applet-config.json ]]; then
  echo "firebase-applet-config.json is absent."
  echo "Enter the Firebase Web app configuration for $PROJECT_ID."
  read -rp "Firebase Web app ID: " FIREBASE_APP_ID
  read -rp "Firebase browser API key: " FIREBASE_API_KEY
  read -rp "OAuth client ID (optional): " FIREBASE_OAUTH_CLIENT_ID
  read -rp "reCAPTCHA site key (optional): " FIREBASE_RECAPTCHA_SITE_KEY

  if [[ -z "$FIREBASE_APP_ID" || -z "$FIREBASE_API_KEY" ]]; then
    echo "Firebase Web app ID and browser API key are required." >&2
    exit 1
  fi

  python3 - "$PROJECT_ID" "$FIREBASE_APP_ID" "$FIREBASE_API_KEY" \
    "$FIREBASE_OAUTH_CLIENT_ID" "$FIREBASE_RECAPTCHA_SITE_KEY" "$FIRESTORE_DB" <<'PY'
import json
import sys

project_id, app_id, api_key, oauth_client_id, recaptcha_site_key, firestore_db = sys.argv[1:]
config = {
    "projectId": project_id,
    "appId": app_id,
    "apiKey": api_key,
    "authDomain": f"{project_id}.firebaseapp.com",
    "firestoreDatabaseId": firestore_db,
    "storageBucket": f"{project_id}.firebasestorage.app",
    "messagingSenderId": app_id.split(":")[1].split(":")[0] if ":" in app_id else "",
    "measurementId": "",
    "oAuthClientId": oauth_client_id,
    "recaptchaSiteKey": recaptcha_site_key,
}
with open("firebase-applet-config.json", "w", encoding="utf-8") as handle:
    json.dump(config, handle, indent=2)
    handle.write("\n")
PY
fi

gcloud services enable \
  cloudbuild.googleapis.com \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  firestore.googleapis.com \
  storage.googleapis.com \
  generativelanguage.googleapis.com

FIRESTORE_NAMES="$(gcloud firestore databases list --format='value(name)' 2>/dev/null || true)"
if [[ "$FIRESTORE_DB" == "(default)" ]] &&
   grep -Fqx "projects/$PROJECT_ID/databases/(default)" <<<"$FIRESTORE_NAMES"; then
  echo "Firestore database (default) already exists."
elif [[ "$FIRESTORE_DB" != "(default)" ]] &&
     grep -Fqx "projects/$PROJECT_ID/databases/$FIRESTORE_DB" <<<"$FIRESTORE_NAMES"; then
  echo "Firestore database $FIRESTORE_DB already exists."
elif [[ "$FIRESTORE_DB" == "(default)" ]]; then
  echo "Firestore (default) database was not found in the database list."
  echo "Run 'gcloud firestore databases list' and rerun after confirming the API is ready."
  exit 1
else
  gcloud firestore databases create \
    --database="$FIRESTORE_DB" \
    --location="$REGION" \
    --type=firestore-native
fi

if ! gcloud storage buckets describe "gs://$GCS_BUCKET" >/dev/null 2>&1; then
  gcloud storage buckets create "gs://$GCS_BUCKET" \
    --location="$REGION" \
    --uniform-bucket-level-access
fi

if ! gcloud artifacts repositories describe kaamsetu-images --location="$REGION" >/dev/null 2>&1; then
  gcloud artifacts repositories create kaamsetu-images \
    --repository-format=docker \
    --location="$REGION"
fi

if gcloud secrets describe kaamsetu-gemini-api-key >/dev/null 2>&1; then
  echo "Gemini secret already exists."
else
  gcloud secrets create kaamsetu-gemini-api-key --replication-policy=automatic
fi

read -rsp "Enter a new Gemini API key (leave blank to keep latest): " GEMINI_API_KEY
echo
if [[ -n "$GEMINI_API_KEY" ]]; then
  printf '%s' "$GEMINI_API_KEY" |
    gcloud secrets versions add kaamsetu-gemini-api-key --data-file=-
fi
unset GEMINI_API_KEY

gcloud secrets versions access latest --secret=kaamsetu-gemini-api-key >/dev/null ||
  { echo "ERROR: kaamsetu-gemini-api-key/latest is missing or unreadable." >&2; exit 1; }

if ! gcloud secrets describe kaamsetu-voice-session-secret >/dev/null 2>&1; then
  VOICE_SECRET="$(openssl rand -hex 32)"
  printf '%s' "$VOICE_SECRET" |
    gcloud secrets create kaamsetu-voice-session-secret --data-file=-
  unset VOICE_SECRET
fi

gcloud secrets versions access latest --secret=kaamsetu-voice-session-secret >/dev/null ||
  { echo "ERROR: kaamsetu-voice-session-secret/latest is missing or unreadable." >&2; exit 1; }

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
CLOUDBUILD_SA="${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"
RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"

echo "Cloud Build SA: $CLOUDBUILD_SA"
echo "Runtime SA: $RUNTIME_SA"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$CLOUDBUILD_SA" \
  --role="roles/run.admin"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$CLOUDBUILD_SA" \
  --role="roles/artifactregistry.writer"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$CLOUDBUILD_SA" \
  --role="roles/iam.serviceAccountUser"

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$CLOUDBUILD_SA" \
  --role="roles/logging.logWriter"

for secret in kaamsetu-gemini-api-key kaamsetu-voice-session-secret; do
  gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:$CLOUDBUILD_SA" \
    --role="roles/secretmanager.secretAccessor"

  gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:$RUNTIME_SA" \
    --role="roles/secretmanager.secretAccessor"
done

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:$RUNTIME_SA" \
  --role="roles/datastore.user"

gcloud storage buckets add-iam-policy-binding "gs://$GCS_BUCKET" \
  --member="serviceAccount:$RUNTIME_SA" \
  --role="roles/storage.objectAdmin"

sed -i 's/--max-instances=10/--max-instances=2/' cloudbuild.yaml

echo "Submitting Cloud Build..."
gcloud builds submit \
  --config=cloudbuild.yaml \
  --substitutions="_REGION=$REGION,_GCS_BUCKET=$GCS_BUCKET,_FIRESTORE_DB=$FIRESTORE_DB"

SERVICE_URL="$(gcloud run services describe "$SERVICE_NAME" \
  --region="$REGION" \
  --format='value(status.url)')"

echo
echo "Cloud Run URL: $SERVICE_URL"
echo "Health check:"
curl -fsS "$SERVICE_URL/api/health" || true

echo
echo "If the organization policy permits public access, run:"
echo "gcloud run services add-iam-policy-binding $SERVICE_NAME --region=$REGION --member=allUsers --role=roles/run.invoker"
echo
echo "Firebase/GCP project mismatch is not configured by this script."
echo "Verify the Firebase web app in firebase-applet-config.json belongs to $PROJECT_ID."
