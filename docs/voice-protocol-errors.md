# Voice endpoint and HTTP error handling

Known speech-only models must use `/v1/audio/speech`. The gateway rejects those
models on chat, Claude, Gemini and Responses protocols with a terminal HTTP 400
before token estimation, quota reservation or provider selection/retries.
Multimodal chat models such as `gpt-4o-audio-preview` remain valid chat models.
Authentication and ordinary speech billing remain on their existing paths.

Both HTTP/1.1 speech adapters close the connection on structured error responses.
Some failures happen before consuming a request body (unknown route, missing
credentials, invalid or excessive Content-Length). Keeping that connection alive
would treat its leftover JSON as the next HTTP request line, causing secondary
400/501 errors. The speech path is matched exactly and malformed body lengths
produce JSON errors rather than uncaught exceptions.

The public voice page renders audio only for a real HTTP(S) or relative preview
URL supplied by the catalog. Voices without a preview show an unavailable
message; the page never invents a static MP3 path or generates paid samples.
Catalog names/labels/aliases are rendered as text rather than HTML.

Evidence: two production chat calls to a TTS model produced six errors after
retries; unchanged adapters reproduced `[404,501]` on a reused loopback socket.
Regression checks cover endpoint validation, sequential requests, authentication,
invalid/oversized Content-Length, valid/missing preview URLs and text safety.

Reference: [RFC 9112 section 9.3](https://www.rfc-editor.org/rfc/rfc9112.html#section-9.3)
requires complete request-body consumption or connection closure after a response
when reusing HTTP/1.1 connections.

The release retains existing production group fallback/repair behavior from the
recorded checkpoint. It introduces no schema or dependency upgrade and does not
change balances, channel mappings, payment switches or the main React bundle.
