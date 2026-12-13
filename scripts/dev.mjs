import { spawn } from "node:child_process";

const isWin = process.platform === "win32";
const npmCmd = isWin ? "npm.cmd" : "npm";

function runSyncLike(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(npmCmd, args, { stdio: "inherit", shell: isWin });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command npm ${args.join(" ")} exited with ${code}`));
    });
    child.on("error", reject);
  });
}

await runSyncLike(["--workspace=@hangout/protocol", "run", "build"]);

const children = [
  spawn(npmCmd, ["--workspace=@hangout/server", "run", "dev"], {
    stdio: "inherit",
    shell: isWin,
  }),
  spawn(npmCmd, ["--workspace=@hangout/web", "run", "dev"], {
    stdio: "inherit",
    shell: isWin,
  }),
];

let exiting = false;
function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

for (const child of children) {
  child.on("exit", (code) => {
    if (!exiting) shutdown(code ?? 1);
  });
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
