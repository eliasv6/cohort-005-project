import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signFeedToken, type KnockConfig } from "./notifications.server";

// GET /api/notifications/token, through the notifications module.

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

/** What scripts/setup-knock.sh writes: a single-line base-64 PEM. */
const signingKey = Buffer.from(
  privateKey.export({ type: "pkcs8", format: "pem" }).toString()
).toString("base64");

const config: KnockConfig = {
  secretKey: "sk_test_secret",
  publicKey: "pk_test_public",
  signingKey,
  feedChannelId: "00000000-0000-0000-0000-000000000000",
};

function decodePart(part: string): unknown {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

describe("signFeedToken", () => {
  it("returns a 1 h RS256 user token for the session user, never cached", async () => {
    const response = await signFeedToken(7, config);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");

    const body = await response.json();
    expect(body).toEqual({ userId: "7", token: expect.any(String) });

    const [header, payload, signature] = body.token.split(".");
    expect(decodePart(header)).toMatchObject({ alg: "RS256" });
    const claims = decodePart(payload) as {
      sub: string;
      iat: number;
      exp: number;
    };
    expect(claims.sub).toBe("7");
    expect(claims.exp - claims.iat).toBe(3600);
    expect(
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url")
      )
    ).toBe(true);
  });

  it("sends no key material to the client", async () => {
    const text = await (await signFeedToken(7, config)).text();

    expect(text).not.toContain(config.secretKey);
    expect(text).not.toContain(config.signingKey);
    expect(text).not.toContain("PRIVATE KEY");
  });

  it("returns 204 when Knock is not configured", async () => {
    const response = await signFeedToken(7, null);

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });

  it("throws a 401 when there is no session user", async () => {
    await expect(signFeedToken(null, config)).rejects.toMatchObject({
      init: { status: 401 },
    });
    await expect(signFeedToken(null, null)).rejects.toMatchObject({
      init: { status: 401 },
    });
  });
});
