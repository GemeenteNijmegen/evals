import { FilesystemBlobStore } from "./filesystem.ts";
import { credentialsFromEnv } from "./credentials.ts";
import { S3BlobStore } from "./s3.ts";
import type { BlobStore } from "./store.ts";

/**
 * Builds the store named by `STORE`:
 * - `file://<path>`: a local folder (`file:///abs/path` or `file://./relative`).
 * - `s3://<bucket>/<prefix>`: S3 or an S3-compatible server; optional `STORE_ENDPOINT` and `STORE_REGION`,
 *   credentials from the environment or role.
 */
export function storeFromUrl(url: string, env: Record<string, string | undefined> = process.env): BlobStore {
  if (url.startsWith("file://")) {
    const path = url.slice("file://".length);
    if (!path) throw new Error("STORE=file:// needs a path.");
    return new FilesystemBlobStore(path);
  }
  if (url.startsWith("s3://")) {
    const [bucket = "", ...rest] = url.slice("s3://".length).split("/");
    if (!bucket) throw new Error("STORE=s3:// needs a bucket, e.g. s3://my-bucket/evals.");
    const options: ConstructorParameters<typeof S3BlobStore>[0] = { bucket, prefix: rest.join("/"), credentials: credentialsFromEnv(env) };
    const endpoint = env.STORE_ENDPOINT || undefined;
    const region = env.STORE_REGION || env.AWS_REGION || undefined;
    if (endpoint) options.endpoint = endpoint;
    if (region) options.region = region;
    return new S3BlobStore(options);
  }
  throw new Error(`STORE must start with file:// or s3:// (got ${JSON.stringify(url)}).`);
}
