/**
 * Functional modules of the ServiceNow server. Each one lives in its own
 * folder under `src/` and registers its own tools.
 */
export const MODULES = ["itsm", "cmdb", "apm"] as const;
export type ModuleName = (typeof MODULES)[number];

/**
 * Modules to load, from `SERVICENOW_MODULES` (comma-separated). All modules
 * are loaded when the variable is unset.
 */
export function getEnabledModules(): Set<ModuleName> {
  const raw = process.env.SERVICENOW_MODULES?.trim();
  if (!raw) return new Set(MODULES);
  const requested = raw
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  const unknown = requested.filter(
    (name) => !(MODULES as readonly string[]).includes(name),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Unknown SERVICENOW_MODULES value(s): ${unknown.join(", ")}. Valid modules: ${MODULES.join(", ")}`,
    );
  }
  return new Set(requested as ModuleName[]);
}
