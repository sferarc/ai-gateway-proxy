---
"ai-gateway-proxy": minor
---

Add a `maxBodyBytes` option, 10 MiB by default. A request body above it is refused with `413` and the `body_too_large` code before any hook runs, by `content-length` when sent and by counting the streamed bytes otherwise.
