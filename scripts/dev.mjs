import { spawn } from "node:child_process";

const children = [
  spawn("node", ["server/index.mjs"], {
    stdio: "inherit",
    env: { ...process.env, PORT: process.env.PORT ?? "8791" },
  }),
  spawn("npx", ["vite", "--host", "127.0.0.1"], {
    stdio: "inherit",
  }),
];

const stop = (code = 0) => {
  for (const child of children) {
    child.kill("SIGTERM");
  }
  process.exit(code);
};

for (const child of children) {
  child.on("exit", (code) => {
    if (code && code !== 0) {
      stop(code);
    }
  });
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));
