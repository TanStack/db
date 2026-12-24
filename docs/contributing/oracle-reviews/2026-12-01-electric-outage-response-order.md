# Buffered Electric responses and newer outages

## Accepted public law

On December 1, 2026, the maintainer selected **“Retain the newer outage”** in
response to this question:

> Which public health rule should the oracle enforce when an older buffered
> response applies after five newer request failures? I recommend retaining
> the newer outage until a response received after it applies; the alternative
> clears the outage when the older response applies.

Applying that older response must not clear the newer `failureReason` from
`collection.health`. A successful response received after the newer outage can
clear it once that response applies. The response's arrival and its local
application are distinct events. This law concerns their causal order, not
ordering opaque provider positions.

The existing Electric health contract still governs the five-failure
threshold, accepted-response count reset, deciding error, and first-load versus
ready-Collection behavior. The glossary's failure-frame rules still govern
error-value identity, entry order and timestamps. A repeated error value keeps
its existing frame position and timestamp. This decision does not require a
particular queue, provider request count, or recovery mechanism.

The #2265 provider-evidence rule remains: an Electric utility may settle from
accepted stream evidence before local persistence or application. Its
settlement is not evidence that the response's rows applied or that the
public outage cleared.

## Distinguishing history and enforcement work

Start with an established ready Collection. Receive a successful response U1
and hold its actual acceptance or application. Let five newer shape requests
fail and observe outage B. Apply U1: B must remain visible. Receive and apply
a later successful response U2: B can clear. A four-failure neighbor preserves
the existing threshold distinction. Repeated and distinct deciding error
values are separate from the causal ordering of these events.

The oracle work must use real source/receipt events to establish these cuts.
The independent model must distinguish response receipt, failure reports and
application. Controlled, installed-SDK/native SQLite and installed-SDK/OPFS
receiving comparisons must run on unchanged production before a production
repair. Setup watchdogs are instrument limits, not public progress deadlines.
This distinguishing history keeps one active sync run and Electric provider
session. Existing retirement and cleanup laws retain their own witnesses.

Status: accepted law; executable grammar, receiving evidence and independent
review are in progress. Production is unchanged in this review round. This
record supplies authority, not a completed RED/GREEN or closure claim.
