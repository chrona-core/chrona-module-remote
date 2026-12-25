export const settingsConfig = {
  hosts: {
    type: "collection", scope: "module", apply: "reload", description: "Remote hosts", default: [], max: 50,
    itemKey: "slug",
    fields: {
      slug: { type: "string", format: "slug" }, name: { type: "string" },
      endpoint: { type: "string", format: "http-url" }, enabled: { type: "boolean" },
      updatePolicy: { type: "string", choices: ["manual", "idle", "notify"], optional: true },
    },
  },
};
