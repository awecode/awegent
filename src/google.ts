// Google APIs as a service account: a signed JWT (RS256, WebCrypto) traded for an access token.
// Each company has its own service account (config `googleServiceAccount`, the name of the Worker
// secret holding its JSON key), so a company only reaches what was shared with its own account.

/** The fields used from a service account's JSON key. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const TOKEN_URI = "https://oauth2.googleapis.com/token";

/** Parses a JSON key, failing with a message that names the secret. */
export function parseServiceAccountKey(json: string | undefined, secretName: string): ServiceAccountKey {
  if (!json) throw new Error(`The Google service account secret ${secretName} is not set.`);
  let key: Partial<ServiceAccountKey>;
  try {
    key = JSON.parse(json) as Partial<ServiceAccountKey>;
  } catch {
    throw new Error(`The secret ${secretName} is not a service account JSON key.`);
  }
  if (!key.client_email || !key.private_key) throw new Error(`The secret ${secretName} has no client_email or private_key.`);
  return { client_email: key.client_email, private_key: key.private_key, token_uri: key.token_uri };
}

function base64Url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/** A signed JWT asking for `scopes`, valid for an hour from `now` (unix ms). */
export async function signedJwt(key: ServiceAccountKey, scopes: string[], now = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(
    JSON.stringify({ iss: key.client_email, scope: scopes.join(" "), aud: key.token_uri ?? TOKEN_URI, iat, exp: iat + 3600 }),
  );
  const cryptoKey = await crypto.subtle.importKey("pkcs8", pemToDer(key.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
}

const tokens = new Map<string, { token: string; expiresAt: number }>();

/** An access token for the account and scopes, reused until a minute before it expires. */
export async function accessToken(key: ServiceAccountKey, scopes: string[]): Promise<string> {
  const cacheKey = `${key.client_email} ${scopes.join(" ")}`;
  const cached = tokens.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const response = await fetch(key.token_uri ?? TOKEN_URI, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await signedJwt(key, scopes) }),
  });
  const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!response.ok || !body.access_token) {
    throw new Error(`Google sign-in for ${key.client_email} failed: ${body.error_description ?? response.status}`);
  }
  tokens.set(cacheKey, { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
  return body.access_token;
}
