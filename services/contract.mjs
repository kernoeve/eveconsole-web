// Writes openapi.yaml as JSON, for the EVE Console app's checks: they hold what the app sends and
// reads to it. Copy the output to tools/ServicesCheck/online-api.json there after changing the API:
//   npm run --silent contract > ../../EveConsole/tools/ServicesCheck/online-api.json
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const api = parse(readFileSync(new URL("./openapi.yaml", import.meta.url), "utf8"));
process.stdout.write(JSON.stringify(api, null, 1) + "\n");
