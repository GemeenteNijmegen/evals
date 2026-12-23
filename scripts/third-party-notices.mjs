// Writes the licence notices of every package with code in a bundle, as listed by esbuild's metafiles.
// Usage: node scripts/third-party-notices.mjs <out.md> <metafile.json>...
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [out, ...metafiles] = process.argv.slice(2);

const dirs = new Set();
for (const file of metafiles) {
  for (const output of Object.values(JSON.parse(readFileSync(file, "utf8")).outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      const dir = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1];
      if (dir && bytesInOutput > 0) dirs.add(dir);
    }
  }
}

const sections = new Map();
for (const dir of dirs) {
  const { name, version, license } = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const texts = readdirSync(dir)
    .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
    .sort()
    .map((f) => readFileSync(path.join(dir, f), "utf8").trim());
  // Fail the build rather than publish code without its notice.
  if (texts.length === 0) throw new Error(`${name}@${version} is bundled but has no licence file in ${dir}`);
  sections.set(`${name} ${version}`, `## ${name} ${version}\n\nLicence: ${license}\n\n${texts.map((t) => "```\n" + t + "\n```").join("\n\n")}\n`);
}

const header = "# Third-party notices\n\nThe bundles in this package contain code from the packages below, under their own licences.\n";
writeFileSync(out, [header, ...[...sections.keys()].sort().map((key) => sections.get(key))].join("\n"));
