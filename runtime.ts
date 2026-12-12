import { chrona, ModelError, on, onDisconnect, type CallTarget } from "chrona";
import { mountProviderRuntime } from "@chrona-org/provider-kit";
import { createRemoteApplication } from "./application";
import { endpoints } from "./schema";

const app = createRemoteApplication(chrona.paths.data, (target, args) => chrona.call(target as CallTarget, args));
mountProviderRuntime({
  sdk: {
    chrona,
    ModelError,
    onActivated: handler => on("activated", handler),
    onTool: handler => on("tool", event => handler(event)),
    onDisconnect,
  },
  component: "remote",
  endpoints,
  app,
});
