/**
 * The interface shared code reads SQL through: a parse of statement text in a
 * dialect, the tables, columns and clauses a statement names, the DDL a
 * migration declares, and the project's dialect. Its one implementation is
 * `languages/sql/reader.ts`; `languages/index.ts` publishes it as SQL_READER.
 * Types only.
 */
export type { TypedRelation } from './sql/sqlAst.js';

/** Every SQL question shared code asks, by the library function that answers it. */
export type SqlReader = object
  & Pick<typeof import('./sql/sqlAst.js'), 'ddlSoleUniqueColumns' | 'parseSqlProgramTolerant' | 'ddlColumnDefinitions' | 'ddlForeignKeys' | 'ddlMigrationOps' | 'ddlViewOps' | 'ddlConstraintColumns' | 'ddlDroppedConstraintNames' | 'ddlNamedUniqueConstraints' | 'ddlTableNames' | 'isDdlStatement' | 'parseSql' | 'isSqlEvidence' | 'DEFAULT_SQL_DIALECT' | 'extractTableNames' | 'maxJoinedTables' | 'selectedColumns' | 'whereFacts' | 'isWriteStatement' | 'isMassWriteStatement' | 'isUpsertStatement' | 'whereColumnRefs' | 'whereKeyPlaceholders' | 'whereBindsCallerValue' | 'insertTargetTable' | 'isDdlStatementKind' | 'rawInsertColumnsFromAst' | 'parseWarehouseProgram' | 'collectTypedRelations' | 'routineBodyRelations' | 'sqlFileWrites'>
  & Pick<typeof import('./sql/dialectDetection.js'), 'NO_DRIVER_REASON' | 'detectDialect' | 'detectWarehouseDialect'>
  & Pick<typeof import('./sql/sqlTags.js'), 'hasSqlTag' | 'SQL_TAG_NAMES' | 'DB_BINDING_NAMES' | 'DB_WRAPPER_NAMES'>
  & Pick<typeof import('./sql/toolTables.js'), 'toolOwnedTables'>;
