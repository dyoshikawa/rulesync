export const INSTALL_MODES = ["rulesync", "apm", "gh"] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];
