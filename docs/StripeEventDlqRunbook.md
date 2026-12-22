# Stripe Event DLQ Runbook

For the "Stripe Event DLQ Not Empty" alert. `StripeEventWorker` failed an event
three times, so SQS moved it to `StripeEventDlq`. The change that event carried,
such as write-locking a canceled org, may not have happened. Events are deleted
14 days after they were first queued.

These commands are for production. The profile matters: with any other account
they fail with `ResourceNotFoundException`.

## 1. Find and fix the cause

Search the worker's errors in Grafana (Explore, Loki). CloudWatch keeps these
logs for only 7 days.

```logql
{aws_log_group="/aws/lambda/filone-production-StripeEventWorker"} |= "ERROR"
```

If a storage network was down, check that its errors have stopped. An event
moved back too early fails again and returns to the DLQ within about 20 minutes.

## 2. Move the events back

```bash
aws sqs start-message-move-task --profile filone-prod --region us-east-2 --source-arn arn:aws:sqs:us-east-2:811430801166:filone-production-StripeEventDlqQueue-vveetsut.fifo
```

This returns every event in the DLQ to `StripeEventQueue`. It is safe to repeat:
the worker checks current state before changing anything. Do not resend the event
from Stripe instead, because the webhook drops events it has already seen.

If the queue is not found under the right profile, it may have been recreated
with a new suffix. List the current names:

```bash
aws sqs list-queues --profile filone-prod --region us-east-2 --queue-name-prefix filone-production-StripeEvent
```

## 3. Check the result

The move should report `COMPLETED`, with the number of events you expected:

```bash
aws sqs list-message-move-tasks --profile filone-prod --region us-east-2 --source-arn arn:aws:sqs:us-east-2:811430801166:filone-production-StripeEventDlqQueue-vveetsut.fifo
```

`COMPLETED` means the events were moved, not that they were processed. Wait 20
minutes, then check that the worker logged no new errors and the DLQ is empty:

```bash
aws sqs get-queue-attributes --profile filone-prod --region us-east-2 --queue-url https://sqs.us-east-2.amazonaws.com/811430801166/filone-production-StripeEventDlqQueue-vveetsut.fifo --attribute-names ApproximateNumberOfMessages
```

The alert looks back 30 minutes, so it clears about half an hour after the DLQ
empties.
