# Ch 11 curl transcript

Against `npm run start:v1` at http://127.0.0.1:3199 (default rate policy, a cursor secret set for the run), 2026-11-29T15:17:30Z, node v26.5.0.
Synthetic data. Date/Connection/Keep-Alive/Content-Length omitted. Produced by `labs/ch11/curl-transcript.sh`.

## The Ch 10 path still works, and says it is deprecated (and what replaces it)

```
$ curl -sI http://127.0.0.1:3199/appointment-slots/slot-0001
HTTP/1.1 200 OK
X-Request-Id: b002f76f-5268-4080-b8bd-a25320ece9f2
Deprecation: @1795910400
Sunset: Mon, 31 May 2027 23:59:59 GMT
Link: </v1/appointment-slots/slot-0001>; rel="successor-version", <https://pulsely.example/docs/api/versioning>; rel="deprecation"
RateLimit-Limit: 20
RateLimit-Remaining: 19
RateLimit-Reset: 1
Content-Type: application/json
Cache-Control: public, max-age=5


```

## /v1: the same contract, no deprecation; RateLimit-* on every response

```
$ curl -sI http://127.0.0.1:3199/v1/appointment-slots/slot-0001
HTTP/1.1 200 OK
X-Request-Id: 01612d0e-08e2-4a45-b8fc-dfa3a63157b2
RateLimit-Limit: 20
RateLimit-Remaining: 18
RateLimit-Reset: 1
Content-Type: application/json
Cache-Control: public, max-age=5


```

## Keyset pages: an opaque, signed cursor (orders, newest first, limit 2)

```
$ curl -s http://127.0.0.1:3199/v1/orders\?limit=2\&kind=lab -H Cookie:\ pulsely_session=sess-reyes
{"items":[{"id":"01a227e1-f7c3-7c87-9263-1bfd75000262","patientId":"p-1003","kind":"lab","codeSystem":"LOINC","code":"2345-7","display":"Glucose [Mass/volume] in Serum or Plasma","status":"in-progress","orderedBy":"c-reyes","performer":"org-acme-labs","createdAt":"2026-10-19T18:46:20.000Z"},{"id":"01a227e1-f7c3-7953-ba90-661de1af5b5d","patientId":"p-1003","kind":"lab","codeSystem":"LOINC","code":"2160-0","display":"Creatinine [Mass/volume] in Serum or Plasma","status":"completed","orderedBy":"c-reyes","performer":"org-acme-labs","createdAt":"2026-10-19T18:46:20.000Z"}],"nextCursor":"eyJ2IjoxLCJzIjoibmV3IiwicSI6IjUzMDk3MTkyNGY1NTE0NTgiLCJ1IjoidXNlcjpjLXJleWVzIiwiayI6WzE3OTI0MzU1ODAwMDAsIjAxYTIyN2UxLWY3YzMtNzk1My1iYTkwLTY2MWRlMWFmNWI1ZCJdfQ.CkBFSF5RDpAT6hmidA7gbYFUDRoVyBObG0Y3ToXt8zQ"}

```

```
$ curl -s http://127.0.0.1:3199/v1/orders\?limit=2\&kind=lab\&cursor=eyJ2IjoxLCJzIjoibmV3IiwicSI6IjUzMDk3MTkyNGY1NTE0NTgiLCJ1IjoidXNlcjpjLXJleWVzIiwiayI6WzE3OTI0MzU1ODAwMDAsIjAxYTIyN2UxLWY3YzMtNzk1My1iYTkwLTY2MWRlMWFmNWI1ZCJdfQ.CkBFSF5RDpAT6hmidA7gbYFUDRoVyBObG0Y3ToXt8zQ -H Cookie:\ pulsely_session=sess-reyes
{"items":[{"id":"01a227e1-f7c3-757a-a30a-f1047f19e9a0","patientId":"p-1003","kind":"lab","codeSystem":"LOINC","code":"718-7","display":"Hemoglobin [Mass/volume] in Blood","status":"ordered","orderedBy":"c-reyes","performer":"org-northside-lab","createdAt":"2026-10-19T18:46:20.000Z"},{"id":"01a227e1-f7c3-75ec-aff7-9d6e2c1d800e","patientId":"p-1003","kind":"lab","codeSystem":"LOINC","code":"4548-4","display":"Hemoglobin A1c/Hemoglobin.total in Blood","status":"ordered","orderedBy":"c-reyes","performer":"org-acme-labs","createdAt":"2026-10-19T03:45:20.000Z"}],"nextCursor":"eyJ2IjoxLCJzIjoibmV3IiwicSI6IjUzMDk3MTkyNGY1NTE0NTgiLCJ1IjoidXNlcjpjLXJleWVzIiwiayI6WzE3OTIzODE1MjAwMDAsIjAxYTIyN2UxLWY3YzMtNzVlYy1hZmY3LTlkNmUyYzFkODAwZSJdfQ._lKUH_77WZyrMX8ZgiDMQ7cyiHKFV7mL_kplESPt-JQ"}

```

