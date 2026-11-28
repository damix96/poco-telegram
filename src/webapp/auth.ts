import { createHmac, timingSafeEqual } from "node:crypto";

export interface VerifiedWebAppUser {
  id: number;
  firstName?: string;
  username?: string;
}

const MAX_AUTH_AGE_SEC = 24 * 60 * 60;

/**
 * Verify Telegram WebApp `initData` string using HMAC-SHA256 per Telegram Bot API spec.
 */
export function verifyTelegramInitData(
  initData: string,
  botToken: string,
  allowedUsers: Set<number>,
  nowSec: number = Math.floor(Date.now() / 1000),
): VerifiedWebAppUser | null {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash) return null;

  const pairs: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push(`${key}=${value}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");

  const a = Buffer.from(receivedHash, "hex");
  const b = Buffer.from(expectedHash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  const authDate = Number.parseInt(params.get("auth_date") ?? "0", 10);
  if (!Number.isFinite(authDate) || Math.abs(nowSec - authDate) > MAX_AUTH_AGE_SEC) {
    return null;
  }

  const userRaw = params.get("user");
  if (!userRaw) return null;
  let userObj: { id?: number; first_name?: string; username?: string };
  try {
    userObj = JSON.parse(userRaw) as { id?: number; first_name?: string; username?: string };
  } catch {
    return null;
  }
  if (typeof userObj.id !== "number") return null;
  if (allowedUsers.size > 0 && !allowedUsers.has(userObj.id)) {
    return null;
  }

  return {
    id: userObj.id,
    firstName: userObj.first_name,
    username: userObj.username,
  };
}

export function issueStreamToken(
  userId: number,
  botToken: string,
  ttlSec: number = 900,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const exp = nowSec + ttlSec;
  const payload = `${userId}.${exp}`;
  const sig = createHmac("sha256", `poco-stream:${botToken}`)
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyStreamToken(
  token: string | null | undefined,
  botToken: string,
  allowedUsers: Set<number>,
  nowSec: number = Math.floor(Date.now() / 1000),
): number | null {
  if (!token || !botToken) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [uidStr, expStr, sig] = parts;
  const uid = Number.parseInt(uidStr!, 10);
  const exp = Number.parseInt(expStr!, 10);
  if (!Number.isFinite(uid) || !Number.isFinite(exp) || exp < nowSec) return null;
  if (allowedUsers.size > 0 && !allowedUsers.has(uid)) return null;

  const expectedSig = createHmac("sha256", `poco-stream:${botToken}`)
    .update(`${uidStr}.${expStr}`)
    .digest("base64url");
  const a = Buffer.from(sig!, "utf-8");
  const b = Buffer.from(expectedSig, "utf-8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return uid;
}
