import { chrona, ModelError, on, onDisconnect, type CallTarget } from "chrona";
import { mountProviderRuntime } from "../chrona-provider-kit/src";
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
  page: {
    id: "settings",
    title: "Remote hosts",
    bundle: "settings.js",
    tools: ["hosts", "save-host", "remove-host", "test-host"],
  },
});
