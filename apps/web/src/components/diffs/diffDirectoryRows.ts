type FileRow<File> = { type: "file"; file: File };
type DirectoryRow = { type: "directory"; path: string };
type Directory<File> = DirectoryRow & {
  children: Array<Directory<File> | FileRow<File>>;
};

function parentDirectory(path: string): string | null {
  const separator = path.lastIndexOf("/");
  return separator > 0 ? path.slice(0, separator) : null;
}

export function visibleDiffDirectoryRows<File extends { filePath: string }>(
  files: readonly File[],
  collapsedPaths: ReadonlySet<string>,
): Array<DirectoryRow | FileRow<File>> {
  const root: Directory<File>["children"] = [];
  const directories = new Map<string, Directory<File>>();

  function directory(path: string): Directory<File> {
    const existing = directories.get(path);
    if (existing) return existing;
    const parent = parentDirectory(path);
    const siblings = parent === null ? root : directory(parent).children;
    const entry: Directory<File> = { type: "directory", path, children: [] };
    directories.set(path, entry);
    siblings.push(entry);
    return entry;
  }

  for (const file of files) {
    const parent = parentDirectory(file.filePath);
    const siblings = parent === null ? root : directory(parent).children;
    siblings.push({ type: "file", file });
  }

  const rows: Array<DirectoryRow | FileRow<File>> = [];
  function append(children: Directory<File>["children"]) {
    for (const row of children) {
      rows.push(row);
      if (row.type === "directory" && !collapsedPaths.has(row.path)) append(row.children);
    }
  }
  append(root);
  return rows;
}

export function expandDiffFileDirectories(
  filePath: string,
  collapsedPaths: ReadonlySet<string>,
): ReadonlySet<string> {
  let expanded: Set<string> | undefined;
  for (let path = parentDirectory(filePath); path !== null; path = parentDirectory(path)) {
    if (collapsedPaths.has(path)) (expanded ??= new Set(collapsedPaths)).delete(path);
  }
  return expanded ?? collapsedPaths;
}

export function hasCollapsedDiffFileDirectory(
  filePath: string,
  collapsedPaths: ReadonlySet<string>,
): boolean {
  for (let path = parentDirectory(filePath); path !== null; path = parentDirectory(path)) {
    if (collapsedPaths.has(path)) return true;
  }
  return false;
}