## The same cursor with OTHER filters, or edited by hand: 400 (and counted)

```
$ curl -s http://127.0.0.1:3199/v1/orders\?limit=2\&kind=prescription\&cursor=eyJ2IjoxLCJzIjoibmV3IiwicSI6IjUzMDk3MTkyNGY1NTE0NTgiLCJ1IjoidXNlcjpjLXJleWVzIiwiayI6WzE3OTI0MzU1ODAwMDAsIjAxYTIyN2UxLWY3YzMtNzk1My1iYTkwLTY2MWRlMWFmNWI1ZCJdfQ.CkBFSF5RDpAT6hmidA7gbYFUDRoVyBObG0Y3ToXt8zQ -H Cookie:\ pulsely_session=sess-reyes
{"issues":[{"path":"cursor","code":"invalid_cursor","message":"pass back a nextCursor from this same query, unmodified"}],"type":"https://errors.pulsely.health/bad-request","title":"Malformed request","status":400,"detail":"invalid cursor","instance":"807cd90c-7a7b-455e-8378-a605cc37a815"}

```

```
$ curl -s http://127.0.0.1:3199/v1/orders\?limit=2\&kind=lab\&cursor=QfdJCZ1IWNmFWMlRWM2YTLwkTYi1yM1kzNtMzY3YWLxU2NyITYxAjIsADMwADO1UzM0ITO3EzW6IyaiwiIzVWelJXLjpjclNXdiojI1JCLigTN0ETN1YGNykTM3kDMzUjI6ISciwiI3VmbiojIzJCLxojI2Jye.CkBFSF5RDpAT6hmidA7gbYFUDRoVyBObG0Y3ToXt8zQ -H Cookie:\ pulsely_session=sess-reyes
{"issues":[{"path":"cursor","code":"invalid_cursor","message":"pass back a nextCursor from this same query, unmodified"}],"type":"https://errors.pulsely.health/bad-request","title":"Malformed request","status":400,"detail":"invalid cursor","instance":"89e86ebc-d278-4230-b111-8e441c7f24aa"}

```

## Validation at the boundary: limit cap, sort allow-list, no offset pagination

```
$ curl -s http://127.0.0.1:3199/v1/encounters\?limit=99999 -H Cookie:\ pulsely_session=sess-reyes
{"issues":[{"path":"limit","code":"too_big","message":"Too big: expected number to be <=100"}],"type":"https://errors.pulsely.health/bad-request","title":"Malformed request","status":400,"detail":"invalid query parameters","instance":"99f14850-688d-4a5f-b2b0-77cdb7a5ce01"}

```

```
$ curl -s http://127.0.0.1:3199/v1/encounters\?sort=ssn -H Cookie:\ pulsely_session=sess-reyes
{"issues":[{"path":"sort","code":"custom","message":"sort must be one of: oldest, new, scheduled"}],"type":"https://errors.pulsely.health/bad-request","title":"Malformed request","status":400,"detail":"invalid query parameters","instance":"67456bb4-97f2-46e8-83c1-678e6776f57e"}

```

```
$ curl -s http://127.0.0.1:3199/v1/orders\?page=4200 -H Cookie:\ pulsely_session=sess-reyes
{"issues":[{"path":"page","code":"invalid_type","message":"page is not supported: this API uses cursor pagination; pass the nextCursor from the previous page"}],"type":"https://errors.pulsely.health/bad-request","title":"Malformed request","status":400,"detail":"invalid query parameters","instance":"49286a3c-9d58-4f19-a6dc-296f67031fdf"}

```

