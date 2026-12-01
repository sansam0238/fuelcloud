# FuelCloud — cloud platform for petrol pump operations

Serverless, event-driven, multi-tenant SaaS on AWS. Staff record shift readings from their phones,
the owner uploads the day's UPI/bank statement, and the cloud reconciles stock, cash and UPI,
detects leaks and fraud, forecasts turnover and profit for the next 1–12 months, and emails reports.

## Architecture

```
                         ┌──────────────────────── Amazon CloudFront (CDN, HTTPS, edge caching) ───────────────────────┐
 Phone / laptop  ──────► │  /*      → S3 bucket  web/   (private, Origin Access Control)                                │
                         │  /api/*  → Lambda Function URL → AppFunction (API, ML, P&L)  ──► DynamoDB (1 partition/pump) │
                         └──────────────────────────────────────────────┬─────────────────────────────────▲─────────────┘
                                                                        │ Cognito JWT check               │
                                                                Amazon Cognito (owner / staff)            │
 Statement upload:  browser ──presigned PUT──► S3 uploads/ ──event──► SQS queue ──► ImportFunction ───────┤
                                                                         └─(3 failures)─► Dead-letter queue ─► CloudWatch alarm
 Change data capture:  DynamoDB Streams ──(filter: new SHIFT)──► StreamAlertsFunction ──► SNS ──► owner email
 Schedules (EventBridge Scheduler):  9 PM daily ──► DailySummaryFunction (+ festival reminders from SSM Parameter Store) ──► SNS
                                     1st of month ──► Step Functions workflow: ListPumps → Map[BuildReport → S3 reports/ → SNS]
                                     Sunday 2 AM ──► WeeklyBackupFunction ──► DynamoDB export to S3 backups/   (+ point-in-time recovery, S3 versioning)
 Photo OCR:  phone ──presigned PUT──► S3 ocr/ ──► App Lambda ──► Amazon Textract (handwriting) ──► form values
 IoT:  tank gauge ──MQTT──► AWS IoT Core ──topic rule──► SensorFunction ──► DynamoDB (+ SNS alert: low stock / water in tank)
 Optional IaaS comparison:  EC2 t3.micro VM (Amazon Linux, Docker, IMDSv2, SSM Session Manager, security group) running the same container
 Observability & cost: X-Ray tracing · CloudWatch logs (14 days), alarms, ops dashboard · AWS Budgets · DynamoDB auto scaling
 Delivery: SAM (Infrastructure as Code) · GitHub Actions CI · Docker image for offline/local runs
```

### Cloud concepts used

| Concept | Where |
|---|---|
| Service models: SaaS / FaaS / DBaaS | The app is SaaS for pump owners; runs on Lambda (FaaS), DynamoDB, Cognito |
| Content delivery network | CloudFront serves the site from edge locations (India included), HTTPS, compression, security headers |
| Object storage + lifecycle | S3: website, uploads (deleted after 90 days), reports (365 days); presigned URLs; encryption; public access blocked |
| Serverless & elasticity | 5 Lambda functions scale from zero; DynamoDB capacity auto-scales 5→10 units |
| Event-driven architecture | S3 event → SQS → Lambda; DynamoDB Streams → Lambda; EventBridge schedules → Lambda |
| Messaging, decoupling, fault tolerance | SQS queue with retries and a dead-letter queue; SNS pub/sub for alerts |
| Multi-tenancy | One table, one partition key per pump; the Cognito token's `pumpId` decides which data a user can touch |
| Security & IAM | Cognito auth, owner/staff roles, JWT verified on every call, least-privilege role per function, HTTPS-only bucket policy, encryption at rest |
| Observability | X-Ray traces, CloudWatch logs, alarms (API errors, DLQ), ops dashboard |
| Infrastructure as Code, DevOps | Whole stack in `template.yaml` (SAM/CloudFormation); `scripts/deploy.sh`; GitHub Actions runs tests + template lint |
| Containerisation | `Dockerfile` / `docker-compose.yml` for the offline version |
| Cost optimisation | Provisioned DynamoDB inside free tier, log retention, S3 lifecycle, budget alert |
| Scalability testing | `scripts/loadtest.mjs` + CloudWatch dashboard |
| Workflow orchestration | Step Functions state machine for the monthly report (Map state, retries, catch, direct SNS integration) |
| Backup & disaster recovery | DynamoDB point-in-time recovery (any second, 35 days), weekly table export to S3, S3 versioning |
| Externalised configuration | Festival calendar in SSM Parameter Store, editable without redeploying |
| Virtualization / IaaS | Optional EC2 VM running the same Docker container, to compare with Lambda (FaaS) |
| CI/CD | GitHub Actions: `test.yml` on every push, `deploy.yml` deploys the stack and website |
| Cloud AI (OCR) | Amazon Textract reads a photo of the handwritten shift register and fills the form |
| Internet of Things | AWS IoT Core: MQTT topics, topic rule (SQL) → Lambda, thing registry, device policy; simulated tank gauge |

