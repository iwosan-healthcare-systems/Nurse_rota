/**
 * Who does the approval behind a permission at a hospital, for wording such as
 * "awaiting {name} approval". "CNO" when the hospital has a CNO holding it;
 * otherwise the other role(s) holding it (by this hospital's labels); otherwise
 * the administrator label. Administrators hold everything, so they're left out
 * unless nobody else does.
 */
export function approverNameFor(
  holders: readonly string[],
  hospitalHasRole: (key: string) => boolean,
  roleLabel: (key: string) => string,
): string {
  const enabled = holders.filter((r) => r !== "admin" && hospitalHasRole(r));
  if (enabled.includes("cno")) return "CNO";
  return enabled.length ? enabled.map(roleLabel).join(" / ") : roleLabel("admin");
}
