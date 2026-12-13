import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useDocClient } from "./doc-ui-context.tsx";
export function useDocViewed(id: string) {
  const docApi = useDocClient();
  const qc = useQueryClient();
  const key = ["doc-viewed", id];
  const { data: keys } = useQuery({ queryKey: key, queryFn: () => docApi.viewed(id) });
  const mutation = useMutation({
    mutationFn: ({ key, viewed }: { key: string; viewed: boolean }) =>
      docApi.setViewed(id, key, viewed),
    onMutate: async ({ key: value, viewed }) => {
      await qc.cancelQueries({ queryKey: key });
      const previous = qc.getQueryData<string[]>(key);
      const next = new Set(previous);
      if (viewed) next.add(value);
      else next.delete(value);
      qc.setQueryData(key, [...next]);
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) qc.setQueryData(key, context.previous);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  const viewedKeys = useMemo(() => new Set(keys), [keys]);
  const isViewed = useCallback((key: string) => viewedKeys.has(key), [viewedKeys]);
  const toggle = useCallback(
    (key: string) => {
      const current = qc.getQueryData<string[]>(["doc-viewed", id]);
      mutation.mutate({ key, viewed: !current?.includes(key) });
    },
    [qc, id, mutation.mutate],
  );
  return { isViewed, toggle, error: mutation.error };
}
