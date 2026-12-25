import bcrypt from "bcryptjs";
import type { Pool } from "pg";

export type PasswordUpdateResult =
  | { status: "updated"; revokedRefreshHashes: string[]; authTokenVersion: number }
  | {
      status:
        | "user_not_found"
        | "current_password_required"
        | "invalid_current_password"
        | "same_password";
      revokedRefreshHashes: [];
    };

export async function updateLocalPassword(
  pool: Pool,
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<PasswordUpdateResult> {
  const userResult = await pool.query<{ password_hash: string; local_password_set: boolean }>(
    "SELECT password_hash, local_password_set FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1",
    [userId]
  );
  const user = userResult.rows[0];
  if (!user) return { status: "user_not_found", revokedRefreshHashes: [] };
  if (user.local_password_set) {
    if (!currentPassword) return { status: "current_password_required", revokedRefreshHashes: [] };
    if (!(await bcrypt.compare(currentPassword, user.password_hash))) {
      return { status: "invalid_current_password", revokedRefreshHashes: [] };
    }
  }
  if (user.local_password_set && (await bcrypt.compare(newPassword, user.password_hash))) {
    return { status: "same_password", revokedRefreshHashes: [] };
  }
  const passwordHash = await bcrypt.hash(newPassword, 12);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sessions = await client.query<{ refresh_token_hash: string }>(
      "SELECT refresh_token_hash FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL",
      [userId]
    );
    const updated = await client.query<{ auth_token_version: number }>(
      "UPDATE users SET password_hash = $1, local_password_set = TRUE, auth_token_version = auth_token_version + 1, updated_at = NOW() WHERE id = $2 RETURNING auth_token_version",
      [passwordHash, userId]
    );
    await client.query("UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL", [
      userId
    ]);
    await client.query("COMMIT");
    return { status: "updated", revokedRefreshHashes: sessions.rows.map((row) => row.refresh_token_hash), authTokenVersion: updated.rows[0]?.auth_token_version ?? 0 };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
