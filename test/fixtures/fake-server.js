"use strict";
// Paper の代わりに標準入出力だけをまねるテスト用サーバー
const fs = require("fs");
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
    if (line === "crash") process.exit(1);
    if (line === "stop") process.exit(0);
  });
