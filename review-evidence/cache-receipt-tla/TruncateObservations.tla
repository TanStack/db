-------------------------- MODULE TruncateObservations --------------------------
(***************************************************************************)
(* Complete observation layer for truncate-readiness-oracle.test.ts. Its    *)
(* existing laws supply final-intent readiness, terminal loading errors,    *)
(* replacement rows, held optimistic rows and reentrant publication order. *)
(* ReceiptSettlement supplies the immediate-truncate and handler protocol. *)
(*                                                                         *)
(* This is a core receiving path. It does not run persisted scoped recovery *)
(* or claim coverage of fresh-demand or prior-write receipt histories.      *)
(* First-intent values remain distinct action inputs, but the law makes     *)
(* only the final intent observable at these transaction/batch boundaries. *)
(***************************************************************************)
EXTENDS ReceiptSettlement
CONSTANT Family
VARIABLE stage, status

\* A model-only recovery bracket enables the existing receipt model's
\* truncate action. The production driver exercises core, not persistence.
PreparedState ==
  [optimistic |-> IF InitiallyPersisting THEN "persisting" ELSE "settled",
   handler |-> IF InitiallyPersisting THEN "waitingRecovery" ELSE "returned",
   pre |-> "none", preAccepted |-> FALSE, preReceipt |-> "none",
   truncate |-> "none", truncateAccepted |-> FALSE, truncateReceipt |-> "none",
   fresh |-> "none", freshAccepted |-> FALSE, freshReceipt |-> "none",
   recovery |-> "waiting", demand |-> "none", base |-> "old"]
BoundaryInit == /\ s = PreparedState /\ stage = 0 /\ status = "loading"

\* Independent control: the bracket is reachable through original actions.
WitnessInit == /\ Init /\ stage = 0 /\ status = "loading"
WitnessNext == /\ StartRecovery /\ UNCHANGED <<stage, status>>
PreparedCutUnreachable == s # PreparedState

Intents == {"default", "ready", "preserve"}
ReplacementStatus(before, last) ==
  IF before = "error" THEN "error"
  ELSE IF last = "preserve" THEN before ELSE "ready"

\* Exact observations of the existing truncate-readiness owner. Publication
\* agreement is relational: the committed status is checked separately, and
\* every observed status must equal that committed status. Counts stay free.
Observation ==
  IF Family = "reentrant" THEN
    CASE stage = 1 -> [entered |-> s.truncate = "visible"]
    [] stage = 2 -> [committed |-> status,
                    statuses |-> IF status = "loading" THEN <<>> ELSE <<"ready">>]
    [] OTHER -> [keys |-> <<3>>]
  ELSE
    CASE stage = 1 -> [committed |-> status, publicationsAgree |-> s.truncate = "visible",
                      initialError |-> status = "error"]
    [] stage = 2 -> [rows |-> IF s.truncate = "visible"
                            THEN <<<<3, "replacement">>>> ELSE <<<<1, "initial">>>>]
    [] stage = 3 -> [optimisticValue |-> IF s.optimistic = "persisting" THEN "optimistic" ELSE "absent"]
    [] stage = 4 -> [status |-> status]
    [] stage = 5 -> [committed |-> status, publicationsAgree |-> s.truncate = "visible"]
    [] OTHER -> [size |-> 0]

Replace(before, first, last) ==
  /\ Family = "replacement" /\ stage = 0
  /\ before \in {"loading", "ready", "error"} /\ first \in Intents /\ last \in Intents
  /\ AcceptTruncate
  /\ stage' = 1 /\ status' = ReplacementStatus(before, last)
ReadReplacementRows ==
  /\ Family = "replacement" /\ stage = 1
  /\ stage' = 2 /\ UNCHANGED <<s, status>>
ObserveHeldRow ==
  /\ Family = "replacement" /\ InitiallyPersisting /\ stage = 2
  /\ FinishRecovery
  /\ stage' = 3 /\ UNCHANGED status
ReleaseHandler ==
  /\ Family = "replacement"
  /\ stage = IF InitiallyPersisting THEN 3 ELSE 2
  /\ IF InitiallyPersisting THEN HandlerReturn ELSE FinishRecovery
  /\ stage' = 4 /\ UNCHANGED status
LaterReplacement ==
  /\ Family = "replacement" /\ stage = 4
  /\ stage' = 5 /\ status' = ReplacementStatus(status, "default")
  /\ UNCHANGED s
ReadEmptyReplacement ==
  /\ Family = "replacement" /\ stage = 5
  /\ stage' = 6 /\ UNCHANGED <<s, status>>

Reentrant(first, last) ==
  /\ Family = "reentrant" /\ stage = 0 /\ first \in Intents /\ last \in Intents
  /\ AcceptTruncate
  /\ stage' = 1 /\ status' = ReplacementStatus("loading", last)
ReadReentrantStatuses ==
  /\ Family = "reentrant" /\ stage = 1
  /\ stage' = 2 /\ UNCHANGED <<s, status>>
ReadReentrantKeys ==
  /\ Family = "reentrant" /\ stage = 2
  /\ stage' = 3 /\ UNCHANGED <<s, status>>

BoundaryNext ==
  \/ \E before \in {"loading", "ready", "error"}, first \in Intents, last \in Intents : Replace(before, first, last)
  \/ ReadReplacementRows \/ ObserveHeldRow \/ ReleaseHandler \/ LaterReplacement \/ ReadEmptyReplacement
  \/ \E first \in Intents, last \in Intents : Reentrant(first, last)
  \/ ReadReentrantStatuses \/ ReadReentrantKeys
=============================================================================
