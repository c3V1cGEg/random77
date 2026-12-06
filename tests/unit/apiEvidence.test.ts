import { describe, expect, it } from "vitest";
import { evidenceBody, MASK, maskHeaders, maskUrl } from "../../src/server/api/evidence.js";
import { isSensitiveField } from "../../src/server/api/response.js";

describe("API evidence masking", () => {
  it("masks credential headers and keeps the scheme and the cookie names", () => {
    expect(
      maskHeaders({
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
        "set-cookie": "session=abc123; Path=/; HttpOnly\ncsrf=zz9; Path=/",
        cookie: "a=1; b=2",
        "x-api-key": "k-1234567890",
        "x-csrf-token": "t",
        "content-type": "application/json",
        etag: '"v1"',
      }),
    ).toEqual({
      authorization: `Bearer ${MASK}`,
      "set-cookie": `session=${MASK}\ncsrf=${MASK}`,
      cookie: `a=${MASK}; b=${MASK}`,
      "x-api-key": MASK,
      "x-csrf-token": MASK,
      "content-type": "application/json",
      etag: '"v1"',
    });
  });

  it("keeps the query of a URL and masks sensitive query values and user info", () => {
    expect(maskUrl("https://u:p@api.test/orders?page=2&api_key=SECRET1&access_token=SECRET2&q=a%20b")).toBe(`https://api.test/orders?page=2&api_key=${MASK}&access_token=${MASK}&q=a%20b`);
  });

  it("redacts bodies by field, text by pattern, and gives binary as a size", () => {
    expect(evidenceBody(Buffer.from(JSON.stringify({ id: 1, password: "pw", nested: { x_api_key: "k", error_code: "E1" } })), "application/json")).toEqual({ id: 1, password: "[REDACTED]", nested: { x_api_key: "[REDACTED]", error_code: "E1" } });
    expect(evidenceBody({ client_secret: "s", next_page_token: "n" }, undefined)).toEqual({ client_secret: "[REDACTED]", next_page_token: "n" });
    expect(evidenceBody(Buffer.from([0, 1, 2, 3]), "application/octet-stream")).toBe("[application/octet-stream 4 bytes]");
    expect(evidenceBody(Buffer.from(""), "text/plain")).toBeUndefined();
  });

  it("matches sensitive names exactly or as a suffix, but not generic suffixes", () => {
    expect(["x-api-key", "user_password", "oauth_client_secret", "Refresh-Token", "token"].every((n) => isSensitiveField(n))).toBe(true);
    expect(["error_code", "next_page_token", "session_count", "tokens"].some((n) => isSensitiveField(n))).toBe(false);
    expect(["session_id", "sessionId", "accessToken", "apiKey", "clientSecret", "x.api.key"].every((n) => isSensitiveField(n))).toBe(true);
    expect(["codeId", "nextPageToken", "sessionCount", "authorId"].some((n) => isSensitiveField(n))).toBe(false);
  });
});
