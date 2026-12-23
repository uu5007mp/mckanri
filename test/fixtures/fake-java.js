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

// 実際のMojangには問い合わせず、応答が遅い場合をまねる
global.fetch = async (url) => {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const name = String(url).split("/").pop();
  return Response.json(
    String(url).includes("/users/profiles/")
      ? { id: "0".repeat(32), name }
      : {
          properties: [
            {
              name: "textures",
              value: btoa(
                '{"textures":{"SKIN":{"url":"http://textures.minecraft.net/texture/x"}}}',
              ),
            },
          ],
        },
  );
};
