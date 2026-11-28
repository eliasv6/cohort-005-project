import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

// ─── Knock keys ───
// scripts/setup-knock.sh writes these four keys to .env. Nothing else loads
// .env into process.env, so outside production this reads them from .env on
// purpose, and only them. A key already in the environment wins. Without all
// four, the module runs on the in-memory fake and the app works as before.

export type KnockConfig = {
  secretKey: string;
  publicKey: string;
  signingKey: string;
  feedChannelId: string;
};

const KEYS = [
  "KNOCK_API_KEY",
  "KNOCK_PUBLIC_API_KEY",
  "KNOCK_SIGNING_KEY",
  "KNOCK_FEED_CHANNEL_ID",
] as const;

type KnockEnv = Partial<Record<(typeof KEYS)[number], string>>;

function readDotEnv(path: string): KnockEnv {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const parsed = parseEnv(content);
  return Object.fromEntries(KEYS.map((key) => [key, parsed[key]]));
}

export function loadKnockConfig(
  env: NodeJS.ProcessEnv = process.env,
  dotEnvPath = ".env"
): KnockConfig | null {
  const fromFile = env.NODE_ENV === "production" ? {} : readDotEnv(dotEnvPath);
  const value = (key: (typeof KEYS)[number]) => env[key] || fromFile[key];

  const secretKey = value("KNOCK_API_KEY");
  const publicKey = value("KNOCK_PUBLIC_API_KEY");
  const signingKey = value("KNOCK_SIGNING_KEY");
  const feedChannelId = value("KNOCK_FEED_CHANNEL_ID");

  if (secretKey && publicKey && signingKey && feedChannelId) {
    return { secretKey, publicKey, signingKey, feedChannelId };
  }

  const missing = KEYS.filter((key) => !value(key));
  if (missing.length < KEYS.length) {
    console.warn(
      `[notifications] Knock is not configured: missing ${missing.join(", ")}. Using the in-memory fake.`
    );
  }
  return null;
}
