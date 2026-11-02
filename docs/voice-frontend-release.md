# Voice frontend release - 2026-11-02

This release publishes the reviewed voice library from e93a35f6e while retaining
the site's existing frontend customizations recorded in 22d792d73. In particular,
already removed invitation/redemption screens and their navigation stay removed.
The playback fix, loading/stop/retry states, local premade search, catalog cache
and prefetch behavior remain the reviewed voice implementation.

The deployed Python adapter files were checked against the reviewed commit and
are byte-identical. This rollout replaces frontend static assets only. It does
not replace the gateway binary, restart API/data services, run migrations or
change authentication/payment settings. The additional Go proxy hardening in
e93a35f6e remains a separately deployable backend change.

Validation for the combined frontend: 206 tests in 38 files, TypeScript checking
and the production build passed. The voice module previously passed real sample
switching, loading/stop, offline retry, close, search-cache and mobile/light/dark
checks. Production acceptance repeats the relevant interactions using free
recorded previews, without paid synthesis or clone/delete operations.

New hashed assets are installed before atomically publishing index.html. Previous
assets remain available to already open clients. The complete prior frontend is
saved privately on the node, with a guarded rollback procedure. Public release
metadata contains only the frontend release ID, source commit and timestamp.

Frontend controls do not grant server permissions or replace verification,
session checks, rate limits, or server registration requirements. Guidance used
to review preservation of the existing UI:

- https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
