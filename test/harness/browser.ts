/**
 * A minimal browser for auth tests: a cookie jar per origin and manual redirect handling, so a test can follow the
 * real login flow (app -> IdP -> app) or stop at any hop.
 *
 *   const b = new Browser();
 *   const r = await b.get(`${t.baseUrl}/auth/login?returnTo=%2F`);             // follows redirects by default
 *   const hop = await b.get(`${t.baseUrl}/auth/login`, { follow: false });      // one hop: hop.status, hop.location
 *   b.cookie(t.baseUrl, "__Host-session")                                       // value, or undefined
 *   b.setCookies                                                                // every raw Set-Cookie line received
 *
 * Secure cookies are kept over http: the tests run on 127.0.0.1, which real browsers also treat as secure.
 */
export interface BrowserResponse {
  status: number;
  headers: Headers;
  /** Raw body text; JSON bodies are also parsed into `json` (undefined when it is not JSON). */
  text: string;
  json: any;
  /** Resolved `Location` header of a redirect, if any. */
  location?: string;
  /** URL of the last request made. */
  url: string;
}

export interface BrowserRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Follow redirects (default true). */
  follow?: boolean;
}

export class Browser {
  private jar = new Map<string, Map<string, string>>();
  setCookies: string[] = [];

  cookie(url: string, name: string): string | undefined {
    return this.jar.get(new URL(url).origin)?.get(name);
  }

  setCookie(url: string, name: string, value: string): void {
    const origin = new URL(url).origin;
    if (!this.jar.has(origin)) this.jar.set(origin, new Map());
    this.jar.get(origin)!.set(name, value);
  }

  get(url: string, opts: BrowserRequest = {}) {
    return this.request(url, { ...opts, method: "GET" });
  }

  async request(url: string, opts: BrowserRequest = {}): Promise<BrowserResponse> {
    let method = opts.method ?? "GET";
    let body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    for (let hops = 0; ; hops++) {
      const origin = new URL(url).origin;
      const cookies = [...(this.jar.get(origin) ?? [])].map(([k, v]) => `${k}=${v}`).join("; ");
      const headers: Record<string, string> = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookies ? { cookie: cookies } : {}), ...opts.headers };
      const res = await fetch(url, { method, headers, body, redirect: "manual" });
      for (const line of res.headers.getSetCookie()) this.store(origin, line);
      const text = await res.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {}
      const location = res.headers.get("location") ? new URL(res.headers.get("location")!, url).toString() : undefined;
      if (location && opts.follow !== false && res.status >= 300 && res.status < 400) {
        if (hops > 10) throw new Error("too many redirects");
        url = location;
        method = "GET";
        body = undefined;
        continue;
      }
      return { status: res.status, headers: res.headers, text, json, location, url };
    }
  }

  private store(origin: string, line: string): void {
    this.setCookies.push(line);
    const [pair, ...attrs] = line.split(";").map((s) => s.trim());
    const eq = pair!.indexOf("=");
    const name = pair!.slice(0, eq);
    const value = pair!.slice(eq + 1);
    const maxAge = attrs.find((a) => /^max-age=/i.test(a));
    const expires = attrs.find((a) => /^expires=/i.test(a));
    const gone = (maxAge && Number(maxAge.split("=")[1]) <= 0) || (expires && Date.parse(expires.split("=")[1]!) <= Date.now());
    if (!this.jar.has(origin)) this.jar.set(origin, new Map());
    if (gone) this.jar.get(origin)!.delete(name);
    else this.jar.get(origin)!.set(name, value);
  }
}
