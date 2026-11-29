# Ch 10 curl transcript

Against `npm run start:v1` (node:http, in-memory stores) at http://127.0.0.1:3199, 2026-11-29T14:44:26Z, node v26.5.0.
Synthetic data. Date/Connection/Keep-Alive headers omitted. Produced by `labs/ch10/curl-transcript.sh`.

## 201 + Location + ETag

```
$ curl -si -X POST http://127.0.0.1:3199/encounters -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -d \{\"patientId\":\"p-1001\"\,\"reason\":\"Follow-up:\ BP\ check\"\,\"durationMinutes\":20\,\"scheduledFor\":\"2026-12-01T09:00:00-05:00\"\}
HTTP/1.1 201 Created
X-Request-Id: 16efa7e9-4be2-42a8-9ad0-648cf95bd4f4
Content-Type: application/json
Content-Length: 269
Cache-Control: no-store
Location: /encounters/01a227c3-b344-77bb-91e8-c06e4d579cdc
ETag: "v1"

{"id":"01a227c3-b344-77bb-91e8-c06e4d579cdc","patientId":"p-1001","reason":"Follow-up: BP check","durationMinutes":20,"scheduledFor":"2026-12-01T14:00:00.000Z","note":"","status":"scheduled","createdAt":"2026-11-29T14:44:26.564Z","updatedAt":"2026-11-29T14:44:26.564Z"}

```

## READ path: If-None-Match → 304

```
$ curl -si http://127.0.0.1:3199/encounters/01a227c3-b344-77bb-91e8-c06e4d579cdc -H Cookie:\ pulsely_session=sess-reyes -H If-None-Match:\ \"v1\"
HTTP/1.1 304 Not Modified
X-Request-Id: f7b90fed-3fac-4619-a38a-d179bbf5b601
ETag: "v1"
Cache-Control: no-store


```

## WRITE path: Dr. Reyes If-Match "v1" → 200 "v2"; the covering clinician, still on "v1" → 412

```
$ curl -si -X PUT http://127.0.0.1:3199/encounters/01a227c3-b344-77bb-91e8-c06e4d579cdc -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -H If-Match:\ \"v1\" -d \{\"reason\":\"Follow-up:\ BP\ check\"\,\"durationMinutes\":20\,\"scheduledFor\":\"2026-12-01T09:00:00-05:00\"\,\"note\":\"BP\ 148/92.\ Increase\ lisinopril.\"\}
HTTP/1.1 200 OK
X-Request-Id: b738e96a-09a7-4547-8779-1dd9795ef966
Content-Type: application/json
Content-Length: 300
ETag: "v2"
Cache-Control: no-store

{"id":"01a227c3-b344-77bb-91e8-c06e4d579cdc","patientId":"p-1001","reason":"Follow-up: BP check","durationMinutes":20,"scheduledFor":"2026-12-01T14:00:00.000Z","note":"BP 148/92. Increase lisinopril.","status":"scheduled","createdAt":"2026-11-29T14:44:26.564Z","updatedAt":"2026-11-29T14:44:26.622Z"}

```

```
$ curl -si -X PUT http://127.0.0.1:3199/encounters/01a227c3-b344-77bb-91e8-c06e4d579cdc -H Cookie:\ pulsely_session=sess-nakamura -H Content-Type:\ application/json -H If-Match:\ \"v1\" -d \{\"reason\":\"Follow-up:\ BP\ check\"\,\"durationMinutes\":20\,\"scheduledFor\":\"2026-12-01T09:00:00-05:00\"\,\"note\":\"No\ change.\"\}
HTTP/1.1 412 Precondition Failed
X-Request-Id: cbf11cd1-7b32-464a-a4c8-9677e850dbe4
Content-Type: application/problem+json
Cache-Control: no-store
ETag: "v2"
Content-Length: 240

{"type":"https://errors.pulsely.health/precondition-failed","title":"Precondition failed","status":412,"detail":"the encounter changed since you read it (now \"v2\"); re-read, merge, retry","instance":"cbf11cd1-7b32-464a-a4c8-9677e850dbe4"}

```

