import type { Credentials } from "./sigv4.ts";

export type CredentialsProvider = () => Promise<Credentials>;

type Env = Record<string, string | undefined>;

/**
 * Credentials from the environment or the role, in order:
 * 1. AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (/ AWS_SESSION_TOKEN). Lambda and CodeBuild roles arrive this way.
 * 2. The ECS/Fargate task-role endpoint (AWS_CONTAINER_CREDENTIALS_RELATIVE_URI or _FULL_URI), refreshed before expiry.
 * EC2 instance metadata is not supported; run on ECS or Lambda, or set the environment variables.
 */
export function credentialsFromEnv(env: Env = process.env, fetchImpl: typeof fetch = fetch): CredentialsProvider {
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    const creds: Credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY };
    if (env.AWS_SESSION_TOKEN) creds.sessionToken = env.AWS_SESSION_TOKEN;
    return async () => creds;
  }
  const url = env.AWS_CONTAINER_CREDENTIALS_FULL_URI ?? (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ? `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}` : undefined);
  if (!url) {
    return async () => {
      throw new Error("No AWS credentials: set AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or run with an ECS task role or Lambda execution role.");
    };
  }
  let cached: { creds: Credentials; expires: number } | undefined;
  return async () => {
    if (cached && cached.expires - Date.now() > 60_000) return cached.creds;
    const headers: Record<string, string> = {};
    if (env.AWS_CONTAINER_AUTHORIZATION_TOKEN) headers.authorization = env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const res = await fetchImpl(url, { headers });
    if (!res.ok) throw new Error(`Fetching task-role credentials failed: ${res.status}`);
    const j = (await res.json()) as { AccessKeyId: string; SecretAccessKey: string; Token?: string; Expiration?: string };
    const creds: Credentials = { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey };
    if (j.Token) creds.sessionToken = j.Token;
    cached = { creds, expires: j.Expiration ? Date.parse(j.Expiration) : Date.now() + 5 * 60_000 };
    return creds;
  };
}
