export const isCompilerSource = (path: string) => /\.csx?$/i.test(path);
export const isCompilerInput = (path: string) =>
  path === "pod.json" || path === "PeScripts.csproj" || isCompilerSource(path);
