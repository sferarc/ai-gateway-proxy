---
"ai-gateway-proxy": minor
---

Add a `logger` option, `{ error(message, detail?), warn?(message, detail?) }`, that receives every diagnostic the proxy writes instead of `console.error` and `console.warn`, which stay the default. `createStreamTransformer` and `getGatewayAuthToken` take a logger as an optional last argument, and the `GatewayProxyLogger` type is exported. The README lists every message under Logging.
