// Load the native addon before the parent commits to starting a shell.
let nodePty;
let pty;
let paused = false;
let blocked = false;
let shellExited = false;

function updateFlow() {
  if (shellExited) return;
  if (paused || blocked) pty.pause();
  else pty.resume();
}

function close() {
  if (process.connected) process.disconnect();
}

function send(message, callback = () => {}) {
  if (!process.connected) return false;
  return process.send(message, callback);
}

process.on("message", (message) => {
  try {
    if (message.type === "load") {
      nodePty = require("node-pty");
      send({ type: "loaded" });
    } else if (message.type === "start") {
      pty = nodePty.spawn(message.file, message.args, message.options);
      send({ type: "ready", pid: pty.pid });
      pty.onData((data) => {
        const event = typeof data === "string"
          ? { type: "data", data, encoding: "utf8" }
          : { type: "data", data: Buffer.from(data).toString("base64"), encoding: "base64" };
        const accepted = send(event, () => {
          if (!accepted && blocked) {
            blocked = false;
            updateFlow();
          }
        });
        if (!accepted) {
          blocked = true;
          updateFlow();
        }
      });
      pty.onExit(({ exitCode }) => {
        shellExited = true;
        send({ type: "exit", exitCode }, close);
      });
    } else if (!shellExited) {
      switch (message.type) {
        case "write": pty.write(message.data); break;
        case "resize": pty.resize(message.cols, message.rows); break;
        case "pause": paused = true; updateFlow(); break;
        case "resume": paused = false; updateFlow(); break;
        case "kill": pty.kill(); break;
      }
    }
  } catch (error) {
    send({ type: "error", message: error instanceof Error ? error.message : String(error) }, close);
  }
});

process.on("disconnect", () => {
  if (!shellExited) pty?.kill();
});
