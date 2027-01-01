import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "replay-test-data-"));
process.env["REPLAY_WEB_SETTINGS_FILE"] = join(root, "web-settings.json");
process.env["REPLAY_WEB_MODEL_CACHE_FILE"] = join(root, "web-models-cache.json");
