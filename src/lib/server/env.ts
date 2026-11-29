type Env = Record<string, string | undefined>;

/**
 * A server setting, trimmed; null when unset or blank. Every secret and key is read through this
 * one function, so the side that signs and the side that verifies can never disagree about a
 * trailing newline pasted into the hosting dashboard.
 */
export function serverEnv(name: string, env: Env = process.env): string | null {
  const value = env[name];
  return value && value.trim() ? value.trim() : null;
}
