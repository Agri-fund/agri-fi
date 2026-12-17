# Risk-score explanations

Risk badges should expose a concise explanation alongside the score. The
explanation may include positive and negative contributing factors, the data
freshness timestamp, and the model version. It must never expose sensitive
features or unsupported inferences.

The score and explanation are one snapshot: update them together and label the
result unavailable when required inputs are stale or missing. Review low,
medium, high, and unavailable states in the UI so a badge is never presented
without the context needed to interpret it.
