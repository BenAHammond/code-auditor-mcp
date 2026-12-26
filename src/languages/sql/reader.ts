/**
 * The SQL library's one entry for shared code: every parse, DDL, statement
 * and dialect question the schema analyzer, the phase and the resolution
 * environment ask of SQL text. Shared code reads SQL only through this object
 * (published by `languages/index.ts`); the modules beside it are its
 * implementation.
 */
import type { SqlReader } from '../sqlReaderTypes.js';
import { ddlSoleUniqueColumns, parseSqlProgramTolerant, ddlColumnDefinitions, ddlForeignKeys, ddlMigrationOps, ddlViewOps, ddlConstraintColumns, ddlDroppedConstraintNames, ddlNamedUniqueConstraints, ddlTableNames, isDdlStatement, parseSql, isSqlEvidence, DEFAULT_SQL_DIALECT, extractTableNames, maxJoinedTables, selectedColumns, whereFacts, isWriteStatement, isMassWriteStatement, isUpsertStatement, whereColumnRefs, whereKeyPlaceholders, whereBindsCallerValue, insertTargetTable, isDdlStatementKind, rawInsertColumnsFromAst, parseWarehouseProgram, collectTypedRelations, routineBodyRelations, sqlFileWrites } from './sqlAst.js';
import { NO_DRIVER_REASON, detectDialect, detectWarehouseDialect } from './dialectDetection.js';
import { toolOwnedTables } from './toolTables.js';
import { hasSqlTag, SQL_TAG_NAMES, DB_BINDING_NAMES, DB_WRAPPER_NAMES } from './sqlTags.js';

/** The SQL reader every caller outside `src/languages` uses. */
export const SQL_READER: SqlReader = {
  ddlSoleUniqueColumns,
  parseSqlProgramTolerant,
  ddlColumnDefinitions,
  ddlForeignKeys,
  ddlMigrationOps,
  ddlViewOps,
  ddlConstraintColumns,
  ddlDroppedConstraintNames,
  ddlNamedUniqueConstraints,
  ddlTableNames,
  isDdlStatement,
  parseSql,
  isSqlEvidence,
  DEFAULT_SQL_DIALECT,
  extractTableNames,
  maxJoinedTables,
  selectedColumns,
  whereFacts,
  isWriteStatement,
  isMassWriteStatement,
  isUpsertStatement,
  whereColumnRefs,
  whereKeyPlaceholders,
  whereBindsCallerValue,
  insertTargetTable,
  isDdlStatementKind,
  rawInsertColumnsFromAst,
  parseWarehouseProgram,
  collectTypedRelations,
  routineBodyRelations,
  sqlFileWrites,
  NO_DRIVER_REASON,
  detectDialect,
  detectWarehouseDialect,
  hasSqlTag,
  SQL_TAG_NAMES,
  DB_BINDING_NAMES,
  DB_WRAPPER_NAMES,
  toolOwnedTables,
};
