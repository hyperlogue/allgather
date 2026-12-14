export const docViewerPath = "/doc-viewer";
export const documentIdPattern = /^doc_[A-Za-z0-9]{22}$/;
export interface LibraryFilter {
  tag?: string;
  tag_prefix?: string;
  untagged?: boolean;
}
export interface TagBranch {
  name: string;
  count: number;
}
