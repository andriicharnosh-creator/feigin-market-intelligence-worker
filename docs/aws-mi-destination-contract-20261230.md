# Market Intelligence: explicit AWS destination and truthful scan receipt (SHADOW candidate)

Status: CODE + MOCK, deployment HOLD. Base main 087267f9a8fb16da33838e2b920d3cce5ffa22a2. No live source, API, model, customer data, or outbound call used in qualification.

## Configuration and activation
- Server-owned `FEIGIN_MI_API_ORIGIN` is required. There is deliberately **no default**. Must be a canonical HTTPS origin on a subdomain of `feiginelectric.tech`, with no path, query, credentials, fragment or non-standard port. Historical deployment origins are not accepted. The configured host and the exact routes need independent approval/readback before activation; ownership syntax alone is not proof of AWS deployment or service authorization.
- The existing `MISSION_CONTROL_API_KEY` is required and used only on the configured origin; redirects are denied for all internal requests. Do not copy secrets into the repository.
- Current code retains the existing relative paths `/api/market-intelligence/signals`, `/api/briefing`, and `/api/market-intelligence/outbound-approvals`; do not assume those paths exist on AWS merely because the worker migrated. The existing Office canonical outbound intake documentation describes a separate `/api/orchestrator/action-queue/outbound-approvals` contract. Confirm actual authorized service/path/response/tenant and approval-state binding, then reconcile in the existing worker if different; no duplicate queue or invented destination.
- Node /readyz now rejects missing or invalid destination configuration (503); /healthz is a process check. Neither is live source proof.
- No direct send is introduced. Existing approval payload remains `PENDING_APPROVAL`; an HTTP response is an acknowledgement, not delivery or unsupervised authorization.

## Receipt
- `COMPLETE` / HTTP 202: all configured source pages passed retrieval validation and a complete model response was processed; no rejected candidates or unacknowledged writes, approval acknowledgement received.
- `NO_NEW_SIGNALS`: only in a COMPLETE run when no candidate was accepted/saved. Means no accepted candidates from these configured pages and this scan, not exhaustive market coverage or proof no customer has a problem.
- `PARTIAL` / HTTP 207: source missing, rejected candidate, failed/unacknowledged save, or uncertain approval acknowledgement. `signal_result=UNKNOWN`; separate checked/retrieved/unavailable/not_checked counts, and accepted/saved/failed/rejected counts. Failed save count means no validated response; the write may have happened. Do not replay without deduplication/readback. No retry of uncertain approval.
- `UNAVAILABLE` / HTTP 503: missing configuration, unreadable signal list/brief, all sources unavailable, model error or incomplete response. No normal digest/approval call. No model cost if internal reads/configuration fail. Unattempted sources are not reported as failed.

## Evidence and risk
- Legacy three tests baseline 3/3 PASS. First expanded regression against old source 2/12 PASS and 10/12 FAIL: hard-coded historical URL, missing origin not denied, missing distinct JSON receipt; two additional focused tests reproduced inaccurate not-checked counts and truncated model response. Final 16/16 PASS via Node using the exact candidate JavaScript modules and fully stubbed fetch, all 3 changed JS modules syntax checked. Test fixture only; production not queried or changed.
- Verify exact CI SHA and an independent reviewer before merge; before deploying, obtain approved origin, authenticate least-privilege read-only GETs, verify response schema and source freshness, confirm the existing signal and pending-approval contract without live writes until expressly approved. Verify service timer/trigger and runtime SHA separately. No rollout implied.
- Remains out of scope: broader geographic coverage, public-source quality/identity and prompt injection hardening, timeouts for external retrieval, confirmed deduplication of signal writes, scheduling transport, any outbound approval/send and actual AWS route binding.
- Rollback: don't deploy the candidate; if later deployed and contracts fail, hold/stop the MI runner rather than restoring a historical external endpoint. No changes to EMS, credentials, IAM or runtime were performed.
