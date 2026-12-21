/**
 * WP-D (R5 §8.4; D-4, D-R2-6, CM-DES-12): restricted, encrypted correlation storage.
 *
 * Hosted runs keep correlation files, locks and the readiness attestation only under the PL-selected
 * root (CM-WPD-PL-OPS-01), and only if every check passes: canonical path, no reparse point in any
 * component, a local fixed drive, no git work tree or sync folder, and (for the root and every file
 * after creation and rename) an ACL of exactly {PL user, SYSTEM} with inheritance disabled, owner the
 * PL user, and EFS encryption. Emulator runs use an injected test root; the Windows-only ACL, EFS and
 * drive checks then run against injected fakes (unit tests). All system queries are read-only.
 */
import { execFileSync } from "node:child_process";
import * as nodeFs from "node:fs";
import path from "node:path";

/** PL-selected restricted storage root (CM-WPD-PL-OPS-01, D-4). Not provisioned by this code (O-2). */
export const RESTRICTED_ROOT = "C:\\PenningtonLabs-Restricted\\BaileysCart\\PrivacyOperations\\";
export const SYSTEM_SID = "S-1-5-18";
export const ADMINISTRATORS_SID = "S-1-5-32-544";

export interface AclView {
  readonly ownerSid: string;
  readonly inheritanceProtected: boolean;
  readonly rules: readonly { readonly sid: string; readonly type: "Allow" | "Deny" }[];
}

export interface StorageEnv {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  exists(p: string): boolean;
  realpath(p: string): string;
  isSymbolicLink(p: string): boolean;
  gitInsideWorkTree(dir: string): boolean;
  driveType(driveLetter: string): number | null;
  acl(p: string): AclView;
  encrypted(p: string): boolean;
  currentUserSid(): string;
}

export class StorageRefusedError extends Error {
  readonly code = "STORAGE_REFUSED";
  constructor(readonly detail: string) {
    super("STORAGE_REFUSED");
  }
}

export interface StoragePolicy {
  readonly mode: "HOSTED" | "EMULATOR";
  readonly root: string;
  /** D-R2-6: Administrators are not allowed unless the PL decides otherwise (default false). */
  readonly allowAdministrators: boolean;
}

const sameOrUnder = (child: string, parent: string) => {
  const c = child.toLowerCase();
  const p = parent.replace(/[\\/]+$/, "").toLowerCase();
  return c === p || c.startsWith(p + path.sep) || c.startsWith(p + "/");
};

