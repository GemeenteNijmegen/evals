// Fails unless the release tag is `v` followed by the version in package.json.
// The release workflow runs this before publishing; run it yourself before pushing a tag:
//   node scripts/check-release-tag.mjs v1.2.3
import { readFileSync } from "node:fs";

const tag = process.argv[2];
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

if (tag !== `v${version}`) {
  console.error(`Tag ${tag ?? "(none given)"} does not match package version ${version}: expected v${version}.`);
  process.exit(1);
}
