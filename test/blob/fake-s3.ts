import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeS3Options {
  /** Behave like an S3-compatible store that ignores If-None-Match / If-Match. */
  ignoreConditionals?: boolean;
  /** List page size, to exercise continuation tokens. */
  pageSize?: number;
}

export interface FakeS3 {
  endpoint: string;
  /** Every request's method, path and headers, in order. */
  requests: { method: string; path: string; headers: IncomingMessage["headers"] }[];
  close(): Promise<void>;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** A small in-memory S3 (path-style) with conditional writes, ListObjectsV2 and 412/404 error semantics. */
export async function startFakeS3(options: FakeS3Options = {}): Promise<FakeS3> {
  const objects = new Map<string, { body: string; etag: string }>();
  const requests: FakeS3["requests"] = [];
  const pageSize = options.pageSize ?? 1000;

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url!, "http://x");
    requests.push({ method: req.method!, path: req.url!, headers: req.headers });
    const send = (status: number, text = "", headers: Record<string, string> = {}) => {
      res.writeHead(status, headers);
      res.end(text);
    };
    if (!req.headers.authorization?.startsWith("AWS4-HMAC-SHA256 ")) return send(403, "<Error><Code>AccessDenied</Code></Error>");

    // Path style: /<bucket>/<key...>
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = rest.map(decodeURIComponent).join("/");
    const full = `${bucket}/${key}`;

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const token = url.searchParams.get("continuation-token") ?? "";
      const all = [...objects.entries()]
        .filter(([k]) => k.startsWith(`${bucket}/`) && k.slice(bucket!.length + 1).startsWith(prefix))
        .map(([k, v]) => [k.slice(bucket!.length + 1), v] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .filter(([k]) => k > token);
      const page = all.slice(0, pageSize);
      const truncated = all.length > page.length;
      const contents = page.map(([k, v]) => `<Contents><Key>${xml(k)}</Key><ETag>&quot;${v.etag}&quot;</ETag></Contents>`).join("");
      return send(
        200,
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${xml(page.at(-1)![0])}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`,
        { "content-type": "application/xml" },
      );
    }

    const current = objects.get(full);
    if (req.method === "GET") {
      if (!current) return send(404, "<Error><Code>NoSuchKey</Code></Error>");
      return send(200, current.body, { etag: `"${current.etag}"` });
    }
    if (req.method === "PUT") {
      if (!options.ignoreConditionals) {
        if (req.headers["if-none-match"] === "*" && current) return send(412, "<Error><Code>PreconditionFailed</Code></Error>");
        const ifMatch = req.headers["if-match"];
        if (ifMatch !== undefined) {
          if (!current) return send(404, "<Error><Code>NoSuchKey</Code></Error>");
          if (ifMatch !== `"${current.etag}"`) return send(412, "<Error><Code>PreconditionFailed</Code></Error>");
        }
      }
      const etag = createHash("md5").update(body).digest("hex");
      objects.set(full, { body, etag });
      return send(200, "", { etag: `"${etag}"` });
    }
    if (req.method === "DELETE") {
      objects.delete(full);
      return send(204);
    }
    return send(405);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