## POST /claims + Idempotency-Key: first (201), retry (201 replayed), same key + different body (422)

```
$ curl -si -X POST http://127.0.0.1:3199/claims -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -H Idempotency-Key:\ 4f1a2c3e-0000-4000-8000-000000009b22 -d \{\"encounterId\":\"01a227c3-b344-77bb-91e8-c06e4d579cdc\"\,\"cptCode\":\"99213\"\,\"units\":1\,\"chargeAmountCents\":9000\}
HTTP/1.1 201 Created
X-Request-Id: 0f9e8f8c-8c16-4ded-ba5c-dd6269380a28
Content-Type: application/json
Location: /claims/01a227c3-b38f-74d0-91c1-3fa9611905d2
Cache-Control: no-store
Content-Length: 260

{"id":"01a227c3-b38f-74d0-91c1-3fa9611905d2","encounterId":"01a227c3-b344-77bb-91e8-c06e4d579cdc","cptCode":"99213","units":1,"chargeAmountCents":9000,"totalCents":9000,"status":"submitted","clearinghouseRef":"CH-000001","createdAt":"2026-11-29T14:44:26.639Z"}

```

```
$ curl -si -X POST http://127.0.0.1:3199/claims -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -H Idempotency-Key:\ 4f1a2c3e-0000-4000-8000-000000009b22 -d \{\"encounterId\":\"01a227c3-b344-77bb-91e8-c06e4d579cdc\"\,\"cptCode\":\"99213\"\,\"units\":1\,\"chargeAmountCents\":9000\}
HTTP/1.1 201 Created
X-Request-Id: 805985cf-1c0f-4670-b41f-1997a3999b95
Content-Type: application/json
Location: /claims/01a227c3-b38f-74d0-91c1-3fa9611905d2
Cache-Control: no-store
Idempotent-Replayed: true
Content-Length: 260

{"id":"01a227c3-b38f-74d0-91c1-3fa9611905d2","encounterId":"01a227c3-b344-77bb-91e8-c06e4d579cdc","cptCode":"99213","units":1,"chargeAmountCents":9000,"totalCents":9000,"status":"submitted","clearinghouseRef":"CH-000001","createdAt":"2026-11-29T14:44:26.639Z"}

```

```
$ curl -si -X POST http://127.0.0.1:3199/claims -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -H Idempotency-Key:\ 4f1a2c3e-0000-4000-8000-000000009b22 -d \{\"encounterId\":\"01a227c3-b344-77bb-91e8-c06e4d579cdc\"\,\"cptCode\":\"99214\"\,\"units\":1\,\"chargeAmountCents\":9000\}
HTTP/1.1 422 Unprocessable Entity
X-Request-Id: 153589b3-c02a-4f2e-9342-b01968bb88d8
Content-Type: application/problem+json
Cache-Control: no-store
Content-Length: 378

{"issues":[{"path":"Idempotency-Key","code":"reused_with_different_body","message":"use a new key for a new submission"}],"type":"https://errors.pulsely.health/idempotency-key-reused","title":"Idempotency-Key reused with a different request","status":422,"detail":"this Idempotency-Key was already used for a different request","instance":"153589b3-c02a-4f2e-9342-b01968bb88d8"}

```

## 404 for an encounter you may not see (existence is PHI)

```
$ curl -si http://127.0.0.1:3199/encounters/01a227c3-b344-77bb-91e8-c06e4d579cdc -H Cookie:\ pulsely_session=sess-okafor
HTTP/1.1 404 Not Found
X-Request-Id: 5afcc2bc-d1bb-4731-b7f2-ebcd71d4db40
Content-Type: application/problem+json
Cache-Control: no-store
Content-Length: 171

{"type":"https://errors.pulsely.health/not-found","title":"Resource not found","status":404,"detail":"no such encounter","instance":"5afcc2bc-d1bb-4731-b7f2-ebcd71d4db40"}

```

