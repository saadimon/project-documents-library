import { randomBytes, scryptSync } from "node:crypto";
import { vi } from "vitest";

/**
 * Nearly every test makes accounts, and hashing a password at the real cost takes longer than
 * the rest of the test. Here passwords are hashed in the same format at a tiny cost; the real
 * verifyPassword reads the cost from the hash, so signing in runs the code that ships.
 */
vi.mock("../src/lib/crypto.js", async (original) => ({
  ...(await original<typeof import("../src/lib/crypto.js")>()),
  hashPassword: async (password: string) => {
    const salt = randomBytes(16);
    const key = scryptSync(password, salt, 32, { N: 1024, r: 8, p: 1 });
    return `scrypt$1024$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
  },
}));
