import { execFileSync, spawnSync } from "node:child_process";
import { log } from "./github";
import { errorMessage } from "./schema";

const MAX_OUTPUT_BYTES = 32_768;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;

export type Sandbox = {
  exec: (command: string, timeoutSeconds?: number) => string;
  close: () => void;
};

function truncate(text: string) {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= MAX_OUTPUT_BYTES) return text;
  return `${buf.subarray(0, MAX_OUTPUT_BYTES).toString("utf8")}\n(output truncated at ${MAX_OUTPUT_BYTES} bytes)`;
}

export function startSandbox(options: { image: string; repoRoot: string; inputDir: string }): Sandbox | undefined {
  const image = options.image.trim();
  if (!image || image.toLowerCase() === "none") return undefined;

  const probe = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 });
  if (probe.status !== 0) {
    log("Docker is unavailable on this runner. Continuing with read, glob, and grep tools only.");
    return undefined;
  }

  const userArgs: string[] = [];
  if (typeof process.getuid === "function" && typeof process.getgid === "function") {
    userArgs.push("--user", `${process.getuid()}:${process.getgid()}`);
  }

  let containerId = "";
  try {
    // One networkless, read-only container per review. Harness state ($REDLINE_DIR/state) is never mounted.
    containerId = execFileSync(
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
        ...userArgs,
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
        `${options.repoRoot}:/repo:ro`,
        "-v",
        `${options.inputDir}:/review:ro`,
        "-w",
        "/repo",
        image,
        "sleep",
        "1200",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
    ).trim();
  } catch (error) {
    log(`Couldn't start Docker sandbox (${image}): ${errorMessage(error)}. Continuing with read, glob, and grep tools only.`);
    return undefined;
  }

  log(`Started networkless read-only Docker sandbox (${image}).`);

  return {
    exec(command: string, timeoutSeconds?: number) {
      const timeoutMs = Math.min(Math.max((timeoutSeconds ?? 30) * 1000, 1000), MAX_TIMEOUT_MS);
      const result = spawnSync("docker", ["exec", containerId, "sh", "-c", command], {
        encoding: "utf8",
        timeout: timeoutMs || DEFAULT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
      const combined = [result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n").trim();
      if (result.error) {
        return truncate(`Command failed (${result.error.message}).${combined ? `\n${combined}` : ""}`);
      }
      if (result.status !== 0) {
        return truncate(`Exit code ${result.status}.${combined ? `\n${combined}` : ""}`);
      }
      return truncate(combined || "(no output)");
    },
    close() {
      spawnSync("docker", ["rm", "-f", containerId], { stdio: "ignore", timeout: 15_000 });
    },
  };
}