/** Path checks that apply in both modes (R5 §8.4.1-8.4.4). */
export function assertSafePath(target: string, policy: StoragePolicy, env: StorageEnv): void {
  const refuse = (d: string) => new StorageRefusedError(d);
  if (!path.isAbsolute(target)) throw refuse("NOT_ABSOLUTE");
  if (env.platform === "win32") {
    if (/^\\\\/.test(target)) throw refuse("UNC_OR_DEVICE_PATH"); // \\server\share and \\?\ forms
    if (!/^[A-Za-z]:\\/.test(target)) throw refuse("NO_DRIVE_LETTER");
  }
  const resolved = path.resolve(target);
  if (!sameOrUnder(resolved, path.resolve(policy.root))) throw refuse("OUTSIDE_ROOT");
  // Every existing component from the drive root to the target: no symbolic link or junction.
  const parts = resolved.split(path.sep).filter((p) => p !== "");
  let cur = env.platform === "win32" ? "" : path.sep;
  for (const part of parts) {
    cur = cur === "" ? `${part}${path.sep}` : path.join(cur, part);
    if (env.exists(cur) && env.isSymbolicLink(cur)) throw refuse("REPARSE_POINT");
  }
  // Canonical form: the deepest existing ancestor must resolve to itself (case aside): no 8.3 or link.
  let probe = resolved;
  while (!env.exists(probe)) {
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  if (env.exists(probe) && env.realpath(probe).toLowerCase() !== probe.toLowerCase()) throw refuse("NOT_CANONICAL");
  // Repository and sync exclusion.
  for (let dir = probe; ; dir = path.dirname(dir)) {
    if (env.exists(path.join(dir, ".git"))) throw refuse("INSIDE_GIT"); // directory or linked-worktree file
    if (path.dirname(dir) === dir) break;
  }
  if (env.exists(probe) && env.gitInsideWorkTree(probe)) throw refuse("INSIDE_GIT");
  for (const v of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const s = env.env[v];
    if (s && sameOrUnder(resolved, path.resolve(s))) throw refuse("SYNC_FOLDER");
  }
  if (/[\\/](dropbox|google drive|googledrive|my drive)([\\/]|$)/i.test(resolved)) throw refuse("SYNC_FOLDER");
  if (policy.mode === "HOSTED") {
    if (env.platform !== "win32") throw refuse("HOSTED_REQUIRES_WINDOWS");
    if (path.resolve(policy.root).toLowerCase() !== path.resolve(RESTRICTED_ROOT).toLowerCase()) throw refuse("ROOT_NOT_PL_SELECTED");
    const drive = resolved.slice(0, 2);
    if (env.driveType(drive) !== 3) throw refuse("NOT_LOCAL_FIXED_DRIVE");
  }
}

/** ACL and EFS on one path (R5 §8.4.5). Hosted mode only; emulator mode returns without checking. */
export function assertProtected(p: string, policy: StoragePolicy, env: StorageEnv): void {
  if (policy.mode !== "HOSTED") return;
  const refuse = (d: string) => new StorageRefusedError(d);
  let acl: AclView;
  let user: string;
  try {
    acl = env.acl(p);
    user = env.currentUserSid();
  } catch {
    throw refuse("ACL_UNREADABLE");
  }
  if (!acl.inheritanceProtected) throw refuse("ACL_INHERITANCE");
  if (acl.ownerSid !== user) throw refuse("ACL_OWNER");
  const allowed = new Set([user, SYSTEM_SID, ...(policy.allowAdministrators ? [ADMINISTRATORS_SID] : [])]);
  for (const r of acl.rules) {
    if (r.type !== "Allow" || !allowed.has(r.sid)) throw refuse("ACL_PRINCIPAL");
  }
  if (!acl.rules.some((r) => r.sid === user)) throw refuse("ACL_USER_MISSING");
  let enc: boolean;
  try {
    enc = env.encrypted(p);
  } catch {
    throw refuse("EFS_UNREADABLE");
  }
  if (!enc) throw refuse("NOT_ENCRYPTED");
}

const ps = (script: string, extraEnv: Record<string, string>) =>
  execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** Real environment. Every external command is read-only; paths pass through environment variables. */
export function systemStorageEnv(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): StorageEnv {
  return {
    platform,
    env,
    exists: (p) => nodeFs.existsSync(p),
    realpath: (p) => nodeFs.realpathSync.native(p),
    isSymbolicLink: (p) => nodeFs.lstatSync(p).isSymbolicLink(),
    gitInsideWorkTree(dir) {
      try {
        return execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true";
      } catch {
        return false;
      }
    },
    driveType(drive) {
      if (platform !== "win32") return null;
      const out = ps("(Get-CimInstance Win32_LogicalDisk -Filter (\"DeviceID='\" + $env:WPD_DRIVE + \"'\")).DriveType", { WPD_DRIVE: drive.toUpperCase() });
      return /^\d+$/.test(out) ? Number(out) : null;
    },
    acl(p) {
      const out = ps(
        "$a=Get-Acl -LiteralPath $env:WPD_PATH; $sid=[System.Security.Principal.SecurityIdentifier]; " +
          "[pscustomobject]@{ownerSid=$a.GetOwner($sid).Value; inheritanceProtected=$a.AreAccessRulesProtected; " +
          "rules=@($a.Access | ForEach-Object { [pscustomobject]@{sid=$_.IdentityReference.Translate($sid).Value; type=[string]$_.AccessControlType} })} | ConvertTo-Json -Compress -Depth 4",
        { WPD_PATH: p },
      );
      const v = JSON.parse(out) as { ownerSid: string; inheritanceProtected: boolean; rules: { sid: string; type: string }[] | { sid: string; type: string } };
      const rules = Array.isArray(v.rules) ? v.rules : [v.rules];
      return { ownerSid: v.ownerSid, inheritanceProtected: v.inheritanceProtected === true, rules: rules.map((r) => ({ sid: r.sid, type: r.type === "Allow" ? "Allow" : "Deny" })) };
    },
    encrypted(p) {
      return ps("[bool]((Get-Item -LiteralPath $env:WPD_PATH -Force).Attributes -band [IO.FileAttributes]::Encrypted)", { WPD_PATH: p }) === "True";
    },
    currentUserSid: () => ps("[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value", {}),
  };
}
