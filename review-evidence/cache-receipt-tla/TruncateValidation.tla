-------------------------- MODULE TruncateValidation --------------------------
EXTENDS TruncateObservations, Integers

\* These are clauses of the existing two oracle laws, expressed separately
\* from their transition definitions and ALIAS projection. No new transitions,
\* state variables, fairness assumptions or input-prefix constraints are added.
BoundaryVars == <<s, stage, status>>
BoundaryTypeOK == /\ TypeOK /\ stage \in 0..6
                  /\ status \in {"loading", "ready", "error"}
FailedRunRemainsError ==
  [][\A first, last \in Intents :
      Replace("error", first, last) => status' = "error"]_BoundaryVars
PreserveIntentKeepsStatus ==
  [][\A before \in {"loading", "ready", "error"}, first \in Intents :
      Replace(before, first, "preserve") => status' = before]_BoundaryVars
ReadyIntentMakesReady ==
  [][\A before \in {"loading", "ready"}, first \in Intents,
         last \in {"default", "ready"} :
      Replace(before, first, last) => status' = "ready"]_BoundaryVars
ReentrantFinalIntent ==
  [][\A first, last \in Intents : Reentrant(first, last) =>
      /\ (last = "preserve" => status' = "loading")
      /\ (last # "preserve" => status' = "ready")]_BoundaryVars
ErrorIsTerminal == [][status = "error" => status' = "error"]_BoundaryVars
ReplacementRowsApply ==
  (Family = "replacement" /\ stage = 2) =>
    Observation.rows = <<<<3, "replacement">>>>
HeldOptimisticRowSurvives ==
  (Family = "replacement" /\ InitiallyPersisting /\ stage = 3) =>
    Observation.optimisticValue = "optimistic"
LaterReplacementIsEmpty ==
  (Family = "replacement" /\ stage = 6) => Observation.size = 0
ReplacementPublicationsAgree ==
  (Family = "replacement" /\ stage \in {1, 5}) => Observation.publicationsAgree
ReentrantEntered ==
  (Family = "reentrant" /\ stage = 1) => Observation.entered
ReentrantStatusSequence ==
  (Family = "reentrant" /\ stage = 2) =>
    /\ (status = "loading" => Observation.statuses = <<>>)
    /\ (status = "ready" => Observation.statuses = <<"ready">>)
ReentrantFinalRows ==
  (Family = "reentrant" /\ stage = 3) => Observation.keys = <<3>>
=============================================================================
