import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface SwaggerAsset {
  body: Buffer | string;
  contentType: string;
}

const require = createRequire(import.meta.url);
const swaggerAssetDirectory = dirname(require.resolve("swagger-ui-dist/swagger-ui.css"));
const fileAssets: Record<string, { file: string; contentType: string }> = {
  "/docs/swagger-ui.css": {
    file: "swagger-ui.css",
    contentType: "text/css; charset=utf-8",
  },
  "/docs/swagger-ui-bundle.js": {
    file: "swagger-ui-bundle.js",
    contentType: "text/javascript; charset=utf-8",
  },
  "/docs/swagger-ui-standalone-preset.js": {
    file: "swagger-ui-standalone-preset.js",
    contentType: "text/javascript; charset=utf-8",
  },
};
const assetCache = new Map<string, Promise<Buffer>>();

export async function getSwaggerAsset(pathname: string): Promise<SwaggerAsset | undefined> {
  if (pathname === "/docs/") {
    return { body: swaggerHtml, contentType: "text/html; charset=utf-8" };
  }
  if (pathname === "/docs/swagger-initializer.js") {
    return { body: swaggerInitializer, contentType: "text/javascript; charset=utf-8" };
  }

  const asset = fileAssets[pathname];
  if (!asset) {
    return undefined;
  }
  let body = assetCache.get(asset.file);
  if (!body) {
    body = readFile(join(swaggerAssetDirectory, asset.file));
    assetCache.set(asset.file, body);
  }
  return { body: await body, contentType: asset.contentType };
}

const swaggerHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light dark">
    <title>Codex Text Gateway API</title>
    <link rel="stylesheet" href="/docs/swagger-ui.css">
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="/docs/swagger-ui-bundle.js"></script>
    <script src="/docs/swagger-ui-standalone-preset.js"></script>
    <script src="/docs/swagger-initializer.js"></script>
  </body>
</html>
`;

const swaggerInitializer = `window.addEventListener("load", () => {
  window.ui = SwaggerUIBundle({
    url: "/openapi.json",
    dom_id: "#swagger-ui",
    deepLinking: true,
    displayRequestDuration: true,
    persistAuthorization: true,
    presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
    layout: "StandaloneLayout"
  });
});
`;
