import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import type { ResolvedFile } from "./file-links";

/** The path relative to the workspace, with forward slashes, or null when it lies outside. */
export function relativeToWorkspace(workspaceDir: string, path: string): string | null {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const dir = normalize(workspaceDir);
  const target = normalize(path);
  // Windows paths ignore case.
  const insensitive = /^[A-Za-z]:/.test(dir);
  const same = (a: string, b: string) => (insensitive ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(dir, target)) return "";
  const prefix = `${dir}/`;
  if (target.length > prefix.length && same(target.slice(0, prefix.length), prefix)) {
    return target.slice(prefix.length);
  }
  return null;
}

export type OpenFileOutcome =
  | { opened: true }
  | { opened: false; reason: "outside-workspace" };

/** Opens a resolved file in a file panel, or reveals a directory in the file tree. */
export function openFileTarget(
  layout: PluginWorkspaceLayout,
  workspaceDir: string,
  file: ResolvedFile,
  beside: boolean,
): OpenFileOutcome {
  const relative = relativeToWorkspace(workspaceDir, file.path);
  if (file.isDirectory) {
    if (relative === null) return { opened: false, reason: "outside-workspace" };
    layout.open({ panelId: "paseo/files", params: relative === "" ? {} : { reveal: relative } });
    return { opened: true };
  }
  layout.open(
    {
      panelId: "paseo/file",
      params: { path: relative ?? file.path, ...(file.line ? { lineStart: file.line } : {}) },
    },
    beside ? { placement: { type: "beside" } } : undefined,
  );
  return { opened: true };
}