### Where the data comes from (realistic)

| Today | Next | Future scope |
|---|---|---|
| Staff enter meter readings, cash/UPI totals and tank dips per shift (2 minutes) | Owner uploads the daily UPI/bank statement CSV → exact UPI payments, fees and fraud check | Dispenser/tank-gauge data via the oil company's automation system (needs OMC approval; DIY hardware near fuel is not allowed) |

### Photo → auto-fill and IoT tank sensors

- **📷 Scan register photo** (Enter data): staff photograph the handwritten register; the photo goes straight to S3, Amazon Textract reads the handwriting, and nozzle readings, cash/UPI/card/credit and attendant are filled in (yellow) for checking. A sample photo is included. Offline mode returns the sample's text.
- **📡 Live tank sensors** (Dashboard): a simulated certified tank gauge publishes level, temperature and water-in-tank every 5 s to AWS IoT Core. The topic rule invokes a Lambda that stores readings and emails alerts below the low-stock level or when water exceeds 20 mm (one alert per hour per tank).
  - Offline: `npm run sensor -- --local http://localhost:3000` (add `--water` or `--drain` to trigger alerts)
  - AWS: `npm run sensor -- --pump pump1`
  - Real gauges would connect with an X.509 certificate attached to the `fuelcloud-tank-gauge` IoT policy. DIY sensors near fuel are not allowed; this models a certified ATG integration.

### Festival offers & marketing (for the pump owner)

