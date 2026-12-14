# Zoom Video SDK: ECS task definition wiring

The production task definition (`therapybill-app`) is **not stored in this
repo**. Deploys only force a new deployment of whatever revision the service
points at, so the change below is applied by registering a new revision. That
is a merge-time step; nothing in CI does it.

Checked read-only against revision 23 on 2026-12-14:

| Need | State |
|---|---|
| Execution role can read the secret | **Already covered.** `therapybill-ecs-execution-role` has inline policy `SecretsManagerAccess` allowing `secretsmanager:GetSecretValue` on `arn:aws:secretsmanager:us-east-1:773320320189:secret:therapybill/*`. No IAM change. |
| `APP_URL=https://app.therapybillai.com` | **Already set** as a plain environment variable in revision 23. Nothing to add. |
| `ZOOM_VIDEO_SDK_KEY` / `ZOOM_VIDEO_SDK_SECRET` | **Missing.** Add the two container secrets below. |

## Container secrets to add

Same shape as the existing secrets: a Secrets Manager ARN, with `:KEY::` to
select one JSON key.

**Key-name mismatch to know about.** The stored secret's keys are
`ZOOM_VIDEO_SDK_KEY` and `ZOOM_VIDEO_SECRET` (no `_SDK_`). The container env
var the app reads is still `ZOOM_VIDEO_SDK_SECRET`, so the second entry maps
the secret's `ZOOM_VIDEO_SECRET` key onto that name. Either keep this mapping
or rename the key in AWS and change the `valueFrom` suffix to match.

```json
[
  {
    "name": "ZOOM_VIDEO_SDK_KEY",
    "valueFrom": "arn:aws:secretsmanager:us-east-1:773320320189:secret:therapybill/zoom-video-sdk-yntrtQ:ZOOM_VIDEO_SDK_KEY::"
  },
  {
    "name": "ZOOM_VIDEO_SDK_SECRET",
    "valueFrom": "arn:aws:secretsmanager:us-east-1:773320320189:secret:therapybill/zoom-video-sdk-yntrtQ:ZOOM_VIDEO_SECRET::"
  }
]
```

Do **not** set `ZOOM_BAA_CONFIRMED`. While it is unset, real practices cannot
get video tokens in production (only the demo practice can).

## At merge time, in this order

1. Register a new `therapybill-app` revision: copy revision 23 and add the two
   secrets above. Keep everything else, including `APP_URL`.
2. Confirm the key names exist in the secret before pointing a task at them. A
   missing JSON key makes ECS fail to start the task, which during a rolling
   deploy is an outage rather than a dark feature:
   `aws secretsmanager get-secret-value --secret-id therapybill/zoom-video-sdk --region us-east-1 --query SecretString --output text | jq 'keys'`
   (expect `ZOOM_VIDEO_SDK_KEY` and `ZOOM_VIDEO_SECRET`).
3. Merge the PR. The deploy's `db:push` adds the two additive columns
   (`appointments.is_telehealth`, `claims.is_telehealth`) before the rollout.
4. Point the service at the new revision (the pipeline's force-new-deployment
   keeps the *current* revision, so it will not pick it up on its own).
5. Smoke test with the demo practice: a telehealth appointment's host token
   should return 200; a real practice should get `VIDEO_BAA_REQUIRED`.

Rollback: point the service back at revision 23. With the secrets absent the
video routes return 503 and everything else is unaffected.

The demo environment's task definition reads only from its own secret prefix
(`scripts/deploy/demo-rollout.sh` refuses otherwise), so it is not wired here.
