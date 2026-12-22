// Files of a suite's sandbox folder, addressed by their path inside it.
import fs from "node:fs";
import path from "node:path";

export function sandbox(dir) {
  const at = (...p) => path.join(dir, ...p);
  return {
    at,
    /** Writes a file, creating its folder. */
    put(file, contents) {
      fs.mkdirSync(path.dirname(at(file)), { recursive: true });
      fs.writeFileSync(at(file), contents);
    },
    read: (file) => fs.readFileSync(at(file), "utf8"),
    has: (file) => fs.existsSync(at(file)),
    remove: (file) => fs.rmSync(at(file), { recursive: true }),
    /** Makes a file look `hours` older than now. */
    age(file, hours) {
      const when = new Date(Date.now() - hours * 3600_000);
      fs.utimesSync(at(file), when, when);
    },
  };
}
