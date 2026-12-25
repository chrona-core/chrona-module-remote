import { chrona, ModelError, on, onDisconnect, type CallTarget } from "chrona";
import { storage } from "chrona/storage";
import { mountProviderRuntime } from "@chrona-org/provider-kit";
import { createRemoteApplication } from "./application";
import { endpoints } from "./schema";

const app = createRemoteApplication(storage.resource("provider", "tree"), (target, args) => chrona.call(target as CallTarget, args));
let registered: string | undefined;
mountProviderRuntime({
  sdk: {
    chrona,
    ModelError,
    onActivated: handler => on("register", async ({ params }) => {
      app.configure(params.hosts);
      const result = await handler();
      registered = JSON.stringify(params.hosts);
      return result;
    }),
    onTool: handler => on("tool", event => {
      if (event.id === 'settings' && event.args.action === 'validate' && registered !== JSON.stringify(event.params.hosts)) {
        throw new ModelError('conflict', '主机配置正在加载，请刷新后重试。');
      }
      return handler(event);
    }),
    onDisconnect,
  },
  component: "remote",
  endpoints,
  app,
});