## An integration partner: only the orders routed to it; nothing clinical

```
$ curl -s http://127.0.0.1:3199/v1/orders\?limit=1 -H Cookie:\ pulsely_session=sess-acme-labs
{"items":[{"id":"01a227e1-f7c3-7c87-9263-1bfd75000262","patientId":"p-1003","kind":"lab","codeSystem":"LOINC","code":"2345-7","display":"Glucose [Mass/volume] in Serum or Plasma","status":"in-progress","orderedBy":"c-reyes","performer":"org-acme-labs","createdAt":"2026-10-19T18:46:20.000Z"}],"nextCursor":"eyJ2IjoxLCJzIjoibmV3IiwicSI6ImVkODBhMWZhNDEwNzZiOTEiLCJ1IjoicGFydG5lcjpvcmctYWNtZS1sYWJzIiwiayI6WzE3OTI0MzU1ODAwMDAsIjAxYTIyN2UxLWY3YzMtN2M4Ny05MjYzLTFiZmQ3NTAwMDI2MiJdfQ.qivgABPjs2aJEhj-1njT-vs2vJwFFDf7QQChJE-iNd0"}

```

```
$ curl -s http://127.0.0.1:3199/v1/encounters -H Cookie:\ pulsely_session=sess-acme-labs
{"type":"https://errors.pulsely.health/forbidden","title":"Not allowed","status":403,"detail":"integration partners have no clinical access; they may read the orders routed to them","instance":"a57cd8f3-e844-4b2e-a480-7089ef3dbba8"}

```

## Search costs 5 tokens: a tight loop of patient searches meets the wall (first 429 shown)

(search #22 was the first 429)

```
$ curl -si http://127.0.0.1:3199/v1/search/patients\?q=jose -H Cookie:\ pulsely_session=sess-reyes
HTTP/1.1 429 Too Many Requests
X-Request-Id: 31558cfa-ff6e-4652-8627-3ab5eab223c7
RateLimit-Limit: 120
RateLimit-Remaining: 3
RateLimit-Reset: 6
Content-Type: application/problem+json
Cache-Control: no-store
Retry-After: 1

{"type":"https://errors.pulsely.health/too-many-requests","title":"Too many requests","status":429,"detail":"rate limit exceeded for read requests; retry after 1 s","instance":"31558cfa-ff6e-4652-8627-3ab5eab223c7"}

```

## /metrics: versions, rate limiting, cursor failures, deprecated-field reads

```
$ curl -s http://127.0.0.1:3199/metrics
{"loopLag":{"meanMs":0.58,"p50Ms":0.84,"p99Ms":1.6,"maxMs":1.6,"samples":37},"memory":{"rssKB":90160,"heapUsedKB":18717,"externalKB":6281,"arrayBuffersKB":2256},"uvThreadpoolSize":4,"responses":{"GET (delegated to v0)":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"HEAD /appointment-slots/{slotId}":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"HEAD /v1/appointment-slots/{slotId}":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"GET /v1/orders":{"2xx":4,"3xx":0,"4xx":3,"5xx":0},"GET /v1/encounters":{"2xx":0,"3xx":0,"4xx":3,"5xx":0},"GET /v1/search/patients":{"2xx":21,"3xx":0,"4xx":2,"5xx":0}},"idempotency":{"new":0,"replay":0,"inFlight":0,"mismatch":0,"quota":0,"keys":0},"apiVersions":{"v1":34,"unversioned":1},"rateLimit":{"allowed":33,"limited":2,"storeErrors":0,"topLimitedKeys":[{"key":"user:c-reyes","limited":2}]},"cursors":{"decodeFailures":2},"deprecations":{"Encounter.note":{"direction":"response","replacement":"noteContent","deprecatedOn":"2026-11-29","uses":0,"byClient":{}},"ReplaceEncounter.note":{"direction":"request","replacement":"noteContent","deprecatedOn":"2026-11-29","uses":0,"byClient":{}}}}

```
