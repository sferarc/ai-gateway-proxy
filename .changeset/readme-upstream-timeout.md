---
"ai-gateway-proxy": patch
---

Show how to time out the upstream call with a `fetch` wrapper that adds a first-byte deadline to the client's signal, so a gateway that never answers gets a retryable 500 instead of holding the route, while a long healthy stream is not cut.
