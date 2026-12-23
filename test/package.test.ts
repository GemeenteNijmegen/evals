import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const BUNDLES = ["dist/aws/web/dist/web/index.mjs", "dist/aws/web/web/dist/app.js", "dist/aws/worker/index.mjs", "dist/aws/dead-letter/index.mjs"];

/** `npm pack` of this repo, installed in an empty folder outside it, as a consumer would get it. */
let tmp: string;
let consumer: string;
let pkg: string;
let files: string[];

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "evals-pack-"));
  await run("npm", ["pack", "--pack-destination", tmp]);
  const tarball = (await readdir(tmp)).find((f) => f.endsWith(".tgz"))!;
  consumer = path.join(tmp, "consumer");
  await run("npm", ["install", "--offline", "--no-audit", "--no-fund", "--prefix", consumer, path.join(tmp, tarball)], { cwd: tmp });
  pkg = path.join(consumer, "node_modules/@gemeentenijmegen/evals");
  files = (await readdir(pkg, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.relative(pkg, path.join(e.parentPath, e.name)));
});
after(() => rm(tmp, { recursive: true, force: true }));

/** The packages whose code is in a bundle, read from the module path comments esbuild leaves in its output. */
async function bundledPackages(): Promise<Set<string>> {
  const names = new Set<string>();
  for (const bundle of BUNDLES) {
    const code = await readFile(path.join(pkg, bundle), "utf8");
    for (const [, modulePath] of code.matchAll(/^\s*(?:\/\/ |")(node_modules\/[^"\n]+?)(?:"\(.*)?$/gm)) {
      const [, name] = /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(modulePath!)!;
      names.add(name!);
    }
  }
  return names;
}

describe("the npm package", () => {
  it("is @gemeentenijmegen/evals at the version of package.json, under EUPL-1.2, ready to publish", async () => {
    const { version } = JSON.parse(await readFile("package.json", "utf8"));
    const manifest = JSON.parse(await readFile(path.join(pkg, "package.json"), "utf8"));
    assert.equal(manifest.name, "@gemeentenijmegen/evals");
    assert.equal(manifest.version, version);
    assert.equal(manifest.license, "EUPL-1.2");
    assert.equal(manifest.private, undefined);
    assert.match(await readFile(path.join(pkg, "LICENSE"), "utf8"), /EUROPEAN UNION PUBLIC LICENCE v\. 1\.2/);
  });

  it("holds the bundles, the UI, the example content and the deployment docs", () => {
    for (const file of [...BUNDLES, "dist/aws/web/web/index.html", "dist/aws/web/web/styles.css", "dist/aws/web/examples/content/scenarios/refund-outside-policy.yaml", "docs/deploy-aws.md"]) {
      assert.ok(files.includes(file), `missing ${file}`);
    }
  });

  it("holds no sources, tests, working notes, local data or .env files", () => {
    const allowed = /^(dist\/aws\/(web|worker|dead-letter)\/|docs\/deploy-aws\.md$|(package\.json|LICENSE|README\.md|THIRD-PARTY-NOTICES\.md)$)/;
    assert.deepEqual(files.filter((f) => !allowed.test(f)), []);
    assert.deepEqual(files.filter((f) => /(^|\/)(\.scratch|\.env|data|test|node_modules)|\.zip$/.test(f)), []);
  });

  it("installs without any dependencies", async () => {
    assert.deepEqual((await readdir(path.join(consumer, "node_modules"))).filter((e) => !e.startsWith(".")), ["@gemeentenijmegen"]);
  });

  it("has a licence notice for every package whose code is in a bundle", async () => {
    const bundled = await bundledPackages();
    for (const name of ["express", "openid-client", "yaml", "zod"]) assert.ok(bundled.has(name), `${name} not found in the bundles`);
    const notices = await readFile(path.join(pkg, "THIRD-PARTY-NOTICES.md"), "utf8");
    const sections = new Map(notices.split(/^## /m).slice(1).map((s) => [s.slice(0, s.indexOf("\n")).replace(/ [^ ]+$/, ""), s]));
    assert.deepEqual([...bundled].filter((name) => !/```\n[\s\S]{100,}```/.test(sections.get(name) ?? "")), []);
  });

  it("starts the web bundle with file storage and serves the app", async () => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = s.address() as net.AddressInfo;
        s.close(() => resolve(port));
      });
    });
    let child: ChildProcess | undefined;
    try {
      let stderr = "";
      await new Promise<void>((resolve, reject) => {
        child = spawn(process.execPath, ["dist/web/index.mjs"], {
          cwd: path.join(pkg, "dist/aws/web"),
          env: { PATH: process.env.PATH, STORE: `file://${path.join(tmp, "store")}`, AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`, ALLOW_UNAUTHENTICATED: "true", QUEUE: "sqs://http://127.0.0.1:1/000000000000/evals-work" },
        });
        child.stderr!.on("data", (d) => (stderr += d));
        child.stdout!.on("data", (d) => String(d).includes("evals listening") && resolve());
        child.on("close", (code) => reject(new Error(`exited ${code}: ${stderr}`)));
      });
      const get = async (route: string) => {
        const res = await fetch(`http://127.0.0.1:${port}${route}`);
        assert.equal(res.status, 200, route);
        return res.text();
      };
      assert.match(await get("/"), /<title>Evals<\/title>/);
      assert.ok((await get("/dist/app.js")).length > 0);
      assert.match(await get("/api/scenarios"), /refund-outside-policy/); // the empty store was seeded from the package
    } finally {
      child?.kill();
    }
  });
});
