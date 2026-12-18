# Report Endpoints — Tenant Isolation Security Review (#1499)

## Scope of Review

All report and export endpoints across the backend were audited for cross-tenant data leakage, missing tenant predicates on cross-table joins, and insufficient scope telemetry.

## Findings & Remediations

| Endpoint / Service | Previous Risk | Remediation Applied |
| :--- | :--- | :--- |
| `GET /v1/admin/compliance-reports` (`ComplianceController.listReports`) | Allowed `company_admin` to list all platform-wide compliance reports and receive S3 pre-signed URLs for other tenants' reports. | Enforced `resolveReportScope(req.user, tenantId)` in controller and filtered `compliance_reports` by `report_data->>'tenantId' = :reportTenantId` for tenant scopes. |
| `POST /v1/admin/compliance-reports/generate/{monthly,quarterly,incident}` | Queries against `users`, `investments`, `trade_deals`, and `system_audit_logs` had no tenant predicate; `company_admin` could aggregate other tenants' financial and KYC records. | Replaced unscoped `find`/`count` calls with `SelectQueryBuilder` + `applyTenantIsolation(...)` joining `investor.company_id`, `farmer.company_id`, `u.company_id`, and `actor.company_id`. |
| `ComplianceReportService` (`generateEsgImpactReport`, `generateSox`, `generatePciDss`, `generateMifidIi`) | Cross-table joins (`investments` ↔ `trade_deals`, `trade_deals` ↔ `users`) did not enforce tenant boundaries. | Required explicit `ReportScope` on every method; scheduled crons pass `createSystemReportScope()`, while tenant calls enforce `company_id` predicates on all joined aliases. |
| `GET /investments/tax-report` & `GET /investments/tax-statement` (`TaxReportService`) | Filtered only by `investorId` without verifying tenant scope or preventing cross-tenant join parameter injection. | Integrated `ReportScope` validation (`assertReportScope`, `assertTargetWithinScope`, `applyTenantIsolation`) on investment/deal/user joins and emitted scoped query metrics & audit logs. |

## Enforcement Invariants

1. **Mandatory Scope**: Report repositories reject `null`, `undefined`, or anonymous callers (`401 Unauthorized` at resolution, `403 Forbidden` at repository assertion).
2. **Cross-Tenant Join Prevention**: `applyTenantIsolation()` rejects any pre-bound conflicting `tenant`/`company` query parameter and constrains every joined table alias to `:reportTenantId`.
3. **Observability**: Every report query (allowed or rejected) emits Prometheus metrics (`agrifund_report_queries_total`, `agrifund_report_query_duration_ms`) and structured audit log entries identifying `reportType`, `scopeKind`, `tenantId`, and `actorId`.
