# ok_http in Immich

`pkgs/ok_http` of [mertalev/http@549c24b0](https://github.com/mertalev/http/tree/549c24b0a4d3881a9a44b70f4873450d43c1c4af/pkgs/ok_http)
(the streaming request bodies of [dart-lang/http#1877](https://github.com/dart-lang/http/pull/1877), which upstream
Immich depends on), copied here as it was (without its example and tests) so that it can be fixed. What was changed
since is in the git history of this folder.

- JNI global references of every request are released when the request ends, instead of when the Dart garbage
  collector gets to them: every request made a dozen of them, and its callbacks, which a static map keeps until the
  Java side collects their proxies, held them too. A backup of some 13,000 photos used all 51,200 that Android allows a
  process (`JNI ERROR (app bug): global reference table overflow`), which aborts the app.
