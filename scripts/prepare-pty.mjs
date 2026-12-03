// npm can extract node-pty's macOS spawn-helper without its execute bit.
import { chmodSync, existsSync, writeFileSync } from "node:fs";

const pty = new URL("../node_modules/node-pty/", import.meta.url);
writeFileSync(new URL("ghosty-node-path", pty), process.execPath);

if (process.platform === "darwin") {
  for (const directory of ["build/Release", "build/Debug", `prebuilds/darwin-${process.arch}`]) {
    const helper = new URL(`${directory}/spawn-helper`, pty);
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
}
