"use strict";
// javaPath が "fake-java" のときだけ、テスト用サーバーに差し替える
const childProcess = require("child_process");
const path = require("path");
const { spawn } = childProcess;
childProcess.spawn = (command, args, options) =>
  command === "fake-java"
    ? spawn(
        process.execPath,
        [path.join(__dirname, "fake-server.js"), ...args],
        options,
      )
    : spawn(command, args, options);
