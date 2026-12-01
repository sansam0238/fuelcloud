// Amazon S3: object storage for uploaded statements and generated monthly reports.
// The browser never sees AWS keys: the API hands out short-lived presigned URLs, and the
// browser uploads / downloads the file directly to S3 (no file passes through Lambda).
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

let s3 = null;
let local = null;                 // offline mode: an in-memory "bucket"
export function useLocalBucket(map) { local = map; }
let backend = null;               // another cloud's object storage (Google Cloud Storage in gcp/server.mjs)
export function useStorageBackend(b) { backend = b; }
// WHEN_REQUIRED: no checksum fields in presigned URLs, so a plain browser PUT works.
const client = () => (s3 ??= new S3Client({ requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" }));
const BUCKET = () => process.env.BUCKET_NAME;

export async function uploadUrl(key, contentType = "text/csv") {
  if (backend) return backend.uploadUrl(key, contentType);
  if (local) return `/local-upload?key=${encodeURIComponent(key)}`;
  return getSignedUrl(client(), new PutObjectCommand({ Bucket: BUCKET(), Key: key, ContentType: contentType }), { expiresIn: 300 });
}

export async function downloadUrl(key, seconds = 7 * 24 * 3600) {
  if (backend) return backend.downloadUrl(key, seconds);
  if (local) return `/local-download?key=${encodeURIComponent(key)}`;
  return getSignedUrl(client(), new GetObjectCommand({ Bucket: BUCKET(), Key: key }), { expiresIn: seconds });
}

export async function getText(key) {
  if (backend) return backend.getText(key);
  if (local) return local.get(key);
  const r = await client().send(new GetObjectCommand({ Bucket: BUCKET(), Key: key }));
  return r.Body.transformToString("utf-8");
}

export async function putText(key, text, contentType = "text/csv; charset=utf-8") {
  if (backend) return backend.putText(key, text, contentType);
  if (local) { local.set(key, text); return; }
  await client().send(new PutObjectCommand({ Bucket: BUCKET(), Key: key, Body: text, ContentType: contentType }));
}