## 409 slot-unavailable: two front-desk staff, one slot

```
$ curl -si -X PUT http://127.0.0.1:3199/appointment-slots/slot-0001/booking -H Cookie:\ pulsely_session=sess-reyes -H Content-Type:\ application/json -d \{\"patientId\":\"p-1001\"\}
HTTP/1.1 201 Created
X-Request-Id: ecfa14fd-a0f2-4663-b842-e7689ac4ce7d
Content-Type: application/json
Content-Length: 81
Cache-Control: no-store
Location: /appointment-slots/slot-0001/booking

{"slotId":"slot-0001","patientId":"p-1001","bookedAt":"2026-11-29T14:44:26.723Z"}

```

```
$ curl -si -X PUT http://127.0.0.1:3199/appointment-slots/slot-0001/booking -H Cookie:\ pulsely_session=sess-nakamura -H Content-Type:\ application/json -d \{\"patientId\":\"p-1003\"\}
HTTP/1.1 409 Conflict
X-Request-Id: 477087cf-520d-44e9-ae78-3f59706bc6c9
Content-Type: application/problem+json
Cache-Control: no-store
Content-Length: 186

{"type":"https://errors.pulsely.health/slot-unavailable","title":"Slot unavailable","status":409,"detail":"slot-0001 is already booked","instance":"477087cf-520d-44e9-ae78-3f59706bc6c9"}

```

## 405 + Allow; 406

```
$ curl -si -X DELETE http://127.0.0.1:3199/claims -H Cookie:\ pulsely_session=sess-reyes
HTTP/1.1 405 Method Not Allowed
X-Request-Id: f9a87f8f-f2d2-45e0-aa6a-bec762c363b4
Content-Type: application/problem+json
Cache-Control: no-store
Allow: GET, POST, HEAD
Content-Length: 218

{"type":"https://errors.pulsely.health/method-not-allowed","title":"Method not allowed","status":405,"detail":"DELETE is not supported on /claims; use GET, POST, HEAD","instance":"f9a87f8f-f2d2-45e0-aa6a-bec762c363b4"}

```

```
$ curl -si http://127.0.0.1:3199/appointment-slots/slot-0001 -H Accept:\ text/html
HTTP/1.1 406 Not Acceptable
X-Request-Id: c7165ffd-b592-425b-9ee8-d319b317f60d
Content-Type: application/problem+json
Cache-Control: no-store
Content-Length: 206

{"type":"https://errors.pulsely.health/not-acceptable","title":"Not acceptable","status":406,"detail":"this resource is only available as application/json","instance":"c7165ffd-b592-425b-9ee8-d319b317f60d"}

```

## /metrics: responses by ROUTE TEMPLATE × status family; idempotency outcomes

```
$ curl -s http://127.0.0.1:3199/metrics
{"loopLag":{"meanMs":0.7,"p50Ms":0.78,"p99Ms":2.18,"maxMs":2.18,"samples":42},"memory":{"rssKB":102960,"heapUsedKB":17805,"externalKB":6347,"arrayBuffersKB":2385},"uvThreadpoolSize":4,"responses":{"GET (delegated to v0)":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"POST /encounters":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"GET /encounters":{"2xx":1,"3xx":0,"4xx":0,"5xx":0},"GET /encounters/{encounterId}":{"2xx":0,"3xx":1,"4xx":1,"5xx":0},"PUT /encounters/{encounterId}":{"2xx":1,"3xx":0,"4xx":1,"5xx":0},"POST /claims":{"2xx":2,"3xx":0,"4xx":1,"5xx":0},"PUT /appointment-slots/{slotId}/booking":{"2xx":1,"3xx":0,"4xx":1,"5xx":0},"DELETE /claims":{"2xx":0,"3xx":0,"4xx":1,"5xx":0},"GET /appointment-slots/{slotId}":{"2xx":0,"3xx":0,"4xx":1,"5xx":0}},"idempotency":{"new":1,"replay":1,"inFlight":0,"mismatch":1,"quota":0,"keys":1}}

```
