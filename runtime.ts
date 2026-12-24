import { chrona, ModelError, on, onDisconnect, type CallTarget } from "chrona";
import { storage } from "chrona/storage";
import { mountProviderRuntime } from "@chrona-org/provider-kit";
import { createRemoteApplication } from "./application";
import { endpoints } from "./schema";

const app = createRemoteApplication(storage.resource("provider", "tree"), (target, args) => chrona.call(target as CallTarget, args));
mountProviderRuntime({
  sdk: {
    chrona,
    ModelError,
    onActivated: handler => on("register", handler),
    onTool: handler => on("tool", event => handler(event)),
    onDisconnect,
  },
  component: "remote",
  endpoints,
  app,
});
