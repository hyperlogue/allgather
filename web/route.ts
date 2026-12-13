type Place = { pathname: string; search: string };

const entityPaths = [
  { prefix: "/t/", view: "tasks", key: "task" },
  { prefix: "/s/", view: "sessions", key: "session" },
] as const;

export const entityKey = (view: string) => entityPaths.find((path) => path.view === view)?.key;

export function routeParams(place: Place = location) {
  const params = new URLSearchParams(place.search);
  const segment = (prefix: string) =>
    place.pathname.startsWith(prefix) && !place.pathname.slice(prefix.length).includes("/")
      ? decodeURIComponent(place.pathname.slice(prefix.length))
      : "";
  for (const path of entityPaths) {
    const id = segment(path.prefix);
    if (!id) continue;
    params.set("view", path.view);
    params.set(path.key, id);
  }
  const slug = segment("/p/");
  if (slug && !params.has("project")) {
    params.set("project_slug", slug);
    if (!params.has("view")) params.set("view", "tasks");
  }
  return params;
}

export function routeHref(params: URLSearchParams, hash = "") {
  const query = new URLSearchParams(params);
  const view = query.get("view");
  let path = "/";
  const entity = entityPaths.find((p) => p.view === view && query.get(p.key));
  if (entity) {
    path = `${entity.prefix}${encodeURIComponent(query.get(entity.key) ?? "")}`;
    query.delete("view");
    query.delete(entity.key);
  } else if (query.get("project_slug") && !query.has("project")) {
    path = `/p/${encodeURIComponent(query.get("project_slug") ?? "")}`;
    if (view === "tasks") query.delete("view");
  }
  query.delete("project_slug");
  const search = query.toString();
  return `${path}${search ? `?${search}` : ""}${hash}`;
}

export function updateRoute(
  change: (params: URLSearchParams) => void,
  mode: "push" | "replace" = "replace",
) {
  const params = routeParams();
  change(params);
  const href = routeHref(params, location.hash);
  if (mode === "push") history.pushState(null, "", href);
  else history.replaceState(null, "", href);
}

export const taskHref = (id: string) => `/t/${encodeURIComponent(id)}`;
export const sessionHref = (id: string) => `/s/${encodeURIComponent(id)}`;
export const projectHref = (slug: string) => `/p/${encodeURIComponent(slug)}`;
export const docHref = (id: string) => `/${encodeURIComponent(id)}`;
