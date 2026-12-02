import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(
  await readFile(path.join(rootDir, "package.json"), "utf8"),
);
const skillName = packageJson.name;
const outputPath = path.join(
  rootDir,
  "dist",
  `${skillName}-${packageJson.version}.zip`,
);
const stagingRoot = await mkdtemp(path.join(tmpdir(), `${skillName}-build-`));
const skillDir = path.join(stagingRoot, "skill");
const fixedFiles = ["SKILL.md", "LICENSE", "package.json", "package-lock.json"];
const optionalDirectories = ["agents", "scripts", "references", "assets"];

function shouldCopy(source) {
  const name = path.basename(source);
  return name !== ".DS_Store" && !name.endsWith(".log");
}

try {
  await mkdir(skillDir, { recursive: true });

  for (const file of fixedFiles) {
    await cp(path.join(rootDir, file), path.join(skillDir, file));
  }

  for (const directory of optionalDirectories) {
    const source = path.join(rootDir, directory);
    await cp(source, path.join(skillDir, directory), {
      recursive: true,
      filter: shouldCopy,
    }).catch((error) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  await rm(outputPath, { force: true });
  await execFileAsync("zip", ["-X", "-r", "-q", outputPath, "."], {
    cwd: skillDir,
  });
  await execFileAsync("unzip", ["-tq", outputPath]);

  console.log(outputPath);
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}
