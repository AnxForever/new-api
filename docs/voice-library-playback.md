# Voice library playback

Switching previews must start the newly chosen voice immediately, without
waiting for the previous sample to finish. Only one preview or generated speech
clip may play on the page at a time.

`useAudioPlayback` owns this lifecycle. Stopping invalidates the active element
and removes listeners before pausing and releasing its source. Late events and
rejected play promises from an older element cannot affect the current voice.
The library exposes loading, playing, stop and retry states with accessible
button names. Closing, unmounting or changing the library stops playback.

Premade voices are searched locally after loading their small catalog. Community
search uses a 350 ms debounce. The existing query client caches pages for one
hour, separates sessions/models/groups/filters, cancels abandoned requests,
and retries a failed next page without replacing previously loaded voices.
Authenticated sessions prefetch the premade catalog and the community first
page. Unused pages are kept in memory for at most four hours.
Cancellation propagates through the Go proxy to its upstream HTTP request.

## Evidence and acceptance

| Lifecycle | Evidence | Coverage / history |
| --- | --- | --- |
| Preview switching, stop, close, errors | Browser reproduction of the old stale-error race; regression tests for interrupted play, late events, closing, retry and competing players; real public MP3 playback in a local browser harness | Covered / backfilled |
| Loading, search and pagination | Query cancellation/cache tests; premade local-search request count; pagination retry test; 390 px viewport and keyboard acceptance | Covered / backfilled |
| Voice management authorization | Owner/administrator tests for destructive operations; browser-scope request cancellation; redirects cannot forward upstream credentials | Partial / backfilled; real provider clone/delete acceptance is separate |
| Speech synthesis and billing | Existing speech relay and provider tests; normal billed relay path retained | Partial / inherited-unassessed; this change does not claim a real-money end-to-end acceptance |

Official behavior references:

- [Chrome: interrupted play promises](https://developer.chrome.com/blog/play-request-was-interrupted)
- [TanStack Query v5: cancellation](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation)
- [TanStack Query v5: paginated data](https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries)

The backend adapter can reuse a stale voice catalog during a provider outage.
It cannot guarantee availability of the provider's public preview CDN. A real
audio/network failure remains visible and retryable; deliberate cancellation
does not produce an error notification.
