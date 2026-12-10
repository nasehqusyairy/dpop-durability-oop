# Validation Report History

The primary run has timestamped dataset-validation reports classified VALID.

The RQ3 run contains both:
- historical `validation/dataset-validation.json`, classified INVALID by the earlier validator because it compared post-restoration snapshots to pre-restoration ledger evidence;
- newer timestamped reports generated with the corrected validator, classified VALID.

The historical invalid report is retained as an audit trail. The analysis notebook selects the latest timestamped report and displays the history. It does not delete or overwrite the old report.
