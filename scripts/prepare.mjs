import { spawnSync } from "node:child_process";

// Pi installs Git packages with --omit=dev, where the Husky devDependency is absent.
if (process.env.npm_config_omit !== "dev") {
  const result = spawnSync("husky", {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
}
