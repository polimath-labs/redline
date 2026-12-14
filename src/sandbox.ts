import { execFileSync, spawnSync } from "node:child_process";
import { log } from "./github";
import { errorMessage } from "./schema";

const MAX_OUTPUT_BYTES = 32_768;
const MAX_TIMEOUT_SECONDS = 60;

function truncate(text: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_OUTPUT_BYTES) return text;
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n(output truncated at ${MAX_OUTPUT_BYTES} bytes)`;
}

// Starts one networkless, read-only container per review and returns its id.
// Harness state ($REDLINE_DIR/state) is never mounted.
export function startSandbox(image: string, repoRoot: string, inputDir: string): string | undefined {
  if (!image || image.toLowerCase() === "none") return undefined;

  if (spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 }).status !== 0) {
    log("Docker is unavailable on this runner. Continuing with read, glob, and grep tools only.");
    return undefined;
  }

  const user: string[] =
    typeof process.getuid === "function" && typeof process.getgid === "function" ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];

  try {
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
        "--pids-limit=128",
        "--memory=1g",
        "--cpus=2",
        ...user,
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=256m",
        "-e",
        "HOME=/tmp",
        "-e",
        "TMPDIR=/tmp",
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
  const result = spawnSync("docker", ["exec", container, "sh", "-c", command], {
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
