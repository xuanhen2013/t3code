const { createRequire } = require("node:module");
const { join } = require("node:path");
const prepareServerCache = require("./prepare-server-compile-cache.cjs");

const requireDesktop = createRequire(join(__dirname, "../apps/desktop/package.json"));
const { afterPack: prepareSparkle } = requireDesktop("electron-sparkle/electron-builder");

module.exports = async (context) => {
  await prepareServerCache(context);
  await prepareSparkle(context);
};
