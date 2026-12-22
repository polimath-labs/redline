import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homeDir, log, main } from "./github";
import { errorMessage } from "./schema";

export const DEFAULT_SANDBOX_IMAGE = "ghcr.io/polimath-labs/redline-sandbox";

const MAX_OUTPUT_BYTES = 32_768;
const MAX_TIMEOUT_SECONDS = 120;
const SETUP_TIMEOUT_MS = 600_000;
const SANDBOX_HOME = "/home/redline";
const SANDBOX_PATH_PREFIX = `${SANDBOX_HOME}/.local/bin:${SANDBOX_HOME}/.bun/bin:${SANDBOX_HOME}/.cargo/bin:${SANDBOX_HOME}/bin`;

// Uses bash with pipefail when the image ships it, and falls back to POSIX sh otherwise.
const SETUP_WRAPPER = `export PATH="${SANDBOX_PATH_PREFIX}:$PATH"; if command -v bash >/dev/null 2>&1; then exec bash -eo pipefail -c -- "$1"; else exec sh -e -c -- "$1"; fi`;
const SHELL_WRAPPER = `export PATH="${SANDBOX_PATH_PREFIX}:$PATH"; exec sh -c -- "$1"`;

function truncate(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_OUTPUT_BYTES) return text;
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n(output truncated at ${MAX_OUTPUT_BYTES} bytes)`;
}

function dockerUserArgs(): string[] {
  return typeof process.getuid === "function" && typeof process.getgid === "function"
    ? ["--user", `${process.getuid()}:${process.getgid()}`]
    : [];
}

function hasDocker(): boolean {
  return spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status === 0;
}

export function resolveSandboxImage(image?: string, hasSetup = false): string {
  const trimmed = image?.trim() ?? "";
  if (trimmed) return trimmed;
  return hasSetup ? DEFAULT_SANDBOX_IMAGE : "";
}

// Runs setup inside the sandbox image with network access before the offline review starts.
// Writes stay inside /repo, /home/redline, and /tmp so review sees the exact same environment.
export function runSetup(image: string, command: string, repoRoot: string, sandboxHomeDir: string): void {
  if (!hasDocker()) throw new Error("Docker is unavailable on this runner. Setup requires Docker.");
  mkdirSync(sandboxHomeDir, { recursive: true });
  log(`Running setup in Docker sandbox (${image}).`);
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      ...dockerUserArgs(),
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=1g",
      "-e",
      `HOME=${SANDBOX_HOME}`,
      "-e",
      "TMPDIR=/tmp",
      "-e",
      `CARGO_HOME=${SANDBOX_HOME}/.cargo`,
      "-e",
      "GIT_CONFIG_NOSYSTEM=1",
      "-e",
      "GIT_CONFIG_COUNT=1",
      "-e",
      "GIT_CONFIG_KEY_0=safe.directory",
      "-e",
      "GIT_CONFIG_VALUE_0=/repo",
      "-v",
      `${repoRoot}:/repo:rw`,
      "-v",
      `${sandboxHomeDir}:${SANDBOX_HOME}:rw`,
      "-w",
      "/repo",
      image,
      "sh",
      "-c",
      SETUP_WRAPPER,
      "_",
      command,
    ],
    { stdio: "inherit", timeout: SETUP_TIMEOUT_MS },
  );
  if (result.error) throw new Error(`Setup failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(result.signal ? `Setup stopped by signal ${result.signal}.` : `Setup exited with code ${result.status}.`);
  }
}

export async function setup(): Promise<void> {
  await main(() => {
    const command = process.env.REDLINE_SETUP?.trim() ?? "";
    if (!command) return;
    const image = resolveSandboxImage(process.env.SANDBOX_IMAGE, true);
    runSetup(image, command, process.cwd(), homeDir);
  });
}

// Starts one networkless, read-only container per review and returns its id.
// Harness state ($REDLINE_DIR/state) is never mounted.
export function startSandbox(image: string, repoRoot: string, inputDir: string, sandboxHomeDir: string): string | undefined {
  if (!image) return undefined;

  if (!hasDocker()) {
    log("Docker is unavailable on this runner. Continuing with read, glob, and grep tools only.");
    return undefined;
  }

  try {
    mkdirSync(sandboxHomeDir, { recursive: true });
    const container = execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--pids-limit=256",
        "--memory=2g",
        "--cpus=2",
        ...dockerUserArgs(),
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=512m",
        "-e",
        `HOME=${SANDBOX_HOME}`,
        "-e",
        "TMPDIR=/tmp",
        "-e",
        `CARGO_HOME=${SANDBOX_HOME}/.cargo`,
        "-e",
        "XDG_CACHE_HOME=/tmp/.cache",
        "-e",
        "XDG_CONFIG_HOME=/tmp/.config",
        "-e",
        "PYTHONDONTWRITEBYTECODE=1",
        "-e",
        "GIT_CONFIG_NOSYSTEM=1",
        "-e",
        "GIT_CONFIG_COUNT=1",
        "-e",
        "GIT_CONFIG_KEY_0=safe.directory",
        "-e",
        "GIT_CONFIG_VALUE_0=/repo",
        "-v",
        `${repoRoot}:/repo:ro`,
        "-v",
        `${sandboxHomeDir}:${SANDBOX_HOME}:ro`,
        "-v",
        `${inputDir}:/review:ro`,
        "-w",
        "/repo",
        image,
        "sleep",
        "1200",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
    ).trim();
    log(`Started networkless read-only Docker sandbox (${image}).`);
    return container;
  } catch (error) {
    log(`Couldn't start Docker sandbox (${image}): ${errorMessage(error)}. Continuing with read, glob, and grep tools only.`);
    return undefined;
  }
}

export function runInSandbox(container: string, command: string, timeoutSeconds: number = 30): string {
  const result = spawnSync("docker", ["exec", container, "sh", "-c", SHELL_WRAPPER, "_", command], {
    encoding: "utf8",
    timeout: Math.min(Math.max(timeoutSeconds, 1), MAX_TIMEOUT_SECONDS) * 1000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  if (result.error) return truncate(`Command failed (${result.error.message}).\n${output}`.trim());
  if (result.status !== 0) return truncate(`Exit code ${result.status}.\n${output}`.trim());
  return truncate(output || "(no output)");
}

export function stopSandbox(container: string): void {
  spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 15_000 });
}
