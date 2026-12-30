import { Engine } from "./app.ts";
import { fromEnv } from "./config.ts";
import { serve } from "./serve.ts";

await serve(new Engine(fromEnv()));
