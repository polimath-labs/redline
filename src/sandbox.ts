import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homeDir, log, main, runProcess } from "./github";
import { errorMessage } from "./schema";

export const DEFAULT_SANDBOX_IMAGE = "ghcr.io/polimath-labs/redline-sandbox";

const MAX_OUTPUT_BYTES = 32_768;
const HEAD_OUTPUT_BYTES = 12_288;
const TAIL_OUTPUT_BYTES = 18_432;
const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 120;
const SETUP_TIMEOUT_MS = 600_000;
const SANDBOX_HOME = "/home/redline";
const SANDBOX_PATH_PREFIX = `${SANDBOX_HOME}/.local/bin:${SANDBOX_HOME}/.bun/bin:${SANDBOX_HOME}/.cargo/bin:${SANDBOX_HOME}/go/bin:${SANDBOX_HOME}/bin`;

const SETUP_WRAPPER = `export PATH="${SANDBOX_PATH_PREFIX}:$PATH"; if command -v bash >/dev/null 2>&1; then exec bash -eo pipefail -c -- "$1"; else exec sh -e -c -- "$1"; fi`;
// Enforce timeouts inside the container so killing docker exec never leaves orphan processes running.
const SHELL_WRAPPER = `export PATH="${SANDBOX_PATH_PREFIX}:$PATH"; if timeout -k 1 1 true >/dev/null 2>&1; then exec timeout -k 5 "$2" sh -c -- "$1"; else exec sh -c -- "$1"; fi`;

function sliceUtf8Start(buf: Buffer, maxBytes: number): string {
  let end = Math.min(maxBytes, buf.byteLength);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8End(buf: Buffer, maxBytes: number): string {
  let start = Math.max(0, buf.byteLength - maxBytes);
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

// Keep the tail too so errors at the end survive truncation.
function truncate(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_OUTPUT_BYTES) return text;
  const omitted = buf.byteLength - HEAD_OUTPUT_BYTES - TAIL_OUTPUT_BYTES;
  return `${sliceUtf8Start(buf, HEAD_OUTPUT_BYTES)}\n... (truncated ${omitted} bytes) ...\n${sliceUtf8End(buf, TAIL_OUTPUT_BYTES)}`;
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
  if (trimmed.toLowerCase() === "default") return DEFAULT_SANDBOX_IMAGE;
  if (trimmed) return trimmed;
  return hasSetup ? DEFAULT_SANDBOX_IMAGE : "";
}

// Run setup in the same image so review sees the installed tools and deps.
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
      `GOPATH=${SANDBOX_HOME}/go`,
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
export function startSandbox(image: string, repoRoot: string, inputDir: string, sandboxHomeDir: string, timeoutMinutes = 15): string | undefined {
  if (!image) return undefined;

  if (!hasDocker()) {
    log("Docker is unavailable on this runner. Continuing with read, glob, and grep tools only.");
    return undefined;
  }

  const keepaliveSeconds = (timeoutMinutes + 5) * 60;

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
        `GOPATH=${SANDBOX_HOME}/go`,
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
        String(keepaliveSeconds),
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

export async function runInSandbox(
  container: string,
  command: string,
  timeoutSeconds: number = DEFAULT_TIMEOUT_SECONDS,
  abortSignal?: AbortSignal,
): Promise<string> {
  const clamped = Math.min(Math.max(Math.trunc(timeoutSeconds), 1), MAX_TIMEOUT_SECONDS);
  const result = await runProcess("docker", ["exec", container, "sh", "-c", SHELL_WRAPPER, "_", command, String(clamped)], {
    timeoutMs: (clamped + 10) * 1000,
    maxBuffer: 4 * 1024 * 1024,
    abortSignal,
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  if (result.aborted) return "Command aborted.";
  if (result.timedOut || result.status === 124) return truncate(`Command timed out after ${clamped}s.\n${output}`.trim());
  if (result.error) return truncate(`Command failed (${result.error.message}).\n${output}`.trim());
  if (result.status !== 0) return truncate(`Exit code ${result.status}.\n${output}`.trim());
  return truncate(output || "(no output)");
}

export function stopSandbox(container: string): void {
  spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", timeout: 15_000 });
}
