# Document evidence manifests

Every uploaded compliance document should be represented by an evidence
manifest before it is handed to an auditor or re-encrypted for storage. The
manifest records the document identifier and type, the content hash, uploader,
and upload timestamp. Store the manifest hash in the audit ledger so a later
download can prove that the package is unchanged.

Validation must fail closed when a listed artifact is missing, its hash no
longer matches, or provenance fields are incomplete. Downloads and
re-encryption copy the original provenance rather than creating an anonymous
replacement. Keep document contents and personal data out of operational logs;
log only the manifest identifier and validation result.
