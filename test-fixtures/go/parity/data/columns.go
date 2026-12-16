package data

import "os"

// auditCols is the audit column list, declared apart from the queries that use it.
const auditCols = "id, actor, action, created_at"

// auditKind is chosen at startup, so a query built from it carries a runtime value.
var auditKind = os.Getenv("AUDIT_KIND")