- Festival calendar for the next 90 days with ready-made offer ideas (Christmas cake, Sankranti kite, monsoon umbrella, truckers' tea...).
- The owner creates offers by hand: fuel, vehicle, minimum litres or ₹, gift and its cost, stock.
- Staff enter how many gifts they gave in each shift closing.
- Offer performance: litres/day during the offer vs the same number of days before, extra gross profit, gift cost, net gain, ROI, and the extra litres needed to break even. The demo offer shows a loss on purpose: the app tells the owner to try a cheaper gift.
- The nightly email reminds the owner of festivals with no offer planned and low gift stock.
- Marketing playbook: festival offers, fleet tie-ups, mandatory free services as a draw, oil-company loyalty enrolment, WhatsApp broadcasts, Google Maps profile, free check-ups, measuring every offer.

### Machine learning

- **Turnover & profit forecast (1, 3, 6, 12 months)**: seasonal trend regression on log(litres) per product (ridge-regularised trend + month-of-year seasonality), compared with a seasonal-naive baseline by back-testing the last 6 months; the better model is used. Ranges are never narrower than the back-test error. Needs 12–24 months of past monthly sales (from oil-company invoices).
- **7-day demand forecast**: moving average × day-of-week seasonality, back-tested accuracy, "order tanker by" date.
- **Anomaly detection**: sign test for slow leaks hidden inside tolerance, robust z-score outliers, repeat cash shortages per attendant, UPI statement vs shift mismatch.

---

## A. Run it on your laptop (no AWS, 2 minutes)

Needs Node.js 20+ (`node --version`).

```
cd src && npm install && cd ..
npm test            # should end with: pass 18, fail 0
npm run local       # http://localhost:3000   owner / owner1234   or   staff / staff1234
```

Demo flow: **Settings → Load demo data** → **Enter data → Download sample statement → Choose CSV file** (upload it) → **DSR & Cash** (see the ₹1,200 "missing in bank") → **Business & Profit** (forecast, P&L, leakage) → **Generate monthly report**.

Or with Docker: `docker compose up --build` → http://localhost:3000

## B. Put it online on AWS

One-time setup:
1. AWS account on the **Free plan**, region **ap-south-1 (Mumbai)**.
2. IAM user `fuelcloud-admin` with AdministratorAccess → access key for CLI.
3. Install AWS CLI and SAM CLI (Mac: `brew install awscli aws-sam-cli`), then `aws configure` (region `ap-south-1`).

Deploy (first time asks questions; use stack name **fuelcloud**, lowercase):

```
./scripts/deploy.sh
```

| Question | Answer |
|---|---|
| Parameter Stage | `dev` |
| Parameter AlertEmail | owner's email |
| Parameter MonthlyBudgetUSD | `2` |
| Confirm changes before deploy | `n` |
| Allow SAM CLI IAM role creation | `y` |
| Disable rollback | `n` |
| AppFunction has no authentication. Is this okay? | `y` |
| Save arguments to configuration file | `y` (Enter, Enter) |

It builds, deploys (~5–8 minutes the first time, CloudFront is the slow part), uploads the website and prints **Website: https://xxxx.cloudfront.net**.

Then:
```
./scripts/create-users.sh        # owner + staff1 for pump1
```
Confirm the **AWS Notification – Subscription Confirmation** email, or alerts won't arrive.

Load test the live site (watch the CloudWatch dashboard from the `DashboardUrl` output):
```
node scripts/loadtest.mjs https://xxxx.cloudfront.net owner 'your-password' 300 30
```

Run the scheduled jobs by hand for a demo:
```
aws lambda invoke --function-name <DailySummaryFunctionName output> out.json
aws stepfunctions start-execution --state-machine-arn <MonthlyReportWorkflowArn output>   # watch it in the Step Functions console
aws lambda invoke --function-name <WeeklyBackupFunctionName output> out.json
```

EC2 vs Lambda comparison (virtualization / IaaS), turn on, test, then turn off:
```
sam deploy --parameter-overrides DeployVM=true && ./scripts/deploy.sh      # prints VM: http://ec2-....amazonaws.com
node scripts/loadtest.mjs http://ec2-....amazonaws.com owner owner1234 300 30
sam deploy --parameter-overrides DeployVM=false                             # deletes the VM
```
(The VM runs the offline container, so log in with owner / owner1234 there.)

Delete everything: `aws s3 rm s3://<BucketName>/ --recursive && sam delete --stack-name fuelcloud`

### Cost

All services used have free allowances that cover one pump (Lambda, DynamoDB 5–10 units, SQS, SNS, CloudFront, EventBridge Scheduler, CloudWatch 10 alarms/3 dashboards, X-Ray). S3 storage of a few MB costs a few paise. The budget emails you above $2/month.

### Troubleshooting

| Problem | Fix |
|---|---|
| Website shows AccessDenied right after deploy | Wait 5 minutes (CloudFront is still spreading), then refresh. Re-run `./scripts/deploy.sh` if `index.html` wasn't uploaded. |
| Bucket name error during deploy | The stack name must be lowercase letters/numbers/hyphens (use `fuelcloud`). |
| Upload stuck at "processing" | CloudWatch → Log groups → `/aws/lambda/fuelcloud-ImportFunction…`; a file that fails 3 times lands in the dead-letter queue and raises an alarm. |
| "Wrong username or password" | Re-run `./scripts/create-users.sh`. |
| No emails | Confirm the SNS subscription email (check spam). |

## C. Put it online on Google Cloud (multi-cloud)

The same app also runs on Google Cloud. The business code in `src/` is cloud-neutral; `gcp/adapters.mjs`
plugs in Google services in place of the AWS ones, and `scripts/deploy-gcp.sh` creates everything.

| Job | AWS version | Google Cloud version |
|---|---|---|
| Run the app (serverless, scale to zero) | Lambda + Function URL | Cloud Run (container) |
| Build & image registry | SAM build | Cloud Build + Artifact Registry |
| Database (NoSQL, one partition per pump) | DynamoDB (+ TTL, PITR) | Firestore (+ TTL policy, weekly backups) |
| File storage, signed URLs, lifecycle | S3 | Cloud Storage |
| Upload → import pipeline | S3 event → SQS → Lambda (+ DLQ) | Storage notification → Pub/Sub push → Cloud Run (+ dead-letter topic) |
| Instant cash-short alert | DynamoDB Streams → Lambda | Pub/Sub topic `fuelcloud-shifts` → Cloud Run |
| Owner alerts | SNS email | Pub/Sub topic `fuelcloud-alerts` |
| Nightly summary / monthly report | EventBridge Scheduler (+ Step Functions) | Cloud Scheduler |
| Register photo OCR | Textract | Cloud Vision |
| IoT tank gauge | IoT Core (MQTT) | Pub/Sub topic `fuelcloud-sensors` |
| Login, roles | Cognito user pool + groups | Signed tokens, users and key in Secret Manager |
| Permissions | IAM roles | Least-privilege service account |
| Monitoring | CloudWatch + X-Ray | Cloud Logging + Monitoring uptime check |

**Steps (Mac):**
1. Create a project at https://console.cloud.google.com and turn on billing for it (free credits / free tier cover this demo).
2. In the terminal:
   ```bash
   brew install --cask google-cloud-sdk
   gcloud auth login
   gcloud config set project YOUR_PROJECT_ID
   cd src && npm install && cd ..
   cd gcp && npm install && cd ..
   chmod +x scripts/*.sh
   ./scripts/deploy-gcp.sh
   ```
   It asks for the `owner` and `staff1` passwords, then prints the live link (about 10 minutes the first time).
3. After a code change: `./scripts/deploy-gcp.sh` again.
4. See owner alerts: `gcloud pubsub subscriptions pull fuelcloud-alerts-inbox --auto-ack --limit=10`
5. Tank sensor: `node scripts/tank-sensor.mjs --gcp --every 10`
6. Delete everything afterwards: delete the project in the console (IAM & Admin → Settings → Shut down).

## Project structure

```
template.yaml            All AWS resources (SAM / CloudFormation)
scripts/deploy.sh        Build + deploy + publish website + CDN refresh
scripts/create-users.sh  Cognito logins per pump (tenant)
scripts/loadtest.mjs     Concurrency / latency test
src/index.mjs            Lambda handlers: API, SQS import, stream alerts, daily + monthly jobs
src/lib/recon.mjs        Validation, DSR stock + cash reconciliation, dashboard
src/lib/upicsv.mjs       UPI/bank statement parser, UPI-vs-shift check, sample statement
src/lib/ml.mjs           Ridge regression, turnover forecast with back-testing
src/lib/analytics.mjs    Leak/outlier/attendant insights, 7-day demand forecast
src/lib/business.mjs     P&L: gross profit, margins, break-even, leakage, ROI
src/lib/storage.mjs      S3 presigned URLs, reports
src/lib/offers.mjs       Festival calendar, offers, redemptions, offer ROI
src/lib/ocr.mjs          Textract call + register parser (handwriting fixes)
src/lib/iot.mjs          Tank sensor readings, alerts, live/history
scripts/tank-sensor.mjs  Simulated IoT tank gauge (MQTT to IoT Core, or offline)
src/lib/db.mjs           DynamoDB single-table access
src/lib/auth.mjs         Cognito login + JWT verification
src/lib/dipchart.mjs     Dip cm → litres (also used in the browser)
src/public/index.html    Web app (English / Hindi / Marathi staff screens)
local/                   Offline mode: in-memory DynamoDB, S3, SQS, SNS
test/app.test.mjs        14 unit + integration tests
Dockerfile               Container for the offline version
```
