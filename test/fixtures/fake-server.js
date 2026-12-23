"use strict";
// Paper の代わりに標準入出力だけをまねるテスト用サーバー
const fs = require("fs");
const net = require("net");

const online = new Set();
let packetLength = 0;

function varInt(value) {
  const bytes = [];
  for (; value > 127; value >>>= 7) bytes.push((value & 127) | 128);
  return Buffer.from([...bytes, value]);
}

// 参加者の問い合わせ (Server List Ping) への応答
function statusPacket() {
  const build = (favicon) => {
    const body = Buffer.from(
      JSON.stringify({
        favicon,
        players: {
          max: 20,
          online: online.size,
          sample: [...online].map((name) => ({ name, id: "" })),
        },
      }),
    );
    return Buffer.concat([Buffer.from([0]), varInt(body.length), body]);
  };
  let packet = build("");
  if (packetLength) packet = build("x".repeat(packetLength - packet.length));
  return Buffer.concat([varInt(packet.length), packet]);
}

if (fs.existsSync("server.properties"))
  net
    .createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.write(statusPacket()));
    })
    .listen(
      Number(/server-port=(\d+)/.exec(fs.readFileSync("server.properties"))[1]),
      "127.0.0.1",
    );

console.log(`args ${process.argv.slice(2).join(" ")}`);
console.log("Done");
require("readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    fs.appendFileSync("commands.txt", `${line}\n`);
    if (line === "save-all flush") {
      fs.writeFileSync("world.txt", "saved");
      console.log("Saved the game");
    }
    const [command, value] = line.split(" ");
    if (command === "join") online.add(value);
    if (command === "leave") online.delete(value);
    if (command === "packet") packetLength = Number(value);
    if (line === "crash") process.exit(1);
    if (line === "stop") process.exit(0);
  });
