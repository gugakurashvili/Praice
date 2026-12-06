// Start every service in one terminal with prefixed logs: `npm run dev`.
// Card payments go through Flitt's test environment by default; `npm run dev -- --mock-bank` uses the
// local TBC mock instead (offline, and needed by `npm run smoke`).
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { ROOT_DIR } from "../packages/shared/src/config.ts";

const services: Array<[string, string]> = [
  ["tbc-mock", "services/tbc-mock/src/server.ts"],
  ["merchants", "services/merchants/src/server.ts"],
  ["gateway", "services/gateway/src/server.ts"],
  ["agent", "services/agent/src/server.ts"],
];

const args = process.argv.slice(2);
if (args.includes("--mock-bank")) process.env.PAYMENT_CARD_PROVIDER = "tbc-mock";
const only = args.filter((a) => !a.startsWith("--"));
const children: ChildProcess[] = [];

for (const [name, file] of services) {
  if (only.length > 0 && !only.includes(name)) continue;
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(ROOT_DIR, file)], {
    cwd: ROOT_DIR,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const prefix = `[${name}]`.padEnd(12);
  const pipe = (stream: NodeJS.ReadableStream, out: NodeJS.WriteStream) => {
    let buf = "";
    stream.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) out.write(`${prefix} ${line}\n`);
    });
  };
  pipe(child.stdout!, process.stdout);
  pipe(child.stderr!, process.stderr);
  child.on("exit", (code) => console.log(`${prefix} exited with code ${code}`));
  children.push(child);
}

const stop = () => {
  for (const c of children) c.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
