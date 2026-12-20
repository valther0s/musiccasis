export interface Config {
  firebaseProjectId: string;
  firebaseClientEmail: string;
  firebasePrivateKey: string;
  secret: string;
  youtubeApiKey: string;
  publicUrl: string;
}

export class ConfigError extends Error {}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = (env[name] ?? "").trim();
  if (!value) throw new ConfigError(`Missing required environment variable: ${name}`);
  return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const firebaseProjectId = required(env, "FIREBASE_PROJECT_ID");
  const firebaseClientEmail = required(env, "FIREBASE_CLIENT_EMAIL");
  let firebasePrivateKey = required(env, "FIREBASE_PRIVATE_KEY");
  if (firebasePrivateKey.length >= 2 && firebasePrivateKey.startsWith('"') && firebasePrivateKey.endsWith('"')) {
    firebasePrivateKey = firebasePrivateKey.slice(1, -1);
  }
  firebasePrivateKey = firebasePrivateKey.replace(/\\n/g, "\n");
  const secret = required(env, "WATERMUSIC_SECRET");
  const youtubeApiKey = (env.WATERMUSIC_YOUTUBE_API_KEY ?? "").trim();
  const publicUrl = (env.WATERMUSIC_PUBLIC_URL ?? "").trim().replace(/\/+$/, "");
  return { firebaseProjectId, firebaseClientEmail, firebasePrivateKey, secret, youtubeApiKey, publicUrl };
}
