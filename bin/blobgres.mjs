#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`blobgres needs Node 22.13 or later. This is Node ${process.versions.node}.`);
  process.exit(1);
}
const { main } = await import("../dist/manage/cli.js");
await main();
