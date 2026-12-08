const editors = new Map<string, () => Promise<number>>();
export function registerPageSync(id: string, sync: () => Promise<number>) {
  editors.set(id, sync);
  return () => {
    if (editors.get(id) === sync) editors.delete(id);
  };
}
export async function syncOpenPage(id: string) {
  const sync = editors.get(id);
  if (!sync) return;
  await sync();
  await sync();
}
