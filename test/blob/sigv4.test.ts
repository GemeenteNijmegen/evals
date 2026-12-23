import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signV4 } from "../../src/blob/sigv4.ts";

const docCredentials = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };

describe("signV4", () => {
  // Worked examples from the AWS S3 docs ("Signature Calculations for the Authorization Header").
  it("matches the AWS documented GET Object signature", () => {
    const headers = signV4({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      headers: { range: "bytes=0-9" },
      payload: "",
      region: "us-east-1",
      credentials: docCredentials,
      date: new Date("2013-05-24T00:00:00Z"),
    });
    assert.equal(
      headers.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    assert.equal(headers["x-amz-date"], "20130524T000000Z");
  });

  it("matches the AWS documented list-objects signature (query string)", () => {
    const headers = signV4({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
      headers: {},
      payload: "",
      region: "us-east-1",
      credentials: docCredentials,
      date: new Date("2013-05-24T00:00:00Z"),
    });
    assert.match(headers.authorization!, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  });

  it("adds the session token header and signs it", () => {
    const headers = signV4({
      method: "GET",
      url: new URL("https://b.s3.amazonaws.com/k"),
      headers: {},
      payload: "",
      region: "eu-west-1",
      credentials: { accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" },
      date: new Date("2026-01-01T00:00:00Z"),
    });
    assert.equal(headers["x-amz-security-token"], "T");
    assert.match(headers.authorization!, /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);
  });
});
