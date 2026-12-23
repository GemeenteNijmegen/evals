import { credentialsFromEnv, type CredentialsProvider } from "./credentials.ts";
import { signedFetch } from "./signed-fetch.ts";
import { uriEncode } from "./sigv4.ts";
import type { BlobStore } from "./store.ts";

export interface S3Options {
  bucket: string;
  /** Key prefix inside the bucket, e.g. "evals/". Normalised to end with "/" unless empty. */
  prefix?: string;
  /** Custom endpoint (MinIO, LocalStack): path-style addressing. Omit for AWS. */
  endpoint?: string;
  region?: string;
  credentials?: CredentialsProvider;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

const unquote = (etag: string) => etag.replace(/^W\//, "").replace(/^"|"$/g, "");
const decodeXmlEntities = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** The text of the first `<name>` element of an XML response, entities decoded. */
const xmlElementText = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeXmlEntities(m[1]!) : undefined;
};

/** S3 and S3-compatible backend over a small SigV4 `fetch` wrapper (no AWS SDK). */
export class S3BlobStore implements BlobStore {
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly base: URL;
  private readonly pathStyle: boolean;
  private readonly request: ReturnType<typeof signedFetch>;

  constructor(options: S3Options) {
    this.bucket = options.bucket;
    this.prefix = options.prefix ? options.prefix.replace(/^\/+/, "").replace(/\/*$/, "/") : "";
    const region = options.region ?? "us-east-1";
    this.pathStyle = Boolean(options.endpoint) || this.bucket.includes(".");
    this.base = new URL(options.endpoint ?? (this.pathStyle ? `https://s3.${region}.amazonaws.com` : `https://${this.bucket}.s3.${region}.amazonaws.com`));
    this.request = signedFetch({ region, service: "s3", credentials: options.credentials ?? credentialsFromEnv(), ...(options.fetch ? { fetch: options.fetch } : {}) });
  }

  private urlFor(key: string, query: [string, string][] = []): URL {
    const path = [...(this.pathStyle ? [this.bucket] : []), ...(key === "" ? [] : (this.prefix + key).split("/"))].map(uriEncode).join("/");
    const q = query.map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`).join("&");
    return new URL(`${this.base.origin}/${path}${q ? `?${q}` : ""}`);
  }

  private send(method: string, url: URL, body?: string, headers: Record<string, string> = {}): Promise<Response> {
    return this.request({ method, url, headers, ...(body === undefined ? {} : { body }) });
  }

  private async fail(op: string, res: Response): Promise<never> {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`S3 ${op} failed: ${res.status} ${text}`);
  }

  async get(key: string) {
    const res = await this.send("GET", this.urlFor(key));
    if (res.status === 404) {
      await res.arrayBuffer();
      return undefined;
    }
    if (!res.ok) return this.fail("GET", res);
    return { body: await res.text(), etag: unquote(res.headers.get("etag") ?? "") };
  }

  /**
   * A conditional PUT: true when written, false when `refused` says the condition did it, an error for anything else,
   * so a missing bucket or a permission problem is never mistaken for a lost race.
   */
  private async putConditional(key: string, body: string, headers: Record<string, string>, refused: (res: Response, text: string) => boolean): Promise<boolean> {
    const res = await this.send("PUT", this.urlFor(key), body, headers);
    if (res.ok) {
      await res.arrayBuffer();
      return true;
    }
    const text = await res.text().catch(() => "");
    if (refused(res, text)) return false;
    throw new Error(`S3 PUT failed: ${res.status} ${text.slice(0, 300)}`);
  }

  /** If-None-Match: 412 (the key exists) or 409 (a concurrent conditional write is in progress). A 404 is an error (NoSuchBucket...). */
  putIfAbsent(key: string, body: string) {
    return this.putConditional(key, body, { "if-none-match": "*" }, (res) => res.status === 412 || res.status === 409);
  }

  /** If-Match: 412 (the ETag changed), 409 (concurrent write) or 404 NoSuchKey (the key is gone). Any other 404 is an error. */
  putIfMatch(key: string, body: string, etag: string) {
    return this.putConditional(key, body, { "if-match": `"${unquote(etag)}"` }, (res, text) => res.status === 412 || res.status === 409 || (res.status === 404 && text.includes("NoSuchKey")));
  }

  async put(key: string, body: string) {
    const res = await this.send("PUT", this.urlFor(key), body);
    if (!res.ok) await this.fail("PUT", res);
    await res.arrayBuffer();
  }

  async delete(key: string) {
    const res = await this.send("DELETE", this.urlFor(key));
    if (!res.ok && res.status !== 404) await this.fail("DELETE", res);
    await res.arrayBuffer();
  }

  async list(prefix: string) {
    const out: { key: string; etag: string }[] = [];
    let token: string | undefined;
    do {
      const query: [string, string][] = [["list-type", "2"], ["prefix", this.prefix + prefix]];
      if (token) query.push(["continuation-token", token]);
      const res = await this.send("GET", this.urlFor("", query));
      if (!res.ok) return this.fail("LIST", res);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = xmlElementText(m[1]!, "Key");
        if (key !== undefined) out.push({ key: key.slice(this.prefix.length), etag: unquote(xmlElementText(m[1]!, "ETag") ?? "") });
      }
      token = xmlElementText(xml, "IsTruncated") === "true" ? xmlElementText(xml, "NextContinuationToken") : undefined;
    } while (token);
    return out;
  }
}
