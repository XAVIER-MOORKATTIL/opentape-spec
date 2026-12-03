import { config } from "dotenv";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, connectDatabase } from "./app.js";

const repositoryRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../");
config({ path: resolve(repositoryRoot, ".env") });

const port = Number(process.env.PORT ?? 3000);
const mongoUri = process.env.MONGODB_URI;

if (!mongoUri) {
  throw new Error("MONGODB_URI must be set in the repository root .env file or environment");
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid TCP port");
}

await connectDatabase(mongoUri);
const app = createApp();
app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok", service: "opentape-registry" });
});

app.listen(port, "0.0.0.0", () => {
  process.stdout.write(`OpenTape Registry listening on port ${port}\n`);
});
