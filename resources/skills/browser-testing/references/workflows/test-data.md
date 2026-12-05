# Test data and cleanup

Identify required data, provenance, environment, role ownership and cleanup before executing. Use approved fixtures or synthetic values. For new records choose collision-resistant run-scoped identifiers; record non-sensitive realized values and their purpose. Preserve deliberately fixed boundary/negative inputs. Capture application-generated IDs from verified UI responses and reuse those IDs in subsequent cases or across sessions. Do not reuse another run's entity IDs without explicit intent.

Do not create real customer records, submit real transactions or send external messages outside authorized scope. Never enter invented credentials. Sign in as the user's instructions say: with the credentials the user gives, or manually by the human. Keep profiles isolated. Check before destructive actions and remove only authorized data created by this run, never shared fixtures or pre-existing records. Report cleanup failures separately. If a mutation timed out, inspect the state before retrying to avoid duplicates.

Record generator intent and captures where practical for traceability; automated replay remains outside Phase 1.
