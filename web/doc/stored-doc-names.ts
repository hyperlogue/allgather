const legacyName = /artifact/i;
const renamed = (name: string) =>
  name.replaceAll("Artifact", "Doc").replaceAll("artifacts", "docs").replaceAll("artifact", "doc");
const kindKeys = new Set(["kind", "type"]);

function renameValue(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => renameValue(item, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        legacyName.test(k) ? renamed(k) : k,
        renameValue(v, k),
      ]),
    );
  if (typeof value === "string" && key && kindKeys.has(key) && /^artifact(_[a-z]+)?$/.test(value))
    return renamed(value);
  return value;
}

export function migrateStoredDocNames(storage: Storage) {
  const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
    (key): key is string => !!key?.startsWith("r3-"),
  );
  for (const key of keys) {
    const raw = storage.getItem(key);
    if (raw === null || (!legacyName.test(key) && !legacyName.test(raw))) continue;
    let value = raw;
    try {
      value = JSON.stringify(renameValue(JSON.parse(raw)));
    } catch {}
    const target = renamed(key);
    if (target !== key) {
      if (storage.getItem(target) === null) storage.setItem(target, value);
      storage.removeItem(key);
    } else if (value !== raw) storage.setItem(key, value);
  }
}

for (const storage of ["localStorage", "sessionStorage"] as const)
  try {
    if (typeof window !== "undefined") migrateStoredDocNames(window[storage]);
  } catch {}
